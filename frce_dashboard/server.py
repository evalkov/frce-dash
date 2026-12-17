"""Loopback-only HTTP API and static assets. No arbitrary command endpoint."""

from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from contextlib import nullcontext
import json
import mimetypes
from pathlib import Path
import secrets
import sqlite3
import subprocess
import threading
from urllib.parse import urlsplit, parse_qs

from .inventory import read_inventory
from .project_activity import project_activity
from .recent_scan import recent_hints
from .service import Dashboard


WEB_ROOT = Path(__file__).resolve().parents[1] / 'web'
ASSETS = {'index.html', 'dashboard.css', 'dashboard.js', 'settings.js', 'settings.css', 'scope.js',
          'navigation.js', 'navigation.css', 'storage_views.js', 'utilities.js',
          'ui.js', 'compute.js', 'jobs.js', 'history.js', 'history.css',
          'accounts.js', 'cluster.js', 'cluster.css',
          'planner.js', 'planner.css', 'availability.js', 'fit.js', 'fit.css',
          'queue.js', 'queue.css', 'queued.css', 'insights.js', 'efficiency.js', 'efficiency.css',
          'balance.js', 'request_view.js', 'request_view.css',
          'lab_efficiency.js', 'lab_efficiency.css', 'efficiency_model.js', 'efficiency_review.js',
          'efficiency_trend.js', 'efficiency_trend.css',
          'runway.js', 'runway.css', 'failures.js', 'failures.css',
          'alerts.js', 'alert_rules.js', 'alerts.css', 'monthly.js', 'reports.js', 'reports.css',
          'storage.js', 'beegfs.js', 'beegfs.css', 'trends.js', 'trends.css', 'lab.js', 'lab.css', 'folders.js', 'sunburst.js', 'favicon.svg',
          'inventory.js', 'inventory_chart.js', 'inventory_gaps.js', 'pool_scan.js', 'inventory.css'}


