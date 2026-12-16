"""Resumable index collection over bounded, persistent read-only SSH sessions."""

from contextlib import ExitStack
import json
import os
from pathlib import Path
import select
import shlex
import signal
import subprocess
import time

from .folder_scan import SSH_OPTIONS, preflight


class ScanCancelled(Exception):
    pass


class IndexSession:
    def __init__(self,config,host,targets,service,stopped,deadline):
        self.stopped,self.deadline=stopped,deadline
        self.buffer,self.diagnostic=b'',b''
        source=Path(__file__).with_name('folder_probe.py').read_text()+'\n'+Path(__file__).with_name('index_probe.py').read_text()
        settings=dict(root=config['beegfs_path'],targets=targets,beegfs_config=config['beegfs_config'])
        source+='\nrun_index_probe('+repr(settings)+')\n'
        command=shlex.join(['timeout','--signal=TERM','--kill-after=5s',str(max(1,int(deadline-time.monotonic()))),'python3','-I','-u','-c',source])
        if service:
            command=shlex.join(['ssh',*SSH_OPTIONS,config['service_account']+'@'+host,command])
        self.process=subprocess.Popen(['ssh',*SSH_OPTIONS,config['hosts']['storage'],command],
                                      stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,
                                      start_new_session=True,bufsize=0)
        self.streams=[self.process.stdout,self.process.stderr]
        os.set_blocking(self.process.stdin.fileno(),False)
        try:
            while self.read()['kind']!='ready':
                pass
        except BaseException:
            self.close()
            raise

    def check(self):
        if self.stopped():
            raise ScanCancelled()
        if time.monotonic()>=self.deadline:
            raise TimeoutError('Folder update reached its two-hour budget; unfinished directories can resume')

    def read(self):
        while True:
            self.check()
            if b'\n' in self.buffer:
                line,self.buffer=self.buffer.split(b'\n',1)
                event=json.loads(line)
                if event['kind']=='fatal':
                    raise ValueError(event['message'])
                return event
            if not self.streams:
                raise ValueError(self.diagnostic.decode(errors='replace').strip() or 'Index worker disconnected')
            ready,_,_=select.select(self.streams,[],[],1)
            for stream in ready:
                chunk=os.read(stream.fileno(),65536)
                if not chunk:
                    self.streams.remove(stream)
                elif stream is self.process.stderr:
                    self.diagnostic=(self.diagnostic+chunk)[-4000:]
                else:
                    self.buffer+=chunk
                    if len(self.buffer)>1000000:
                        raise ValueError('Oversized index response')

    def request(self,command):
        payload=(json.dumps(command,ensure_ascii=True)+'\n').encode()
        if len(payload)>1000000:
            raise ValueError('Oversized index request')
        offset=0
        while offset<len(payload):
            self.check()
            _,ready,_=select.select([],[self.process.stdin],[],1)
            if ready:
                offset+=os.write(self.process.stdin.fileno(),payload[offset:])
        while True:
            event=self.read()
            yield event
            if event['kind']=='done':
                break

    def close(self):
        self.process.stdin.close()  # EOF cancels through both SSH hops.
        try:
            self.process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            os.killpg(self.process.pid,signal.SIGKILL)
            self.process.wait(timeout=2)
        self.process.stdout.close()
        self.process.stderr.close()

    def __enter__(self):
        return self

    def __exit__(self,*unused):
        self.close()


def batches(rows,size=64):
    batch=[]
    for row in rows:
        batch.append(row)
        if len(batch)==size:
            yield batch
            batch=[]
    if batch:
        yield batch


def update_directory(index,session,task,observed,full,emit):
    path=task['path']
    listed=full or not task['full_at'] or task['stamp']!=observed['stamp']
    index.stage(path)
    messages=[]
    files,children=[],[]
    def consume(command):
        result=None
        for event in session.request(command):
            kind=event['kind']
            if kind=='file':
                files.append(event)
                if len(files)>=128:
                    index.stage_files(files)
                    files.clear()
            elif kind=='child':
                children.append(event)
                if len(children)>=128:
                    index.stage_children(children)
                    children.clear()
            elif kind=='gap':
                if len(messages)<20:
                    messages.append(event['message'])
            elif kind=='heartbeat':
                emit(event)
            elif kind=='done':
                result=event
                index.metrics(event['metrics'])
        if result is None or not result['complete']:
            messages.append('Directory verification incomplete')
        return result
    if listed:
        result=consume(dict(op='snapshot',path=path,shallow=bool(task['shallow'])))
    else:
        for batch in batches(index.files(path)):
            consume(dict(op='files',files=batch))
        # A vanished cached file is a deletion only if its enclosing namespace
        # remains unchanged and accessible through this final check.
        result=consume(dict(op='validate',path=path,stamp=observed['stamp']))
    if messages:
        index.fail(path,'; '.join(messages))
    else:
        index.stage_files(files)
        index.stage_children(children)
        index.commit(path,result['stamp'],listed,listed)


