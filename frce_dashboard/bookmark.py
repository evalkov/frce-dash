"""On-demand macOS listener for the dashboard bookmark. No timers or polling."""

import os
from pathlib import Path
import plistlib
import socket
import subprocess
import sys
import tempfile
from xml.parsers.expat import ExpatError

ROOT = Path(__file__).resolve().parents[1]
LABEL = 'local.frce-dashboard.bookmark'
PLIST = Path.home() / 'Library' / 'LaunchAgents' / (LABEL + '.plist')
SOCKET = 'Dashboard'
PORT = 8765


def for_installation(profiles, port, *, activated=False):
    from .launch import CACHE_DIR
    if (sys.platform == 'darwin' and port == PORT and profiles.path == ROOT/'config.json'
            and profiles.cache == (CACHE_DIR/'latest.json').resolve()):
        return Agent(activated)
    return None


def _spec():
    # Prefer a stable link when Homebrew or python.org updates Python in place.
    python = Path(sys.executable)
    for candidate in (Path('/opt/homebrew/bin/python3'), Path('/usr/local/bin/python3')):
        if candidate.is_file() and candidate.samefile(python):
            python = candidate
            break
    return dict(Label=LABEL, WorkingDirectory=str(ROOT), Umask=0o077,
                ProgramArguments=[str(python), '-E', '-s', '-m', 'frce_dashboard', 'serve', '--launchd'],
                Sockets={SOCKET:dict(SockNodeName='127.0.0.1', SockServiceName=PORT,
                                     SockFamily='IPv4', SockType='stream')})


def _launchctl(*args):
    result = subprocess.run(['/bin/launchctl', *args], stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
    return result.returncode == 0


def _installed():
    if not PLIST.is_symlink() and not PLIST.exists():
        return False
    try:
        if (not PLIST.is_symlink() and PLIST.is_file() and PLIST.stat().st_uid == os.getuid()
                and plistlib.loads(PLIST.read_bytes()) == _spec()):
            return True
    except (OSError, ValueError, plistlib.InvalidFileException, ExpatError):
        pass
    raise ValueError('Another installation or a different login item owns this bookmark.')


class Agent:
    """Keep the current page usable until the normal idle shutdown releases the port."""
    def __init__(self, activated):
        self.activated = activated
        self.domain = f'gui/{os.getuid()}'
        self.target = f'{self.domain}/{LABEL}'

    def status(self):
        try:
            return dict(supported=True, enabled=_installed())
        except ValueError as error:
            return dict(supported=False, enabled=False, reason=str(error))

    def configure(self, enabled):
        if enabled == _installed():
            return self.status()
        if not self.activated and _launchctl('print', self.target):
            raise ValueError('A different login item is already using the dashboard bookmark.')
        if enabled:
            PLIST.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
            # Publish a complete, private plist without replacing an existing item.
            with tempfile.NamedTemporaryFile(dir=PLIST.parent) as staged:
                plistlib.dump(_spec(), staged)
                staged.flush()
                os.link(staged.name, PLIST)
        else:
            PLIST.unlink()
        return self.status()

    def retire(self):
        # On subsequent logins macOS reads the plist itself. During this login
        # only one process may bind the port, so make the switch after close.
        state = self.status()
        if not state['supported'] or self.activated == state['enabled']:
            return
        if self.activated:
            ok = _launchctl('bootout', self.target)
        else:
            ok = _launchctl('bootstrap', self.domain, str(PLIST))
        if not ok:
            raise RuntimeError('macOS could not switch the dashboard bookmark. Check Login Items.')


def _descriptors():
    """Copy the launch_activate_socket(3) array. The caller owns the descriptors."""
    if sys.platform != 'darwin':
        raise RuntimeError('On-demand startup requires macOS')
    import ctypes
    libc = ctypes.CDLL(None)
    activate = libc.launch_activate_socket
    fds = ctypes.POINTER(ctypes.c_int)()
    count = ctypes.c_size_t()
    activate.argtypes = [ctypes.c_char_p, ctypes.POINTER(type(fds)), ctypes.POINTER(ctypes.c_size_t)]
    activate.restype = ctypes.c_int
    error = activate(SOCKET.encode(), ctypes.byref(fds), ctypes.byref(count))
    if error:
        raise OSError(error, os.strerror(error))
    try:
        return fds[:count.value]
    finally:
        libc.free.argtypes = [ctypes.c_void_p]
        libc.free.restype = None
        libc.free(fds)


def listener(port):
    fds = _descriptors()
    if len(fds) != 1:
        for fd in fds:
            os.close(fd)
        raise RuntimeError('Expected one dashboard listener')
    sock = socket.socket(fileno=fds[0])
    try:
        if (sock.family != socket.AF_INET or sock.type != socket.SOCK_STREAM
                or sock.getsockname() != ('127.0.0.1', port)):
            raise RuntimeError('Expected a listening TCP socket on the dashboard loopback address')
        # macOS does not implement getsockopt(SO_ACCEPTCONN). listen() is
        # safe on an existing listener and rejects connected sockets.
        sock.listen(128)
        sock.set_inheritable(False)
        return sock
    except Exception:
        sock.close()
        raise
