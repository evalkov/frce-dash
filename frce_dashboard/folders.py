"""Long-running folder inventory lifecycle, isolated from frequent status probes."""

import fcntl
import hashlib
import json
import os
from pathlib import Path
import threading
import time
import uuid

from .collector import atomic_json
from .folder_history import FolderHistory, iso
from .folder_index import FolderIndex
from .folder_preview import FolderPreview
from .index_scan import ScanCancelled, collect_indexed
from .level_scan import can_continue, collect_levels, publish_background, publish_levels
from .recent_scan import RECENT_BUDGET


BACKGROUND_SECONDS = 600
BETWEEN_BATCHES = 60
AFTER_FAILURE = 15 * 60
AFTER_CYCLE = 24 * 3600


def folder_directory(config, directory):
    scope = hashlib.sha256(json.dumps([config['beegfs_path'], config['hosts']['storage'],
                                      config['service_account'], 'allocated-raid0-v1']).encode()).hexdigest()[:20]
    return Path(directory) / ('folders-'+scope), scope


def scan_locked(directory):
    """Check for any legacy scan, including level scans in another process."""
    try:
        with (directory/'scan.lock').open('rb') as lock:
            fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except FileNotFoundError:
        return False
    except BlockingIOError:
        return True
    return False


class FolderMonitor:
    def __init__(self, config, directory, collect=None):
        self.config, self.collect = config, collect
        self.directory, scope = folder_directory(config, directory)
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.history = FolderHistory(self.directory/'history.sqlite', config['beegfs_path'], scope)
        self.index = FolderIndex(self.directory/'index.sqlite',config['beegfs_path'])
        self.progress_path = self.directory/'progress.json'
        self.cancel_path = self.directory/'cancel.json'
        self.background_path = self.directory/'background.json'
        self.thread = None
        self.mutex = threading.Lock()
        self.level_stop = threading.Event()
        self.level_check = dict(running=False)
        self.preview = None

    def _saved_progress(self):
        try:
            return json.loads(self.progress_path.read_text())
        except (OSError, ValueError):
            return dict(state='idle', running=False, resume_at=None)

    def status(self):
        status = self._saved_progress()
        if status['state'] == 'idle':
            return status
        locked = scan_locked(self.directory)
        status['running'] = status['state'] == 'running' and locked
        if status['state'] == 'running' and not locked:
            status['state'] = 'interrupted'
        if status['state'] == 'partial' and self._cancelled(status.get('token')):
            status['state'] = 'cancelled'
        # Never let the legacy deep-scan timer drive background work.
        status['resume_at'] = None
        return status

    @property
    def running(self):
        return self.level_check['running'] or self.status().get('running', False)

    def view(self, path=None, offset=0, order='usage'):
        result = self.history.view(path, offset, order)
        preview = self.preview
        if preview and order == 'usage':
            live = preview.view(result['path'], offset)
            if live and preview is self.preview and not self.level_stop.is_set():
                result.update(live)
        result['scan'] = {k:v for k,v in self.status().items() if k not in ('token','pid')}
        result['level_check'] = self.level_check.copy()
        result['background'] = self._schedule(result['scan'])
        indexed=self.index.cycle_info()
        scan=result['scan']
        pending=max(0, scan['total']-scan.get('completed',0)) if scan.get('total') is not None else None
        result['index']=dict(ready=bool(indexed.get('last_full_at')),unfinished=indexed.get('active',False),
                             pending=pending,last_full_at=iso(indexed.get('last_full_at')),
                             last_full_complete=indexed.get('last_full_complete',False),
                             next_full_at=iso(indexed['last_full_at']+7*86400) if indexed.get('last_full_at') else None)
        return result

    def _enabled(self):
        try:
            policy = json.loads(self.background_path.read_text())
            return isinstance(policy, dict) and policy.get('enabled') is True
        except (OSError, ValueError):
            return False

    def _schedule(self, scan):
        enabled = self._enabled()
        due = None
        if enabled and not scan.get('running'):
            due = scan.get('next_batch', 0)
            if scan.get('state') == 'interrupted':
                due = scan.get('updated', 0) + AFTER_FAILURE
        return dict(enabled=enabled, next_at=iso(due))

    def _lock_scan(self):
        descriptor = os.open(self.directory/'scan.lock', os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            os.close(descriptor)
            return None
        return descriptor

    def background(self, enabled=None, hints=()):
        """Only an explicit True can opt in. A visible client's poll passes None."""
        if enabled is not None and type(enabled) is not bool:
            raise ValueError('Invalid background preference')
        with self.mutex:
            if enabled is False:
                atomic_json(self.background_path, dict(enabled=False))
                scan = self.status()
                if scan.get('background') and scan.get('running'):
                    atomic_json(self.cancel_path, dict(token=scan['token']))
                return False
            if self.running:
                return False
            descriptor = self._lock_scan()
            if descriptor is None:
                return False
            try:
                # Recheck both opt-in and due time under the cross-process
                # scan lock, so duplicate posts never consume a second batch.
                previous = self._saved_progress()
                now = time.time()
                if self._enabled():
                    due = previous.get('next_batch', 0)
                    if previous.get('state') == 'running':
                        due = previous.get('updated', 0) + AFTER_FAILURE
                    if now < due:
                        return False
                elif enabled is not True:
                    return False
                if enabled is True:
                    atomic_json(self.background_path, dict(enabled=True))
                state = dict(state='running', running=True, background=True,
                             started=now, started_at=iso(now), updated=now,
                             pid=os.getpid(), token=uuid.uuid4().hex, mode='pending',
                             unit='directories', batch_checked=0, files=0,
                             completed=previous.get('completed',0), total=previous.get('total'),
                             gap_count=0, path=self.history.root)
                atomic_json(self.progress_path, state)
                self.thread = threading.Thread(target=self._run_background,
                    args=(descriptor, state, tuple(hints)), name='priority-folders', daemon=True)
                self.thread.start()
                descriptor = None  # Owned by the worker until publication finishes.
                return True
            finally:
                if descriptor is not None:
                    os.close(descriptor)

    def _run_background(self, descriptor, state, hints):
        last_poll = float('-inf')
        cancelled = False

        def stopped():
            nonlocal last_poll, cancelled
            now = time.monotonic()
            if now-last_poll >= .2:
                cancelled = self._cancelled(state['token']) or not self._enabled()
                last_poll = now
            return cancelled

        def publish():
            evidence = publish_background(self.history, self.index, state['started'], stopped)
            state['gap_count'] = evidence['check_gaps']
            state['checkpoint_at'] = iso(time.time())

        def emit(event):
            if event['kind'] == 'progress':
                state.update({k:v for k,v in event.items() if k in (
                    'completed','total','path','mode','batch_checked','files',
                    'reused_files','placement_files','bootstrap')})
            elif event['kind'] == 'indexed_checkpoint':
                publish()
            elif time.time() - state['updated'] < 5:
                return
            state['updated'] = time.time()
            atomic_json(self.progress_path, state)

        delay = AFTER_FAILURE
        try:
            try:
                collect_indexed(self.config, self.index, stopped, emit,
                                budget=BACKGROUND_SECONDS, hints=hints)
            except TimeoutError:
                if state['mode']=='pending' or not state['batch_checked']:
                    raise
            if stopped():
                raise ScanCancelled()
            publish()
            cycle = self.index.status(quick=True)
            state.update(completed=cycle['completed'], total=cycle['total'])
            state['state'] = 'partial' if cycle['active'] or state['gap_count'] else 'complete'
            delay = BETWEEN_BATCHES if cycle['active'] else AFTER_CYCLE
        except ScanCancelled:
            state['state'] = 'cancelled'
        except Exception as exc:
            state.update(state='error', error=str(exc)[:500])
        finally:
            try:
                if stopped() or self._cancelled(state['token']) or not self._enabled():
                    state['state'] = 'cancelled'
                    state.pop('error', None)
                now = time.time()
                state.update(running=False, updated=now, finished_at=iso(now), next_batch=now+delay)
                atomic_json(self.progress_path, state)
            finally:
                os.close(descriptor)

    def start_levels(self, *, recent_hints=None):
        """An explicit depth-limited refresh has no access to the deep work queue."""
        with self.mutex:
            if self.running or self._enabled():
                return False
            descriptor = self._lock_scan()
            if descriptor is None:
                return False
            self.level_stop.clear()
            self.level_check = dict(running=True, checked=0)
            if recent_hints is not None:
                self.level_check['mode'] = 'recent'
            try:
                self.thread = threading.Thread(target=self._run_levels, args=(descriptor, recent_hints),
                                               name='manual-folder-scan', daemon=True)
                self.thread.start()
            except Exception:
                self.level_check = dict(running=False)
                os.close(descriptor)
                raise
            return True

    def _run_levels(self, descriptor, recent_hints):
        stopped = self.level_stop.is_set
        counts = [0, 0]
        prior_count = 0

        def progress(service, folders, files):
            counts[int(service)] = folders
            self.level_check['checked'] = prior_count + sum(counts)

        preview = FolderPreview(self.history, self.index, stopped)
        self.preview = preview
        try:
            options = {} if recent_hints is None else dict(budget=RECENT_BUDGET, recent_hints=recent_hints)
            result = collect_levels(self.config, stopped, progress, preview=preview, **options)
            publish_levels(self.history, self.index, result, stopped)
            # Show the first map promptly, then finish remaining shallow folders
            # within this same manual request. Never schedule a later restart.
            if recent_hints is None and result['timed_out'] and not stopped() and can_continue(result):
                prior_count = len(result['covered'])
                counts[:] = [0, 0]
                result = collect_levels(self.config, stopped, progress, budget=215, previous=result, preview=preview)
                publish_levels(self.history, self.index, result, stopped)
        except ScanCancelled:
            self.level_check['stopped'] = True
        except Exception as exc:
            self.level_check['error'] = str(exc)[:500]
        finally:
            self.preview = None
            try:
                preview.close()
            finally:
                with self.mutex:
                    os.close(descriptor)
                    self.level_check['running'] = False

    def start(self, force=False, full=False):
        if not isinstance(force, bool) or not isinstance(full,bool):
            raise ValueError('force and full must be booleans')
        # Only a user pressing a scan button sets force. Ignore legacy timers,
        # even if an older tab is still open when the service is upgraded.
        if not force:
            return False
        with self.mutex:
            current = self.status()
            if current.get('running') or self._enabled():
                return False
            descriptor = self._lock_scan()
            if descriptor is None:
                return False
            state = dict(state='running', running=True, started=time.time(), updated=time.time(),
                         started_at=iso(time.time()), pid=os.getpid(), token=uuid.uuid4().hex,
                         files=0, completed=0, total=None, path=self.config['beegfs_path'], gap_count=0)
            if self.collect is None:
                state.update(requested_full=full,mode='pending',unit='directories')
            try:
                self.history.recover()
                atomic_json(self.progress_path, state)
                self.thread = threading.Thread(target=self._run, args=(descriptor, state), name='folder-inventory', daemon=True)
                self.thread.start()
            except Exception:
                os.close(descriptor)
                raise
            return True

    def cancel(self):
        with self.mutex:
            if self._enabled():
                atomic_json(self.background_path, dict(enabled=False))
            if self.level_check['running']:
                self.level_stop.set()
                return
            status = self.status()
            if status.get('running'):
                atomic_json(self.cancel_path, dict(token=status['token']))

    def _cancelled(self, token):
        try:
            return bool(token) and json.loads(self.cancel_path.read_text()).get('token') == token
        except (OSError, ValueError):
            return False

    def _run(self, descriptor, state):
        scan = None
        batch, gaps = [], {}
        last_checkpoint = [0]
        def stopped():
            return self._cancelled(state['token'])

        def emit(event):
            kind = event.get('kind')
            if kind == 'file':
                batch.append(event)
                state['files'] += 1
                if len(batch) >= 256:
                    self.history.add_files(scan, batch)
                    batch.clear()
            elif kind == 'gap':
                path = self.history.checked_path(event['path'])
                if len(gaps) < 10000:
                    gaps[path] = dict(path=path, message=str(event['message'])[:1000])
                else:
                    gaps[self.history.root] = dict(path=self.history.root, message='Too many coverage gaps')
                state['gap_count'] = len(gaps)
            elif kind == 'progress':
                state.update({k:event[k] for k in ('completed','total','path','mode','unit','files',
                                                 'reused_files','placement_files','bootstrap') if k in event})
            elif kind == 'indexed_checkpoint':
                self.history.publish_index(scan,self.index,state='partial')
                state['gap_count']=len(self.index.gaps())
            elif kind == 'checkpoint' and time.time()-last_checkpoint[0] >= 60:
                self.history.add_files(scan, batch)
                batch.clear()
                pending = [dict(path=self.history.checked_path(p), message='Not scanned yet') for p in event['pending']]
                self.history.finish(scan, state='partial', gaps=[*gaps.values(), *pending], final=False)
                last_checkpoint[0] = time.time()
            if time.time()-state['updated'] >= 2 or kind == 'progress':
                state['updated'] = time.time()
                atomic_json(self.progress_path, state)

        try:
            scan = self.history.begin(state['started'])
            if self.collect is None:
                collect_indexed(self.config,self.index,stopped,emit,state['requested_full'])
                state['gap_count']=len(self.index.gaps())
                state['state']='cancelled' if stopped() else 'partial' if state['gap_count'] else 'complete'
                if stopped():
                    self.history.finish(scan,state='cancelled')
                else:
                    self.history.publish_index(scan,self.index,state=state['state'],final=True)
            else:
                self.collect(self.config, stopped, emit)
                self.history.add_files(scan, batch)
                state['state'] = 'cancelled' if stopped() else 'partial' if gaps else 'complete'
                self.history.finish(scan, state=state['state'], gaps=list(gaps.values()))
        except TimeoutError as exc:
            state.update(state='partial', error=str(exc))
            if scan is not None:
                if stopped():
                    state['state'] = 'cancelled'
                    state.pop('error', None)
                    self.history.finish(scan, state='cancelled')
                elif self.collect is None:
                    if state['mode']=='pending':
                        state['state']='error'
                        self.history.finish(scan,state='error')
                    else:
                        if not self.index.status().get('pending'):
                            self.index.fail(self.history.root,'Final verification did not finish: '+str(exc))
                        self.history.publish_index(scan,self.index,state='partial',final=True)
                        state['gap_count']=len(self.index.gaps())
                else:
                    self.history.add_files(scan, batch)
                    self.history.finish(scan, state='partial', gaps=[*gaps.values(), dict(path=self.history.root,message=str(exc))])
        except Exception as exc:
            state.update(state='error', error=str(exc))
            if scan is not None:
                self.history.finish(scan, state='error')
        finally:
            try:
                if stopped() and state['state'] != 'cancelled':
                    state['state'] = 'cancelled'
                    state.pop('error', None)
                    if scan is not None:
                        self.history.finish(scan, state='cancelled')
                state.update(running=False, updated=time.time(), finished_at=iso(time.time()))
                atomic_json(self.progress_path, state)
            finally:
                os.close(descriptor)

    def close(self):
        if self.thread and self.thread.is_alive():
            self.cancel()
            self.thread.join(timeout=40)