def collect_indexed(config,index,stopped,emit,full=False,preflight_fn=preflight,
                    session_factory=IndexSession,budget=7200):
    deadline=time.monotonic()+budget
    targets,discovery=preflight_fn(config)
    if discovery['gaps']:
        raise ValueError('Lab folder discovery is incomplete: '+discovery['gaps'][0]['message'])
    cycle=index.begin(targets,discovery['scopes'],full)
    last_checkpoint=0
    last_progress=float('-inf')
    with ExitStack() as stack:
        sessions={}
        def progress(path,force=False):
            nonlocal last_progress
            now=time.monotonic()
            # Counting the full queue and persisting progress for every directory
            # overwhelms cheap metadata checks on a large index.
            if not force and now-last_progress<2:
                return
            last_progress=now
            state=index.status()
            emit(dict(kind='progress',path=path,completed=state['completed'],total=state['total'],
                      mode=state['mode'],unit='directories',files=state['metrics'].get('files_checked',0),
                      reused_files=state['metrics'].get('reused_files',0),
                      placement_files=state['metrics'].get('placement_files',0),
                      bootstrap=not state.get('last_full_at')))
        def account(service,selected):
            nonlocal last_checkpoint
            if service not in sessions:
                sessions[service]=stack.enter_context(session_factory(config,discovery['host'],targets,service,stopped,deadline))
            session=sessions[service]
            observations={}
            for event in session.request(dict(op='inspect',paths=[task['path'] for task in selected])):
                if event['kind']=='directory':
                    observations[event['path']]=event
                elif event['kind']=='done':
                    index.metrics(event['metrics'])
                elif event['kind']=='heartbeat':
                    emit(event)
            for task in selected:
                path=task['path']
                if not index.is_pending(path):
                    continue
                progress(path)
                observed=observations.get(path)
                if observed is None:
                    raise ValueError('Incomplete directory inspection response')
                if observed['state']=='missing':
                    index.remove(path)
                elif observed['state']=='error':
                    index.fail(path,observed['message'])
                else:
                    update_directory(index,session,task,observed,cycle['mode']=='full',emit)
                if time.monotonic()-last_checkpoint>=60:
                    emit(dict(kind='indexed_checkpoint'))
                    last_checkpoint=time.monotonic()
                progress(path)
            progress(selected[-1]['path'],force=True)
        unavailable=set()
        progress(index.root,force=True)
        try:
            while True:
                if stopped():
                    return
                if time.monotonic()>=deadline:
                    raise TimeoutError('Folder update reached its two-hour budget; unfinished directories can resume')
                tasks=index.tasks()
                if not tasks:
                    break
                for service in {bool(task['service']) for task in tasks}:
                    selected=[task for task in tasks if bool(task['service'])==service]
                    if service in unavailable:
                        index.fail_account(service,'Account unavailable during this update')
                        continue
                    try:
                        account(service,selected)
                    except (TimeoutError,ScanCancelled):
                        raise
                    except (OSError,ValueError,subprocess.SubprocessError) as exc:
                        failed=sessions.pop(service,None)
                        if failed:
                            failed.close()
                        unavailable.add(service)
                        index.fail_account(service,str(exc))
                        progress(index.root,force=True)
        except ScanCancelled:
            progress(index.root,force=True)
            return
        except TimeoutError:
            progress(index.root,force=True)
            raise
    if not stopped():
        after,new_discovery=preflight_fn(config)
        if time.monotonic()>=deadline:
            index.fail(index.root,'Verification exceeded the collection budget; another update is required')
            raise TimeoutError('Folder update reached its two-hour budget during final verification')
        if set(after)!=set(targets):
            raise ValueError('Pool 1 membership changed; the next update will rebuild placement')
        scope_keys=lambda value:{(s['path'],bool(s['shallow']),bool(s['service'])) for s in value['scopes']}
        if new_discovery['gaps'] or scope_keys(discovery)!=scope_keys(new_discovery):
            index.fail(index.root,'Lab folder discovery changed during collection; another update is required')
        index.finish()
        progress(index.root,force=True)
