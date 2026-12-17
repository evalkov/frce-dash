"""Start or reuse this project's loopback service and open the default browser."""

import json
import os
from pathlib import Path
import subprocess
import socket
import sys
import time
import webbrowser

from . import bookmark
from .settings import Profiles
from .service import APP_ID, project_build


ROOT = Path(__file__).resolve().parents[1]
CACHE_DIR = (Path.home() / 'Library' / 'Caches' / 'FRCE Dashboard' if sys.platform == 'darwin'
             else Path.home() / '.cache' / 'frce-dashboard')


def service_identity(port: int, *, timeout: float = 0.5) -> dict | None:
    # A small direct request has an absolute deadline and cannot follow redirects.
    deadline = time.monotonic() + timeout
    try:
        with socket.create_connection(('127.0.0.1', port), timeout=0.5) as connection:
            connection.sendall(f'GET /api/identity HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n'.encode())
            response = b''
            while len(response) <= 4096 and time.monotonic() < deadline:
                connection.settimeout(max(0.001, deadline-time.monotonic()))
                chunk = connection.recv(4097-len(response))
                if not chunk:
                    break
                response += chunk
                if b'\r\n\r\n' not in response:
                    continue
                header, body = response.split(b'\r\n\r\n', 1)
                lines = header.split(b'\r\n')
                if lines[0].split()[1:2] != [b'200']:
                    break
                fields = dict(line.lower().split(b':', 1) for line in lines[1:])
                size = int(fields.get(b'content-length', b'-1'))
                if not 0 <= size <= 4096-len(header)-4 or b'transfer-encoding' in fields:
                    break
                if len(body) >= size:
                    value = json.loads(body[:size])
                    return value if isinstance(value, dict) else {'other_service': True}
    except ConnectionRefusedError:
        return None
    except (OSError, ValueError):
        pass
    return {'other_service': True}


def find_service(config_id: str, build_id: str, first_port: int, *,
                 wait_for_bookmark: bool = False) -> tuple[str | None, int | None]:
    available = None
    for port in range(first_port, min(first_port + 20, 65536)):
        # macOS can accept the connection before Python has loaded the saved
        # dashboard. Keep the short discovery deadline for every other port.
        identity = (service_identity(port, timeout=6) if wait_for_bookmark and port == first_port
                    else service_identity(port))
        if identity is None:
            if available is None:
                available = port
        elif (identity.get('app_id') == APP_ID and identity.get('config_id') == config_id
              and identity.get('build_id') == build_id):
            return f'http://127.0.0.1:{port}', available
    return None, available


def ensure_service(config_path: Path, first_port: int = 8765, open_browser: bool = True,
                   idle_seconds: float = 900, cache_path: Path | None = None) -> str:
    if not 1024 <= first_port <= 65535:
        raise ValueError('Launcher port must be between 1024 and 65535')
    config_path = config_path.resolve()
    profiles = Profiles(config_path, cache_path or CACHE_DIR/'latest.json')
    config_id, build_id = profiles.launch_id, project_build()
    agent = bookmark.for_installation(profiles, first_port)
    url, port = find_service(config_id, build_id, first_port,
                             wait_for_bookmark=bool(agent and agent.status()['enabled']))
    if not url:
        if port is None:
            raise RuntimeError('The dashboard port range is occupied; choose a different --port')
        CACHE_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
        log_path = CACHE_DIR / f'service-{port}.log'
        descriptor = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        with os.fdopen(descriptor, 'a') as log:
            os.fchmod(log.fileno(), 0o600)
            argv = [sys.executable, '-m', 'frce_dashboard', 'serve', '--config', str(config_path),
                    '--port', str(port), '--idle-seconds', str(idle_seconds)]
            if cache_path is not None:
                argv.extend(['--cache', str(cache_path.resolve())])
            process = subprocess.Popen(argv, cwd=ROOT, stdin=subprocess.DEVNULL, stdout=log,
                                       stderr=subprocess.STDOUT, start_new_session=True, close_fds=True)
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            identity = service_identity(port)
            if identity and identity.get('app_id') == APP_ID and identity.get('config_id') == config_id and identity.get('build_id') == build_id:
                url = f'http://127.0.0.1:{port}'
                break
            if process.poll() is not None:
                raise RuntimeError(f'Dashboard service could not start. See {log_path}')
            time.sleep(0.1)
        if not url:
            process.terminate()
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=2)
            raise RuntimeError(f'Dashboard startup timed out. See {log_path}')
    if open_browser:
        webbrowser.open(url)
    return url