def create_server(dashboard: Dashboard, port: int = 8765, *, listener=None, bookmark=None) -> ThreadingHTTPServer:
    token = secrets.token_urlsafe(32)
    profiles = getattr(dashboard, 'profiles', None)
    discover_lock = threading.Lock()
    changes = dashboard.changes if profiles else nullcontext()

    class Handler(BaseHTTPRequestHandler):
        def setup(self):
            super().setup()
            self.connection.settimeout(5)

        def log_message(self, format, *args):
            pass

        def allowed_host(self):
            port = self.server.server_port
            return self.headers.get('Host') in (f'127.0.0.1:{port}', f'localhost:{port}')

        def send_body(self, status, body, content_type='application/json; charset=utf-8'):
            self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Referrer-Policy', 'no-referrer')
            self.send_header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
            self.end_headers()
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

        def send_json(self, status, data):
            self.send_body(status, json.dumps(data, ensure_ascii=False).encode())

        def do_GET(self):
            if not self.allowed_host():
                return self.send_json(403, {'error': 'Local dashboard access only'})
            path = urlsplit(self.path).path
            if path == '/api/identity':
                # Discovery must not keep older builds running.
                return self.send_json(200, dashboard.identity)
            dashboard.touch()
            if path == '/api/session':
                return self.send_json(200, dict(token=token, app_id='frce-dashboard-v1', config_id=dashboard.config_id,
                                                setup=bool(profiles and profiles.setup)))
            if path == '/api/settings' and profiles:
                with changes:
                    info = dashboard.settings_info()
                    if bookmark and not profiles.setup:
                        info['bookmark'] = bookmark.status()
                    return self.send_json(200, info)
            if profiles and profiles.setup and path.startswith('/api/'):
                return self.send_json(409, dict(error='Complete FRCE setup first'))
            if path == '/api/status':
                return self.send_json(200, dashboard.snapshot())
            if path == '/api/inventory':
                try:
                    query = parse_qs(urlsplit(self.path).query, max_num_fields=8, keep_blank_values=True)
                    with changes:
                        active = dashboard.current if profiles else dashboard
                    result = read_inventory(active.config, active.cache_path, query)
                    with changes:
                        if profiles and active is not dashboard.current:
                            return self.send_json(409, dict(error='Profile changed. Reload this page.'))
                        return self.send_json(200, result)
                except ValueError:
                    return self.send_json(400, dict(error='Invalid or outdated folder selection.'))
                except (sqlite3.Error, OSError):
                    return self.send_json(503, dict(error='Could not open the local scan.'))
            if path == '/api/project-activity':
                if not getattr(dashboard, 'folders', None):
                    return self.send_json(200, None)
                try:
                    query = parse_qs(urlsplit(self.path).query, max_num_fields=3, keep_blank_values=True)
                    if set(query) - {'level','order','offset'} or any(len(v) != 1 for v in query.values()):
                        raise ValueError('Invalid folder summary query')
                    history = dashboard.folders.history
                    if not query:
                        return self.send_json(200, project_activity(history))
                    level = int(query.get('level', ['3'])[0])
                    offset = int(query.get('offset', ['0'])[0])
                    order = query.get('order', ['growth'])[0]
                    return self.send_json(200, project_activity(history, level=level, order=order, offset=offset))
                except ValueError:
                    return self.send_json(400, dict(error='Invalid folder summary query'))
                except sqlite3.Error:
                    # A scan may be publishing. Keep the last visible ranking and retry.
                    return self.send_json(200, dict(unavailable=True))
            if path == '/api/folders':
                if not getattr(dashboard, 'folders', None):
                    return self.send_json(200, dict(tree=None, scan=dict(state='disabled', running=False)))
                try:
                    query = parse_qs(urlsplit(self.path).query, max_num_fields=3)
                    if set(query) - {'path', 'offset', 'order'} or any(len(v) != 1 for v in query.values()):
                        raise ValueError('Invalid folder query')
                    return self.send_json(200, dashboard.folders.view(query.get('path', [None])[0], int(query.get('offset', ['0'])[0]), query.get('order', ['usage'])[0]))
                except ValueError as exc:
                    return self.send_json(400, dict(error=str(exc)))
            asset = 'index.html' if path == '/' else path.removeprefix('/')
            if asset not in ASSETS or not (WEB_ROOT / asset).is_file():
                return self.send_json(404, {'error': 'Not found'})
            content_type = mimetypes.guess_type(asset)[0] or 'application/octet-stream'
            body = (WEB_ROOT / asset).read_bytes()
            if asset=='index.html' and profiles and profiles.setup:
                body = body.replace(b'<html lang="en">', b'<html lang="en" data-setup>', 1)
            self.send_body(200, body, content_type + '; charset=utf-8')

        def do_POST(self):
            nonlocal token
            origin = self.headers.get('Origin')
            valid_origins = {f'http://127.0.0.1:{self.server.server_port}', f'http://localhost:{self.server.server_port}'}
            supplied = self.headers.get('X-Dashboard-Token', '')
            if not self.allowed_host() or origin not in valid_origins or not secrets.compare_digest(supplied, token):
                return self.send_json(403, {'error': 'Refresh requires the local dashboard session'})
            settings = profiles and self.path in ('/api/settings','/api/settings/detect','/api/settings/schedule',
                                                  '/api/settings/bookmark')
            if not settings and self.path not in ('/api/refresh', '/api/sampling', '/api/inventory/pool1', '/api/folders/scan',
                                                 '/api/folders/cancel', '/api/folders/levels', '/api/folders/recent',
                                                 '/api/folders/background'):
                return self.send_json(404, {'error': 'Not found'})
            try:
                size = int(self.headers.get('Content-Length', '0'))
                if size < 0 or size > (32768 if settings else 4096) or self.headers.get('Transfer-Encoding'):
                    return self.send_json(413, {'error': 'Request too large'})
                data = json.loads(self.rfile.read(size) or b'{}')
                if self.path == '/api/inventory/pool1':
                    return self.pool1_action(data, supplied)
                if settings and self.path == '/api/settings/detect':
                    if data != {}:
                        raise ValueError('Discovery uses configured SSH aliases only')
                    if not discover_lock.acquire(blocking=False):
                        return self.send_json(409, dict(error='Already checking your FRCE login'))
                    try:
                        dashboard.touch()
                        return self.send_json(200, profiles.detect())
                    finally:
                        discover_lock.release()
                with changes:
                    if not secrets.compare_digest(supplied, token):
                        return self.send_json(403, dict(error='Profile changed. Reload this page.'))
                    if settings and self.path == '/api/settings':
                        result = dashboard.save(data)
                        if result['changed']:
                            token = secrets.token_urlsafe(32)
                        return self.send_json(200, result)
                    if profiles and profiles.setup:
                        return self.send_json(409, dict(error='Complete FRCE setup first'))
                    if settings and self.path == '/api/settings/bookmark':
                        if (not bookmark or not isinstance(data, dict) or set(data) != {'enabled', 'revision'}
                                or type(data['enabled']) is not bool or data['revision'] != profiles.revision):
                            raise ValueError('Bookmark access is unavailable. Reopen Settings and try again.')
                        dashboard.touch()
                        with profiles._write_access():
                            result = bookmark.configure(data['enabled'])
                        return self.send_json(200, result)
                    if settings:
                        return self.send_json(200, dashboard.schedule(data))
                    scan = getattr(dashboard, 'pool1_scan', None)
                    if scan and self.path.startswith('/api/folders/') and self.path != '/api/folders/cancel':
                        with scan.admission() as acquired:
                            if not acquired or scan.status()['state'] in ('queued', 'running', 'ready'):
                                return self.send_json(409, dict(error='A Pool 1 Slurm scan is already in progress.'))
                            return self.action(data)
                    return self.action(data)
            except (ValueError, TypeError, OverflowError, RecursionError) as exc:
                self.send_json(400, {'error': str(exc)})
            except subprocess.TimeoutExpired:
                self.send_json(503, dict(error='macOS did not respond. Check Login Items and try again.'))
            except (OSError, sqlite3.Error) as exc:
                self.send_json(503, dict(error='Could not apply the local settings. Check disk space and permissions.'))

        def pool1_action(self, data, supplied):
            if (not isinstance(data, dict) or set(data) != {'action', 'revision'}
                    or data['action'] not in ('start', 'check')):
                raise ValueError('Specify a Pool 1 scan action and profile revision.')
            with changes:
                if (not profiles or profiles.setup or not secrets.compare_digest(supplied, token)
                        or data['revision'] != profiles.revision):
                    return self.send_json(409, dict(error='Profile changed. Reload this page.'))
                active = dashboard.current
                if not active.pool1_scan:
                    raise ValueError('Choose a BeeGFS folder in Profile & lab first.')
                if data['action'] == 'start' and active.folders and active.folders.running:
                    return self.send_json(409, dict(error='Wait for the current folder scan to finish.'))
                dashboard.touch()
            # SSH and local indexing can take time. Keep the other panels and
            # profile changes responsive, and bind the result to the original profile.
            try:
                result = active.pool1_scan.update(data['action'])
            except (OSError, EOFError, sqlite3.Error, subprocess.SubprocessError):
                return self.send_json(503, dict(error='Could not reach FRCE or load the report. The saved map is unchanged.'))
            with changes:
                if active is not dashboard.current:
                    return self.send_json(409, dict(error='Profile changed. Reload this page.'))
                return self.send_json(200, result)

        def action(self, data):
            try:
                if self.path == '/api/sampling':
                    if not isinstance(data, dict) or set(data) != {'enabled'} or type(data['enabled']) is not bool:
                        raise ValueError('Specify whether to enable background sampling')
                    dashboard.touch()
                    dashboard.set_sampling(data['enabled'])
                    return self.send_json(200, data)
                if self.path.startswith('/api/folders/'):
                    if not getattr(dashboard, 'folders', None):
                        return self.send_json(503, {'error':'Folder inventory is unavailable'})
                    dashboard.touch()
                    if self.path.endswith('/background'):
                        if (not isinstance(data, dict) or len(data)!=1 or
                                not (type(data.get('enabled')) is bool or data.get('continue') is True)):
                            raise ValueError('Specify enabled or request continuation')
                        # Only trust previously sampled paths from this service.
                        quotas=dashboard.snapshot()['sections']['quotas'].get('data') or {}
                        recent=quotas.get('project_hints') or {}
                        hints=[row['path'] for row in recent.get('rows',[])[:5]]
                        started=dashboard.folders.background(data.get('enabled'),hints=hints)
                        return self.send_json(202,{'started':started})
                    if (not isinstance(data, dict) or set(data) - {'force','full'} or
                            not all(isinstance(data.get(key,False),bool) for key in ('force','full'))):
                        raise ValueError('Invalid folder action')
                    if self.path.endswith('/recent'):
                        if data != {'force':True}:
                            raise ValueError('A recent scan requires a manual request')
                        hints = recent_hints(dashboard.snapshot()['sections'], dashboard.folders.history.root)
                        return self.send_json(202, {'started':dashboard.folders.start_levels(recent_hints=hints)})
                    if self.path.endswith('/levels'):
                        if data != {'force':True}:
                            raise ValueError('A three-level scan requires a manual request')
                        return self.send_json(202, {'started':dashboard.folders.start_levels()})
                    if self.path.endswith('/cancel'):
                        dashboard.folders.cancel()
                        return self.send_json(202, {'cancel_requested':True})
                    return self.send_json(202, {'started':dashboard.folders.start(data.get('force', False),data.get('full',False))})
                if not isinstance(data, dict) or set(data) - {'force', 'groups'}:
                    raise ValueError('Invalid refresh request')
                dashboard.touch()
                started = dashboard.refresh(data.get('force', False), data.get('groups'))
                self.send_json(202, {'started': started})
            except (ValueError, TypeError) as exc:
                self.send_json(400, {'error': str(exc)})

    address = ('127.0.0.1', port)
    if listener is None:
        return ThreadingHTTPServer(address, Handler)
    # launchd keeps its own descriptor and queues connections between workers.
    server = ThreadingHTTPServer(address, Handler, bind_and_activate=False)
    server.socket.close()
    server.socket = listener
    server.server_name, server.server_port = address
    return server


def run_server(server: ThreadingHTTPServer, dashboard: Dashboard, idle_seconds: float = 900) -> None:
    stopped = threading.Event()

    def retire_when_idle():
        while not stopped.wait(min(5, max(0.05, idle_seconds/4))):
            if dashboard.sampling_tick():
                continue
            if dashboard.clock() - dashboard.last_seen >= idle_seconds and not (
                    getattr(dashboard, 'folders', None) and dashboard.folders.running):
                server.shutdown()
                return

    watcher = threading.Thread(target=retire_when_idle, name='frce-idle', daemon=True)
    watcher.start()
    try:
        server.serve_forever(poll_interval=0.1)
    except KeyboardInterrupt:
        pass
    finally:
        stopped.set()
        server.server_close()
        watcher.join(timeout=1)
