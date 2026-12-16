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
from .index_scan import ScanCancelled, collect_indexed
from .level_scan import collect_levels, publish_levels


class FolderMonitor:
    def __init__(self, config, directory, collect=None):
        self.config, self.collect = config, collect
        scope = hashlib.sha256(json.dumps([config['beegfs_path'], config['hosts']['storage'],
                                          config['service_account'], 'allocated-raid0-v1']).encode()).hexdigest()[:20]
        self.directory = Path(directory) / ('folders-'+scope)
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.history = FolderHistory(self.directory/'history.sqlite', config['beegfs_path'], scope)
        self.index = FolderIndex(self.directory/'index.sqlite',config['beegfs_path'])
        self.progress_path = self.directory/'progress.json'
        self.cancel_path = self.directory/'cancel.json'
        self.thread = None
        self.mutex = threading.Lock()
        self.level_stop = threading.Event()
        self.level_check = dict(running=False)

    def status(self):
        try:
            status = json.loads(self.progress_path.read_text())
        except (OSError, ValueError):
            return dict(state='idle', running=False, resume_at=None)
        descriptor = os.open(self.directory/'scan.lock', os.O_CREAT | os.O_RDWR, 0o600)
        locked = False
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            locked = True
        finally:
            os.close(descriptor)
        status['running'] = status['state'] == 'running' and locked
        if status['state'] == 'running' and not locked:
            status['state'] = 'interrupted'
        if status['state'] == 'partial' and self._cancelled(status.get('token')):
            status['state'] = 'cancelled'
        # Older pages use this field to schedule another batch. Scans are manual.
        status['resume_at'] = None
        return status

    @property
    def running(self):
        return self.level_check['running'] or self.status().get('running', False)

    def view(self, path=None, offset=0, order='usage'):
        result = self.history.view(path, offset, order)
        result['scan'] = {k:v for k,v in self.status().items() if k not in ('token','pid')}
        result['level_check'] = self.level_check.copy()
        indexed=self.index.cycle_info()
        scan=result['scan']
        pending=max(0, scan['total']-scan.get('completed',0)) if scan.get('total') is not None else None
        result['index']=dict(ready=bool(indexed.get('last_full_at')),unfinished=indexed.get('active',False),
                             pending=pending,last_full_at=iso(indexed.get('last_full_at')),
                             last_full_complete=indexed.get('last_full_complete',False),
                             next_full_at=iso(indexed['last_full_at']+7*86400) if indexed.get('last_full_at') else None)
        return result

    def start_levels(self):
        """An explicit depth-limited refresh has no access to the deep work queue."""
        with self.mutex:
            if self.running:
                return False
            descriptor = os.open(self.directory/'scan.lock', os.O_CREAT | os.O_RDWR, 0o600)
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                os.close(descriptor)
                return False
            self.level_stop.clear()
            self.level_check = dict(running=True, checked=0)
            try:
                self.thread = threading.Thread(target=self._run_levels, args=(descriptor,),
                                               name='three-level-scan', daemon=True)
                self.thread.start()
            except Exception:
                self.level_check = dict(running=False)
                os.close(descriptor)
                raise
            return True

    def _run_levels(self, descriptor):
        stopped = self.level_stop.is_set
        counts = [0, 0]
        prior_count = 0

        def progress(service, folders, files):
            counts[int(service)] = folders
            self.level_check['checked'] = prior_count + sum(counts)

        try:
            result = collect_levels(self.config, stopped, progress)
            publish_levels(self.history, self.index, result, stopped)
            # Show the first map promptly, then finish remaining shallow folders
            # within this same manual request. Never schedule a later restart.
            if (result['timed_out'] and not stopped() and
                    len(json.dumps(result['covered'])) < 850000):
                prior_count = len(result['covered'])
                counts[:] = [0, 0]
                result = collect_levels(self.config, stopped, progress, budget=215, previous=result)
                publish_levels(self.history, self.index, result, stopped)
        except ScanCancelled:
            self.level_check['stopped'] = True
        except Exception as exc:
            self.level_check['error'] = str(exc)[:500]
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
            if current.get('running'):
                return False
            descriptor = os.open(self.directory/'scan.lock', os.O_CREAT | os.O_RDWR, 0o600)
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                os.close(descriptor)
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
