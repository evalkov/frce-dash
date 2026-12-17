"""Sequential, bounded transfer-host inventories with explicit account routing."""

import json
from pathlib import Path
import re
import select
import shlex
import signal
import os
import subprocess
import time

from .beegfs import parse_pools
from .collector import collect_ssh


SSH_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=6',
               '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ServerAliveInterval=5',
               '-o', 'ServerAliveCountMax=2', '-o', 'LogLevel=ERROR']


def discovery_program(root, service_account):
    return f'''import os,json,pwd,socket
root={root!r}
service_account={service_account!r}
uid=pwd.getpwnam(service_account).pw_uid if service_account else None
scopes=[]
gaps=[]
def partition(path):
    if os.path.realpath(path)!=path:
        raise ValueError('Expected a folder without symlinks')
    info=os.stat(path,follow_symlinks=False)
    scopes.append(dict(path=path,shallow=True,service=info.st_uid==uid,modified=info.st_mtime))
    try:
        with os.scandir(path) as entries:
            for entry in entries:
                if entry.is_dir(follow_symlinks=False):
                    # For a shared account, route nested projects by their own UID.
                    if path==root and uid is not None:
                        partition(entry.path)
                    else:
                        info=entry.stat(follow_symlinks=False)
                        scopes.append(dict(path=entry.path,shallow=False,service=info.st_uid==uid,modified=info.st_mtime))
    except OSError as exc:
        gaps.append(dict(path=path,message=str(exc)))
partition(root)
print(json.dumps(dict(scopes=scopes,gaps=gaps,host=socket.getfqdn())))
'''


def preflight(config):
    base = ['/usr/bin/beegfs-ctl', '--cfgFile='+config['beegfs_config'], '--sysNoEnterpriseFeatureMsg=true']
    results = collect_ssh(config['hosts']['storage'], [
        dict(key='pools', argv=base+['--liststoragepools']),
        dict(key='roots', argv=['python3', '-c', discovery_program(config['beegfs_path'], config['service_account'])])])
    for result in results.values():
        if result['exit_code'] or result['stderr'].strip():
            raise ValueError(result['stderr'].strip() or 'Folder discovery failed')
    pools = parse_pools(results['pools']['stdout'])
    targets = next(p['target_ids'] for p in pools if p['id'] == 1)
    if not targets:
        raise ValueError('Pool 1 has no discovered targets')
    roots = json.loads(results['roots']['stdout'])
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9.-]{0,199}', roots['host']):
        raise ValueError('Invalid transfer host identity')
    return targets, roots


def stream_probe(config, settings, host, stopped, emit, deadline):
    source = Path(__file__).with_name('folder_probe.py').read_text()
    source += '\nrun_probe('+repr(settings)+')\n'
    remaining = max(1, int(deadline-time.monotonic()))
    command = shlex.join(['timeout', '--signal=TERM', '--kill-after=5s', str(remaining),
                          'python3', '-I', '-u', '-c', source])
    if settings.get('service'):
        if not config['service_account']:
            raise ValueError('No service account configured for this folder')
        command = shlex.join(['ssh', *SSH_OPTIONS, config['service_account']+'@'+host, command])
    process = subprocess.Popen(['ssh', *SSH_OPTIONS, config['hosts']['storage'], command],
                               stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                               bufsize=0, start_new_session=True)
    buffer, diagnostic, finished = b'', b'', False
    streams = [process.stdout, process.stderr]
    try:
        while streams:
            if stopped():
                return
            if time.monotonic() >= deadline:
                raise TimeoutError('Folder scan reached its two-hour budget')
            ready, _, _ = select.select(streams, [], [], 1)
            for stream in ready:
                chunk = os.read(stream.fileno(), 65536)
                if not chunk:
                    streams.remove(stream)
                    continue
                if stream is process.stderr:
                    diagnostic = (diagnostic+chunk)[-4000:]
                    continue
                buffer += chunk
                while b'\n' in buffer:
                    line, buffer = buffer.split(b'\n', 1)
                    if not line.strip():
                        continue
                    event = json.loads(line)
                    finished |= event.get('kind') == 'finished'
                    emit(event)
                if len(buffer) > 1_000_000:
                    raise ValueError('Oversized folder probe response')
        code = process.wait(timeout=5)
        if not finished or code or diagnostic.strip():
            emit(dict(kind='gap', path=settings['path'],
                      message=diagnostic.decode(errors='replace').strip() or f'Folder probe incomplete (exit {code})'))
    finally:
        # EOF is a cooperative cancellation signal through both SSH hops.
        process.stdin.close()
        try:
            process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=2)
        process.stdout.close()
        process.stderr.close()


def collect_inventory(config, stopped, emit):
    deadline = time.monotonic()+7200
    targets, discovery = preflight(config)
    root = config['beegfs_path']
    for gap in discovery['gaps']:
        emit(dict(kind='gap', **gap))
    scopes = sorted(discovery['scopes'], key=lambda row: (not row['shallow'], row['service'], row['path']))
    for index, scope in enumerate(scopes):
        if stopped():
            return
        path = scope['path']
        if not (path == root or path.startswith(root+'/')) or '..' in Path(path).parts:
            raise ValueError('Discovered scope lies outside the lab root')
        emit(dict(kind='progress', path=path, completed=index, total=len(scopes)))
        settings = dict(scope, root=root, targets=targets, beegfs_config=config['beegfs_config'])
        try:
            stream_probe(config, settings, discovery['host'], stopped, emit, deadline)
        except (ValueError, OSError, subprocess.SubprocessError) as exc:
            emit(dict(kind='gap', path=path, message=str(exc)))
        if not stopped():
            emit(dict(kind='checkpoint', pending=[row['path'] for row in scopes[index+1:]]))
        if time.monotonic() >= deadline:
            raise TimeoutError('Folder scan reached its two-hour budget')
    if not stopped():
        after, _ = preflight(config)
        if set(after) != set(targets):
            raise ValueError('Pool 1 membership changed during the scan; placement needs rechecking')
        emit(dict(kind='progress', path=root, completed=len(scopes), total=len(scopes)))
