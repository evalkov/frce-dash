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
from .index_scan import collect_indexed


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
        # Partial + active index means a timed-out batch with durable work left.
        # Completed coverage gaps and explicit cancellation keep the daily cadence.
        status['resume_at'] = None
        if self.collect is None and status['state'] == 'partial' and not locked and self.index.status().get('active'):
            status['resume_at'] = status['updated'] + 60
        return status

    @property
    def running(self):
        return self.status().get('running', False)

    def view(self, path=None, offset=0, order='usage'):
        result = self.history.view(path, offset, order)
        result['scan'] = {k:v for k,v in self.status().items() if k not in ('token','pid')}
        indexed=self.index.status()
        result['index']=dict(ready=bool(indexed.get('last_full_at')),unfinished=indexed.get('active',False),
                             pending=indexed.get('pending',0),last_full_at=iso(indexed.get('last_full_at')),
                             last_full_complete=indexed.get('last_full_complete',False),
                             next_full_at=iso(indexed['last_full_at']+7*86400) if indexed.get('last_full_at') else None)
        return result

    def start(self, force=False, full=False):
        if not isinstance(force, bool) or not isinstance(full,bool):
            raise ValueError('force and full must be booleans')
        with self.mutex:
            current = self.status()
            due = current.get('started', 0) + (60 if force else 86400)
            if not force and current.get('resume_at') is not None:
                due = current['resume_at']
            if current.get('running') or time.time() < due:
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
            status = self.status()
            if status.get('running') or status.get('resume_at') is not None:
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
