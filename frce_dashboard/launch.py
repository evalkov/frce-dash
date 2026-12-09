"""Start or reuse this project's loopback service and open the default browser."""

import errno
import http.client
import json
import os
from pathlib import Path
import subprocess
import sys
import time
import urllib.error
import urllib.request
import webbrowser

from .collector import load_config
from .service import APP_ID, configuration_id, project_build


ROOT = Path(__file__).resolve().parents[1]
CACHE_DIR = (Path.home() / 'Library' / 'Caches' / 'FRCE Dashboard' if sys.platform == 'darwin'
             else Path.home() / '.cache' / 'frce-dashboard')


def service_identity(port: int) -> dict | None:
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(f'http://127.0.0.1:{port}/api/status', timeout=0.5) as response:
            value = json.load(response)
            return value if isinstance(value, dict) else {'other_service': True}
    except urllib.error.URLError as exc:
        if isinstance(exc.reason, OSError) and exc.reason.errno == errno.ECONNREFUSED:
            return None
        return {'other_service': True}
    except (OSError, ValueError, http.client.HTTPException):
        return {'other_service': True}


def find_service(config_id: str, build_id: str, first_port: int) -> tuple[str | None, int | None]:
    available = None
    for port in range(first_port, min(first_port + 10, 65536)):
        identity = service_identity(port)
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
    config_id, build_id = configuration_id(load_config(config_path)), project_build()
    url, port = find_service(config_id, build_id, first_port)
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
