"""A bounded scratch allocation measurement performed inside a Slurm job."""

from datetime import datetime, timezone
import inspect
import json
import os
import pwd
import re
import selectors
import shlex
import signal
import stat
import subprocess
import sys
import time


WALK_SECONDS = 270
REMOTE_SECONDS = 360
LOCAL_SECONDS = 375
MAX_OUTPUT = 8192
MAX_SEEN = 250000
MAX_DEPTH = 128
MAX_ENTRIES = 2000000
SSH_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
               '-o', 'ConnectTimeout=6', '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
               '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2', '-o', 'LogLevel=ERROR',
               '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'ClearAllForwardings=yes']


def _validate_location(account, path):
    if (not isinstance(account, str) or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_.-]{0,63}', account)
            or path != '/scratch/cluster_scratch/' + account):
        raise ValueError('Invalid configured scratch location')


def _open_root(account, path):
    _validate_location(account, path)
    owner = pwd.getpwnam(account)
    uid = owner.pw_uid
    if owner.pw_name != account or uid <= 0 or os.getuid() != uid or os.geteuid() != uid:
        raise ValueError('Scratch account identity could not be verified')
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open('/', flags)
    try:
        for component in ('scratch', 'cluster_scratch', account):
            child = os.open(component, flags, dir_fd=fd)
            os.close(fd)
            fd = child
        info = os.fstat(fd)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != uid:
            raise ValueError('Scratch directory ownership could not be verified')
        return fd, uid
    except BaseException:
        os.close(fd)
        raise


def _scan(root_fd, uid, deadline, max_seen=MAX_SEEN, max_depth=MAX_DEPTH, max_entries=MAX_ENTRIES):
    """Count inode allocations, never file contents or symlink targets.

    Gaps count unreadable/skipped entries and unfinished directory roots, not
    an invented count of unknown descendants. The root directory is included.
    """
    root = os.fstat(root_fd)
    device = root.st_dev
    seen = {(device, root.st_ino)}
    total = root.st_blocks * 512
    owned = total if root.st_uid == uid else 0
    entries = gaps = visited = 0
    # Each frame owns its iterator, and child frames also own their directory fd.
    stack = []

    def frame(fd, info, close_fd):
        # FRCE's system Python 3.6 can stat relative to a directory fd, but
        # scandir only gained fd support in 3.7. Keep the open Linux directory
        # pinned rather than resolving its original path again.
        source = fd if sys.version_info >= (3, 7) else '/proc/self/fd/%d' % fd
        return [fd, os.scandir(source), info, close_fd]

    def close(item):
        item[1].close()
        if item[3]:
            os.close(item[0])

    def changed(before, after):
        return (before.st_mtime_ns, before.st_ctime_ns) != (after.st_mtime_ns, after.st_ctime_ns)

    try:
        stack.append(frame(root_fd, root, False))
        while stack:
            if time.monotonic() >= deadline or visited >= max_entries:
                gaps += len(stack)
                break
            current = stack[-1]
            try:
                entry = next(current[1])
            except StopIteration:
                try:
                    gaps += int(changed(current[2], os.fstat(current[0])))
                except OSError:
                    gaps += 1
                close(stack.pop())
                continue
            except OSError:
                gaps += 1
                close(stack.pop())
                continue
            visited += 1
            if len(stack) == 1:
                entries += 1
            try:
                info = os.stat(entry.name, dir_fd=current[0], follow_symlinks=False)
            except OSError:
                gaps += 1
                continue
            if info.st_dev != device or info.st_blocks < 0:
                gaps += 1
                continue
            directory = stat.S_ISDIR(info.st_mode)
            identity = (info.st_dev, info.st_ino)
            if directory or info.st_nlink > 1:
                if identity in seen:
                    continue
                if len(seen) >= max_seen:
                    gaps += len(stack) + 1
                    break
                seen.add(identity)
            amount = info.st_blocks * 512
            total += amount
            if info.st_uid == uid:
                owned += amount
            if not directory:
                continue
            if len(stack) >= max_depth:
                gaps += 1
                continue
            child = None
            try:
                child = os.open(entry.name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC,
                                dir_fd=current[0])
                opened = os.fstat(child)
                if (opened.st_dev, opened.st_ino) != identity:
                    raise OSError('Directory changed during measurement')
                stack.append(frame(child, opened, True))
                child = None
            except OSError:
                gaps += 1
            finally:
                if child is not None:
                    os.close(child)
    finally:
        while stack:
            close(stack.pop())
    return dict(bytes=str(total), owned_bytes=str(owned), entries=entries, gaps=gaps)


def _remote_main(account, path):
    fd = None
    try:
        # Refuse to traverse if this program is accidentally run on a login host.
        job = os.environ.get('SLURM_JOB_ID', '')
        node = os.environ.get('SLURMD_NODENAME', '')
        if not re.fullmatch(r'[1-9][0-9]{0,19}', job) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}', node):
            raise ValueError('Slurm job identity is unavailable')
        fd, uid = _open_root(account, path)
        result = _scan(fd, uid, time.monotonic() + WALK_SECONDS)
        result.update(account=account, path=path, owner_uid=uid, job_id=job, node=node,
                      observed_at=datetime.now(timezone.utc).isoformat())
        print(json.dumps(result, separators=(',', ':')))
        return 0
    except Exception:
        # Never forward filenames, NSS diagnostics, tracebacks or scheduler errors.
        print('{"error":"Scratch measurement failed"}')
        return 1
    finally:
        if fd is not None:
            os.close(fd)


