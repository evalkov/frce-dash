"""Command-line collection, foreground service and desktop launcher."""

import argparse
from pathlib import Path
import sqlite3
import subprocess
import webbrowser

from . import bookmark
from .collector import atomic_json
from .launch import CACHE_DIR, ensure_service
from .server import create_server, run_server
from .settings import LocalDashboard, Profiles


def main():
    parser = argparse.ArgumentParser(description='FRCE compute and storage dashboard')
    parser.add_argument('command', choices=['serve', 'collect', 'launch', 'scan-pool1', 'import-scan'])
    parser.add_argument('--job-id', help='Slurm job ID for an existing BeeGFS scan report')
    parser.add_argument('--replace-ready', metavar='JOB_ID', help='Replace this unimported Pool 1 report with a new scan')
    parser.add_argument('--pool', choices=['all', '1'], default='all', help='Snapshot to import (default: all)')
    parser.add_argument('--config', type=Path, default=Path(__file__).resolve().parents[1] / 'config.json')
    parser.add_argument('--output', type=Path, default=Path('/tmp/frce-status.json'))
    parser.add_argument('--host', choices=['127.0.0.1'], default='127.0.0.1')
    parser.add_argument('--port', type=int, default=8765)
    parser.add_argument('--open', action='store_true')
    parser.add_argument('--no-open', action='store_true', help='Start/reuse the service without opening a browser')
    parser.add_argument('--launchd', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--idle-seconds', type=float, default=900)
    parser.add_argument('--cache', type=Path, default=CACHE_DIR / 'latest.json')
    args = parser.parse_args()
    if args.launchd and (args.command != 'serve' or args.open):
        parser.error('The macOS listener is only available for a background server')
    if args.replace_ready is not None and args.command != 'scan-pool1':
        parser.error('--replace-ready applies only to scan-pool1')
    if args.idle_seconds <= 0:
        parser.error('--idle-seconds must be positive')
    if args.command == 'launch':
        print(ensure_service(args.config, args.port, open_browser=not args.no_open,
                             idle_seconds=args.idle_seconds, cache_path=args.cache))
        return
    profiles = Profiles(args.config, args.cache)
    if args.command == 'scan-pool1':
        from .pool_inventory import Pool1Scan
        if profiles.setup:
            parser.error('Open the dashboard to set up your FRCE login first.')
        cache, _ = profiles.paths(profiles.config)
        try:
            receipt = Pool1Scan(profiles.config, cache).update('start', replace_ready=args.replace_ready)
            job = receipt['job']
        except (OSError, ValueError, subprocess.SubprocessError) as exc:
            parser.error(f'Could not submit the Pool 1 scan. {exc}')
        if receipt['state'] == 'ready':
            print(f'Job {job} has a report waiting for import. No new scan was submitted.')
        print(f'Pool 1 job {job}. Reopen the dashboard to load the result, or run this when it finishes\n'
              f'python3 -m frce_dashboard import-scan --pool 1 --job-id {job}')
        return
    if args.command == 'import-scan':
        from .scan_import import import_job
        try:
            info = import_job(profiles, args.job_id, args.pool)
        except (OSError, ValueError, sqlite3.Error, subprocess.SubprocessError, EOFError, OverflowError) as exc:
            parser.error(f'Could not import the BeeGFS snapshot. {exc}')
        print(f"Imported job {info['job']} · {info['folders']:,} folders · {info['files']:,} files")
        return
    dashboard = LocalDashboard(profiles)
    try:
        if args.command == 'collect':
            if profiles.setup:
                parser.error('Open the dashboard to set up your FRCE login first.')
            dashboard.refresh(True)
            dashboard.wait()
            atomic_json(args.output, dashboard.snapshot())
            print(args.output)
            return
        agent = bookmark.for_installation(profiles, args.port, activated=args.launchd)
        if args.launchd and not agent:
            parser.error('The macOS listener requires the standard dashboard installation')
        listener = bookmark.listener(args.port) if args.launchd else None
        server = create_server(dashboard, args.port, listener=listener, bookmark=agent)
        url = f'http://127.0.0.1:{server.server_port}'
        print(f'FRCE dashboard: {url}', flush=True)
        if args.open:
            webbrowser.open(url)
        run_server(server, dashboard, args.idle_seconds)
    finally:
        dashboard.close()
    if agent:
        agent.retire()


if __name__ == '__main__':
    main()
