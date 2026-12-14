"""Standalone read-only BeeGFS worker; sent over SSH, never installed remotely."""

import json
import os
import re
import resource
import signal
import stat
import subprocess
import sys
import threading
import time


def parse_entries(output, count):
    chunks = re.split(r'(?m)^Entry type: ', output)[1:]
    if len(chunks) != count:
        raise ValueError('Incomplete file placement response')
    entries = []
    for chunk in chunks:
        kind = re.search(r'(?m)^\+ Type: (\S+)', chunk)
        actual = re.search(r'actual: (\d+)', chunk)
        targets = [int(n) for n in re.findall(r'(?m)^  \+ (\d+)\s*$', chunk)]
        if not kind or not actual or len(targets) != int(actual[1]):
            raise ValueError('Unrecognized file placement')
        entries.append(dict(kind=kind[1], targets=targets))
    return entries


def placement_state(entry, targets):
    if entry['kind'] != 'RAID0' or not entry['targets']:
        return 'unmeasured'
    assigned = set(entry['targets'])
    if assigned <= targets:
        return 'pool1'
    return 'unmeasured' if assigned & targets else 'other'


def run_probe(settings):
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    root, scope = settings['root'], settings['path']
    base = ['/usr/bin/beegfs-ctl', '--cfgFile='+settings['beegfs_config'], '--sysNoEnterpriseFeatureMsg=true']
    targets = set(settings['targets'])
    active = []
    output_lock = threading.Lock()
    done = threading.Event()
    errors = [0]

    def emit(value):
        with output_lock:
            print(json.dumps(value, ensure_ascii=True), flush=True)

    def stop(*_):
        raise SystemExit(2)

    def watch_input():
        # stdin remains open during collection; SSH disconnect/cancel closes it.
        try:
            os.read(sys.stdin.fileno(), 1)
        finally:
            if not done.is_set():
                os.kill(os.getpid(), signal.SIGTERM)

    def heartbeat():
        while not done.wait(10):
            try:
                emit(dict(kind='heartbeat', path=scope))
            except (BrokenPipeError, OSError):
                os.kill(os.getpid(), signal.SIGTERM)
                return

    def gap(path, message):
        errors[0] += 1
        emit(dict(kind='gap', path=path, message=message[:1000]))

    def check(paths):
        # NUL input preserves spaces/newlines. Any failed batch stays unmeasured.
        process = subprocess.Popen(base + ['--getentryinfo', '--nomappings', '--null', '-'],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   universal_newlines=True, start_new_session=True)
        active.append(process)
        try:
            out, err = process.communicate('\0'.join(paths)+'\0', timeout=30)
            if process.returncode or err.strip():
                raise ValueError(err.strip() or 'File placement query failed')
            entries = parse_entries(out, len(paths))
            for path, entry in zip(paths, entries):
                try:
                    info = os.lstat(path)
                    if not stat.S_ISREG(info.st_mode):
                        continue
                    placement = placement_state(entry, targets)
                    if placement == 'pool1':
                        emit(dict(kind='file', path=path, identity=f'{info.st_dev}:{info.st_ino}',
                                  allocated=info.st_blocks*512, logical=info.st_size, modified=info.st_mtime))
                    elif placement == 'unmeasured':
                        gap(os.path.dirname(path), 'Mixed-pool or mirrored placement is unmeasured')
                except OSError as exc:
                    gap(os.path.dirname(path), str(exc))
        except (ValueError, subprocess.TimeoutExpired) as exc:
            for parent in sorted({os.path.dirname(p) for p in paths}):
                gap(parent, str(exc))
        finally:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGKILL)
            process.wait()
            active.remove(process)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    threading.Thread(target=watch_input, daemon=True).start()
    threading.Thread(target=heartbeat, daemon=True).start()
    finder = None
    try:
        emit(dict(kind='started', path=scope, uid=os.getuid()))
        batch = []
        if settings.get('shallow'):
            candidates = (entry.path for entry in os.scandir(scope) if entry.is_file(follow_symlinks=False))
        else:
            finder = subprocess.Popen(base + ['--find', '--storagepoolid=1', '--onlyallocated', scope],
                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True,
                                      start_new_session=True, bufsize=1)
            active.append(finder)

            def diagnostics():
                for line in finder.stderr:
                    if line.strip():
                        gap(scope, line.strip())
            diagnostic_thread = threading.Thread(target=diagnostics)
            diagnostic_thread.start()
            candidates = (os.path.join(scope, line.rstrip('\n')) for line in finder.stdout)
        for candidate in candidates:
            path = os.path.normpath(candidate)
            try:
                info = os.lstat(path)
                if not stat.S_ISREG(info.st_mode) or not info.st_blocks:
                    continue
            except OSError as exc:
                gap(scope, str(exc))
                continue
            # A finder line must identify a real in-scope file without symlink aliases.
            if (not path.startswith(root+'/') or not path.startswith(scope.rstrip('/')+'/')
                    or os.path.realpath(path) != path):
                gap(scope, 'An ambiguous or symlinked finder path was omitted')
                continue
            batch.append(path)
            if len(batch) == 64:
                check(batch)
                batch = []
        if batch:
            check(batch)
        if finder:
            code = finder.wait()
            diagnostic_thread.join(timeout=5)
            if code:
                gap(scope, f'Pool 1 finder exited {code}')
        emit(dict(kind='finished', path=scope, complete=errors[0] == 0))
    except (OSError, ValueError) as exc:
        gap(scope, str(exc))
    finally:
        done.set()
        for process in active:
            if process.poll() is None:
                os.killpg(process.pid, signal.SIGKILL)
            process.wait()
