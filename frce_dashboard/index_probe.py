"""Read-only directory operations. Kept compatible with remote Python 3.6."""

from collections import deque
import heapq
import json
import os
import queue
import random
import resource
import signal
import stat
import subprocess
import sys
import threading
import time

if __package__:
    from .folder_probe import parse_entries, placement_state


RECENT_DEPTH = 5
RECENT_ENTRIES = 2048


class RecentQueue:
    """Alternate selected folders with their newest children, within one account's limits."""

    def __init__(self, root, discovered):
        self.root = root
        self.discovered = discovered
        self.now = time.time()
        self.known = set()
        self.seeds = deque()
        self.children = []
        self.remaining = 192

    def add(self, path, shallow=False):
        depth = path[len(self.root):].count('/')
        if path in self.known or depth > RECENT_DEPTH:
            return False
        self.known.add(path)
        self.seeds.append((path, shallow, depth))
        return True

    def newest(self, entries, depth):
        # Ancestor timestamps do not reflect in-place writes. Once inside a
        # selected run we can sample older subdirectories too.
        for rank, (stamp, path) in enumerate(heapq.nlargest(32 if depth < 3 else 8, entries)):
            old = stamp < self.now-7*86400
            if old and depth < 3:
                break
            if path not in self.known:
                self.known.add(path)
                # Each parent's newest child gets a turn before second choices.
                heapq.heappush(self.children, (old, rank, -stamp, path, depth+1))

    def __iter__(self):
        while self.remaining and (self.seeds or self.children):
            if self.seeds:
                self.remaining -= 1
                yield self.seeds.popleft()
            if self.children and self.remaining:
                self.remaining -= 1
                _, _, _, path, depth = heapq.heappop(self.children)
                self.discovered(path)
                yield path, False, depth


def signature(info):
    stamp=':'.join(str(value) for value in (info.st_dev,info.st_ino,info.st_mode,
        info.st_size,info.st_blocks,info.st_nlink,info.st_mtime_ns,info.st_ctime_ns))
    if stat.S_ISREG(info.st_mode):
        stamp+=':uid='+str(info.st_uid)
    return stamp


class LevelQueue:
    """Rotate between top-level folders and sample their known children without replacement."""

    def __init__(self, root, rng=None):
        self.root = root
        self.rng = rng or random.Random()
        self.known = set()
        self.upper = deque()
        self.projects = {}
        self.runs = []

    def add(self, path, shallow=False):
        depth = path[len(self.root):].count('/')
        if depth > 3 or path in self.known:
            return False
        self.known.add(path)
        task = path, shallow, depth
        if depth == 0:
            self.upper.appendleft(task)
        elif depth == 1:
            self.upper.append(task)
        elif depth == 2:
            self.projects.setdefault(os.path.dirname(path), []).append(task)
        else:
            self.runs.append(task)
        return True

    def draw(self, tasks, first=0):
        i = self.rng.randrange(first, len(tasks))
        tasks[i], tasks[-1] = tasks[-1], tasks[i]
        return tasks.pop()

    def __iter__(self):
        while self.upper or self.projects or self.runs:
            if self.upper:
                yield self.upper.popleft()
            elif self.projects:
                branches = list(self.projects)
                self.rng.shuffle(branches)
                for branch in branches:
                    tasks = self.projects[branch]
                    project = self.draw(tasks)
                    if not tasks:
                        del self.projects[branch]
                    first = len(self.runs)
                    yield project
                    # Give this project an early reading, then share a turn
                    # with all available runs, including very wide projects.
                    if len(self.runs) > first:
                        yield self.draw(self.runs, first)
                    if self.runs:
                        yield self.draw(self.runs)
            else:
                yield self.draw(self.runs)


