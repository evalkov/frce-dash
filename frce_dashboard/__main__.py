"""Command-line collection, foreground service and desktop launcher."""

import argparse
from pathlib import Path
import webbrowser

from .collector import atomic_json, load_config, with_former_members
from .launch import CACHE_DIR, ensure_service
from .server import create_server, run_server
from .service import Dashboard
from .sources import Sources
from .folders import FolderMonitor


def main():
    parser = argparse.ArgumentParser(description='FRCE compute and storage dashboard')
    parser.add_argument('command', choices=['serve', 'collect', 'launch'])
    parser.add_argument('--config', type=Path, default=Path(__file__).resolve().parents[1] / 'config.json')
    parser.add_argument('--output', type=Path, default=Path('/tmp/frce-status.json'))
    parser.add_argument('--host', choices=['127.0.0.1'], default='127.0.0.1')
    parser.add_argument('--port', type=int, default=8765)
    parser.add_argument('--open', action='store_true')
    parser.add_argument('--no-open', action='store_true', help='Start/reuse the service without opening a browser')
    parser.add_argument('--idle-seconds', type=float, default=900)
    parser.add_argument('--cache', type=Path, default=CACHE_DIR / 'latest.json')
    args = parser.parse_args()
    if args.idle_seconds <= 0:
        parser.error('--idle-seconds must be positive')
    if args.command == 'launch':
        print(ensure_service(args.config, args.port, open_browser=not args.no_open,
                             idle_seconds=args.idle_seconds, cache_path=args.cache))
        return
    config = load_config(args.config)
    roster_config = with_former_members(config, args.config)
    sources = Sources(roster_config)
    dashboard = Dashboard(roster_config, args.cache, collect=sources)
    sources.seed(dashboard.snapshot()['sections'])
    folders = None
    try:
        if args.command == 'collect':
            dashboard.refresh(True)
            dashboard.wait()
            atomic_json(args.output, dashboard.snapshot())
            print(args.output)
            return
        server = create_server(dashboard, args.port)
        folders = FolderMonitor(config, args.cache.parent)
        dashboard.folders = folders
        url = f'http://127.0.0.1:{server.server_port}'
        print(f'FRCE dashboard: {url}', flush=True)
        if args.open:
            webbrowser.open(url)
        run_server(server, dashboard, args.idle_seconds)
    finally:
        if folders:
            folders.close()
        dashboard.close()


if __name__ == '__main__':
    main()
