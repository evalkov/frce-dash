"""Command-line entry point; the launcher is added after collector integration."""

import argparse
from pathlib import Path
import webbrowser

from .collector import atomic_json, load_config
from .server import create_server
from .service import Dashboard
from .sources import Sources


def main():
    parser = argparse.ArgumentParser(description='FRCE compute and storage dashboard')
    parser.add_argument('command', choices=['serve', 'collect'])
    parser.add_argument('--config', type=Path, default=Path(__file__).resolve().parents[1] / 'config.json')
    parser.add_argument('--output', type=Path, default=Path('/tmp/frce-status.json'))
    parser.add_argument('--host', choices=['127.0.0.1'], default='127.0.0.1')
    parser.add_argument('--port', type=int, default=8765)
    parser.add_argument('--open', action='store_true')
    args = parser.parse_args()
    cache = Path.home() / 'Library' / 'Caches' / 'FRCE Dashboard' / 'latest.json'
    config = load_config(args.config)
    dashboard = Dashboard(config, cache, collect=Sources(config))
    try:
        if args.command == 'collect':
            dashboard.refresh(True)
            dashboard.wait()
            atomic_json(args.output, dashboard.snapshot())
            print(args.output)
            return
        server = create_server(dashboard, args.port)
        url = f'http://127.0.0.1:{server.server_port}'
        print(f'FRCE dashboard: {url}', flush=True)
        if args.open:
            webbrowser.open(url)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            server.server_close()
    finally:
        dashboard.close()


if __name__ == '__main__':
    main()