class Inspector:
    def __init__(self,settings,placements):
        self.root=settings['root']
        self.root_info=os.lstat(self.root)
        self.placements=placements

    def checked(self,path):
        if (not isinstance(path,str) or '\0' in path or os.path.normpath(path)!=path
                or not (path==self.root or path.startswith(self.root+'/'))):
            raise ValueError('Path is outside the lab root')
        return path

    def directory(self,path):
        self.checked(path)
        info=os.lstat(path)
        if not stat.S_ISDIR(info.st_mode) or info.st_dev!=self.root_info.st_dev or os.path.realpath(path)!=path:
            raise ValueError('Symlink or filesystem boundary is unmeasured')
        self.metrics['directories_checked']+=1
        return dict(path=path,stamp=signature(info),identity=str(info.st_dev)+':'+str(info.st_ino))

    def file(self,path):
        self.checked(path)
        info=os.lstat(path)
        self.metrics['files_checked']+=1
        if not stat.S_ISREG(info.st_mode) or info.st_dev!=self.root_info.st_dev:
            raise ValueError('File type or filesystem changed')
        return dict(path=path,identity=str(info.st_dev)+':'+str(info.st_ino),allocated=info.st_blocks*512,
                    logical=info.st_size,modified=info.st_mtime,uid=info.st_uid,stamp=signature(info))

    def verify(self,records,emit):
        if not records:
            return
        states=self.placements([r['path'] for r in records])
        self.metrics['placement_files']+=len(records)
        for record in records:
            path=record['path']
            try:
                current=self.file(path)
                if current['stamp']!=record['stamp']:
                    raise ValueError('File changed during placement verification')
                placement=states[path]
                if placement=='pool1' or current['allocated']==0:
                    emit(dict(current,kind='file',placement='pool1' if placement=='pool1' else 'watch',
                              verified=time.time(),reused=False))
                elif placement!='other':
                    raise ValueError('Mixed-pool or mirrored placement is unmeasured')
            except (OSError,ValueError) as exc:
                emit(dict(kind='gap',path=os.path.dirname(path),message=str(exc)))

    def levels(self,scopes,emit,covered=(),discover=False,skip=(),recent=False):
        def discovered(path):
            if discover:
                emit(dict(kind='discovered',path=path))

        work=RecentQueue(self.root,discovered) if recent else LevelQueue(self.root)
        limit=RECENT_DEPTH if recent else 3
        work.known.update(skip)
        for scope in scopes:
            work.add(self.checked(scope['path']),scope['shallow'])

        covered=set(covered)
        batch=[]
        listed={}
        failed=set()
        def gap(path,reason):
            if path not in failed:
                failed.add(path)
                emit(dict(kind='gap',path=path,message=str(reason)[:1000]))

        def verified(event):
            if event['kind']=='gap':
                gap(event['path'],event['message'])
            elif event['placement']=='pool1':
                emit(event)

        def check(records,retry=True):
            try:
                self.verify(records,verified)
            except (OSError,ValueError,KeyError,subprocess.SubprocessError) as exc:
                # A disappearing file can invalidate a whole placement response.
                # Split once at a folder boundary, without retrying timeouts.
                parents=[os.path.dirname(r['path']) for r in records]
                if retry and isinstance(exc,ValueError) and parents[0]!=parents[-1]:
                    cuts=[i for i in range(1,len(parents)) if parents[i]!=parents[i-1]]
                    cut=cuts[len(cuts)//2]
                    check(records[:cut],False)
                    check(records[cut:],False)
                    return
                for parent in parents:
                    gap(parent,exc)

        last_flush=time.monotonic()
        def flush():
            nonlocal last_flush
            # Placement queries span many small folders. Only already-ended
            # listings can be marked covered when a large folder fills a batch.
            if batch:
                check(batch)
            batch.clear()
            for path,stamp in listed.items():
                if path in failed:
                    continue
                try:
                    if self.directory(path)['stamp']!=stamp:
                        raise ValueError('Directory changed during collection')
                except (OSError,ValueError) as exc:
                    gap(path,exc)
                else:
                    emit(dict(kind='covered',path=path))
            listed.clear()
            last_flush=time.monotonic()

        def add_file(path):
            batch.append(self.file(path))
            if len(batch)>=256:
                flush()

        def listing(path,shallow,depth):
            if path in covered and (shallow or depth==limit):
                return
            try:
                before=self.directory(path)
                children=[]
                names=[]
                with os.scandir(path) as entries:
                    for number,entry in enumerate(entries,1):
                        if recent and number>RECENT_ENTRIES:
                            gap(path,'Over the quick scan limit of {:,} entries. Use a deep scan to include this folder.'.format(RECENT_ENTRIES))
                            break
                        try:
                            if path not in covered and entry.is_file(follow_symlinks=False):
                                if recent:
                                    names.append(entry.path)
                                else:
                                    add_file(entry.path)
                            elif not shallow and depth<limit and entry.is_dir(follow_symlinks=False):
                                if recent:
                                    if len(children)<512 and entry.path not in work.known:
                                        stamp=entry.stat(follow_symlinks=False).st_mtime
                                        if stamp<=work.now:
                                            children.append((stamp,entry.path))
                                elif work.add(entry.path):
                                    discovered(entry.path)
                        except (OSError,ValueError) as exc:
                            gap(path,exc)
                        if number%256==0:
                            yield
                if recent:
                    work.newest(children, depth)
                    # Skip placement queries for oversized or failed listings.
                    # The saved reading stays in the map until a full check.
                    if path in failed:
                        return
                    for number,name in enumerate(names,1):
                        add_file(name)
                        if number%256==0:
                            yield
                if path not in covered:
                    listed[path]=before['stamp']
            except (OSError,ValueError) as exc:
                gap(path,exc)

        # A busy directory keeps its iterator across turns. Only completed
        # listings become eligible for verification and publication.
        paused=deque()
        def advance(iterator):
            try:
                next(iterator)
                paused.append(iterator)
            except StopIteration:
                pass
            # Get the first result out quickly. Later rounds often mix empty
            # parents with runs, so allow sparse batches to fill a little more.
            ready = len(listed)>=64 and (not self.metrics['placement_files'] or len(batch)>=64)
            if ready or len(listed)>=128 or (listed and time.monotonic()-last_flush>=1.5):
                flush()
        try:
            while True:
                for number,task in enumerate(work):
                    while len(paused)>=8:
                        advance(paused.popleft())
                    advance(listing(*task))
                    if paused and number%4==3:
                        advance(paused.popleft())
                if not paused:
                    break
                advance(paused.popleft())
            flush()
        finally:
            for iterator in paused:
                iterator.close()

    def execute(self,command,output):
        self.metrics=dict(directories_checked=0,files_checked=0,placement_files=0,reused_files=0)
        result=dict(kind='done',complete=True)
        def emit(event):
            if event['kind']=='gap':
                result['complete']=False
            output(event)
        try:
            current=os.lstat(self.root)
            if (current.st_dev,current.st_ino)!=(self.root_info.st_dev,self.root_info.st_ino):
                raise ValueError('Lab mount changed during collection')
            op=command['op']
            if op=='levels':
                self.levels(command['scopes'],emit,command.get('covered',()),command.get('discover',False),
                            command.get('skip',()),command.get('recent',False))
            elif op=='inspect':
                if len(command['paths'])>64:
                    raise ValueError('Directory batch exceeds limit')
                for path in command['paths']:
                    try:
                        info=self.directory(path)
                        emit(dict(info,kind='directory',state='present'))
                    except (OSError,ValueError) as exc:
                        missing=False
                        if isinstance(exc,FileNotFoundError) and path!=self.root:
                            try:
                                parent=os.path.dirname(self.checked(path))
                                self.directory(parent)
                                with os.scandir(parent) as entries:
                                    missing=not any(e.name==os.path.basename(path) for e in entries)
                            except (OSError,ValueError):
                                pass
                        emit(dict(kind='directory',path=path,state='missing' if missing else 'error',message=str(exc)))
            elif op=='files':
                if len(command['files'])>512:
                    raise ValueError('File batch exceeds limit')
                changed=[]
                for previous in command['files']:
                    try:
                        current=self.file(previous['path'])
                        # Older file stamps already cover inode and ctime. Upgrade
                        # a match using the owner from this stat, retaining placement.
                        if (current['stamp']==previous['stamp'] or
                                current['stamp'].rpartition(':uid=')[0]==previous['stamp']):
                            self.metrics['reused_files']+=1
                            emit(dict(previous,kind='file',reused=True,uid=current['uid'],stamp=current['stamp']))
                        else:
                            changed.append(current)
                    except FileNotFoundError:
                        pass  # Parent stamp is revalidated before committing the directory.
                    except (OSError,ValueError) as exc:
                        emit(dict(kind='gap',path=os.path.dirname(previous['path']),message=str(exc)))
                # Amortize round trips for cache hits without enlarging
                # placement requests for files that actually changed.
                for start in range(0,len(changed),64):
                    self.verify(changed[start:start+64],emit)
            elif op in ('snapshot','validate'):
                path=command['path']
                before=self.directory(path)
                if op=='snapshot':
                    batch=[]
                    with os.scandir(path) as entries:
                        for entry in entries:
                            if entry.is_dir(follow_symlinks=False):
                                if not command.get('shallow'):
                                    emit(dict(self.directory(entry.path),kind='child'))
                            elif entry.is_file(follow_symlinks=False):
                                batch.append(self.file(entry.path))
                                if len(batch)==64:
                                    self.verify(batch,emit)
                                    batch=[]
                    self.verify(batch,emit)
                after=self.directory(path)
                if after['stamp']!=(before['stamp'] if op=='snapshot' else command['stamp']):
                    raise ValueError('Directory changed during collection; retry required')
                result['stamp']=after['stamp']
            else:
                raise ValueError('Unknown index operation')
        except (OSError,ValueError,subprocess.SubprocessError) as exc:
            emit(dict(kind='gap',path=command.get('path',self.root),message=str(exc)))
        result['metrics']=self.metrics
        # The next heartbeat must not repeat checks in a completed response.
        self.metrics={}
        return result


def run_index_probe(settings,placements=None,verify_mount=True):
    resource.setrlimit(resource.RLIMIT_CORE,(0,0))
    done=threading.Event()
    output_lock=threading.Lock()
    commands=queue.Queue(maxsize=2)
    active=[]
    inspector=None
    def emit(event):
        with output_lock:
            if event['kind']=='heartbeat':
                # Sample under the output lock so a late pulse cannot arrive
                # after the corresponding command's final totals.
                event['inflight_files']=getattr(inspector,'metrics',{}).get('files_checked',0)
            print(json.dumps(event,ensure_ascii=True),flush=True)
    def stop(*unused):
        raise SystemExit(2)
    def read_commands():
        buffer=b''
        try:
            while not done.is_set():
                chunk=os.read(sys.stdin.fileno(),65536)
                if not chunk:
                    break
                buffer+=chunk
                if len(buffer)>1000000:
                    raise ValueError('Oversized index request')
                while b'\n' in buffer:
                    line,buffer=buffer.split(b'\n',1)
                    commands.put(json.loads(line))
        finally:
            if not done.is_set():
                os.kill(os.getpid(),signal.SIGTERM)
    def heartbeat():
        while not done.wait(10):
            try:
                emit(dict(kind='heartbeat'))
            except OSError:
                os.kill(os.getpid(),signal.SIGTERM)
                return
    def invoke(arguments,input_text=None):
        base=['/usr/bin/beegfs-ctl','--cfgFile='+settings['beegfs_config'],'--sysNoEnterpriseFeatureMsg=true']
        process=subprocess.Popen(base+arguments,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,
                                 universal_newlines=True,start_new_session=True)
        active.append(process)
        try:
            out,err=process.communicate(input_text,timeout=30)
            if process.returncode or err.strip():
                raise ValueError(err.strip() or 'BeeGFS metadata query failed')
            return out
        finally:
            if process.poll() is None:
                os.killpg(process.pid,signal.SIGKILL)
            process.wait()
            active.remove(process)
    def lookup(paths):
        entries=parse_entries(invoke(['--getentryinfo','--nomappings','--null','-'],'\0'.join(paths)+'\0'),len(paths))
        return {path:placement_state(entry,set(settings['targets'])) for path,entry in zip(paths,entries)}
    signal.signal(signal.SIGTERM,stop)
    signal.signal(signal.SIGINT,stop)
    threading.Thread(target=read_commands,daemon=True).start()
    pulse=threading.Thread(target=heartbeat,daemon=True)
    pulse.start()
    try:
        if verify_mount:
            output=invoke(['--getentryinfo','--nomappings',settings['root']])
            if 'Entry type: directory' not in output:
                raise ValueError('Lab root is not a verified BeeGFS directory')
        inspector=Inspector(settings,placements or lookup)
        emit(dict(kind='ready',uid=os.getuid()))
        while True:
            command=commands.get()
            if command.get('op')=='close':
                break
            emit(inspector.execute(command,emit))
    except (OSError,ValueError,subprocess.SubprocessError) as exc:
        emit(dict(kind='fatal',message=str(exc)))
    finally:
        done.set()
        pulse.join(timeout=1)
        for process in active:
            if process.poll() is None:
                os.killpg(process.pid,signal.SIGKILL)
            process.wait()