def validate_reading(reading: dict, account: str, path: str) -> dict:
    """Validate a current or cached summary without imposing a freshness age."""
    _validate_location(account, path)
    keys = {'account', 'path', 'owner_uid', 'bytes', 'owned_bytes', 'entries', 'gaps', 'job_id', 'node', 'observed_at'}
    try:
        if not isinstance(reading, dict) or set(reading) != keys or reading['account'] != account or reading['path'] != path:
            raise ValueError()
        for key in ('owner_uid', 'entries', 'gaps'):
            value = reading[key]
            if not isinstance(value, int) or isinstance(value, bool) or not 0 <= value <= 2**53-1:
                raise ValueError()
        if not 0 < reading['owner_uid'] < 2**32-1:
            raise ValueError()
        for key in ('bytes', 'owned_bytes'):
            if not isinstance(reading[key], str) or not re.fullmatch(r'0|[1-9][0-9]{0,39}', reading[key]):
                raise ValueError()
        if int(reading['owned_bytes']) > int(reading['bytes']):
            raise ValueError()
        if not isinstance(reading['job_id'], str) or not re.fullmatch(r'[1-9][0-9]{0,19}', reading['job_id']):
            raise ValueError()
        if not isinstance(reading['node'], str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}', reading['node']):
            raise ValueError()
        when = reading['observed_at']
        if not isinstance(when, str) or len(when) > 64:
            raise ValueError()
        parsed = datetime.fromisoformat(when.replace('Z', '+00:00'))
        if parsed.utcoffset() is None:
            raise ValueError()
    except (ValueError, TypeError, KeyError, OverflowError):
        raise ValueError('Invalid scratch measurement summary') from None
    return dict(reading)


def _program(account, path):
    # Only the self-contained worker is sent to the compute job. repr embeds
    # validated configuration as Python data, never as shell source.
    functions = (_validate_location, _open_root, _scan, _remote_main)
    return ('import os,pwd,re,stat,time,json,sys\nfrom datetime import datetime,timezone\n' +
            'WALK_SECONDS={0}\nMAX_SEEN={1}\nMAX_DEPTH={2}\nMAX_ENTRIES={3}\n'.format(
                WALK_SECONDS, MAX_SEEN, MAX_DEPTH, MAX_ENTRIES) +
            '\n'.join(inspect.getsource(function) for function in functions) +
            '\nsys.exit(_remote_main({0!r},{1!r}))\n'.format(account, path)).encode('utf-8')


def _exchange(argv, program):
    process = None
    try:
        process = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   start_new_session=True, bufsize=0)
        deadline = time.monotonic() + LOCAL_SECONDS
        output = bytearray()
        emitted = offset = 0
        with selectors.DefaultSelector() as poller:
            for stream in (process.stdin, process.stdout, process.stderr):
                os.set_blocking(stream.fileno(), False)
                poller.register(stream, selectors.EVENT_WRITE if stream is process.stdin else selectors.EVENT_READ)
            while poller.get_map():
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError('Scratch measurement reached its time limit')
                for key, _ in poller.select(min(remaining, 1)):
                    stream = key.fileobj
                    if stream is process.stdin:
                        offset += os.write(stream.fileno(), program[offset:offset+8192])
                        if offset == len(program):
                            poller.unregister(stream)
                            stream.close()
                    else:
                        chunk = os.read(stream.fileno(), 8192)
                        if not chunk:
                            poller.unregister(stream)
                        emitted += len(chunk)
                        if emitted > MAX_OUTPUT:
                            raise ValueError('Scratch measurement exceeded its output limit')
                        if stream is process.stdout:
                            output.extend(chunk)
        code = process.wait(timeout=max(0.01, deadline-time.monotonic()))
        if code:
            raise OSError('Scratch measurement did not complete successfully')
        return bytes(output)
    except subprocess.TimeoutExpired:
        raise TimeoutError('Scratch measurement reached its time limit') from None
    except OSError as exc:
        if isinstance(exc, TimeoutError):
            raise
        raise OSError('Scratch measurement transport failed') from None
    finally:
        if process is not None:
            if process.poll() is None:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                try:
                    process.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    pass
            for stream in (process.stdin, process.stdout, process.stderr):
                stream.close()


def measure(account: str, path: str, host: str) -> dict:
    _validate_location(account, path)
    if not isinstance(host, str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,199}', host):
        raise ValueError('Invalid configured scratch host')
    remote = shlex.join(['timeout', '--signal=TERM', '--kill-after=5s', str(REMOTE_SECONDS)+'s',
                         'srun', '--partition=short', '--nodes=1', '--ntasks=1', '--cpus-per-task=1',
                         '--mem=512M', '--time=00:05:00', '--immediate=45', '--job-name=scratch-owners',
                         '/usr/bin/python3', '-I', '-'])
    output = _exchange(['ssh', '-T', *SSH_OPTIONS, host, remote], _program(account, path))
    try:
        reading = json.loads(output.decode('utf-8'))
    except (ValueError, UnicodeError):
        raise ValueError('Invalid scratch measurement response') from None
    return validate_reading(reading, account, path)
