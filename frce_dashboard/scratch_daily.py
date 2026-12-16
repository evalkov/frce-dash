"""Install or run the independent per-user macOS scratch measurement schedule."""

import argparse
import os
import plistlib
from pathlib import Path
import subprocess
import sys

from .collector import load_config
from .launch import CACHE_DIR, ROOT
from .scratch import START, run_due, scope

LABEL = 'local.frce-dashboard.scratch'
PLIST = Path.home() / 'Library' / 'LaunchAgents' / (LABEL + '.plist')
CONFIG = ROOT / 'config.json'


def agent():
    # Calendar wakeups coalesce across sleep. Only a due check contacts FRCE.
    return dict(Label=LABEL, WorkingDirectory=str(ROOT),
                ProgramArguments=[sys.executable, '-m', 'frce_dashboard.scratch_daily', '--if-due'],
                RunAtLoad=True, StartCalendarInterval=dict(Minute=START[1]),
                ProcessType='Background', Umask=0o077)


def installed():
    if sys.platform != 'darwin' or not PLIST.exists():
        return False
    try:
        return plistlib.loads(PLIST.read_bytes()) == agent()
    except (OSError, plistlib.InvalidFileException):
        return False


def configure(install, config=None):
    if sys.platform != 'darwin':
        raise RuntimeError('The LaunchAgent requires macOS')
    domain = f'gui/{os.getuid()}'
    target = f'{domain}/{LABEL}'
    if PLIST.exists():
        existing = plistlib.loads(PLIST.read_bytes())
        if existing.get('Label') != LABEL or existing.get('WorkingDirectory') != str(ROOT):
            raise RuntimeError('A different installation owns the existing LaunchAgent')
    loaded = subprocess.run(['/bin/launchctl', 'print', target], capture_output=True).returncode == 0
    if not install:
        if not PLIST.exists():
            return
        if loaded:
            subprocess.run(['/bin/launchctl', 'bootout', target], check=True)
        PLIST.unlink()
        return
    if config is None:
        config = load_config(CONFIG)
    if not config.get('account') or not scope(config):
        raise ValueError('Missing personal scratch location')
    if PLIST.exists() and existing != agent():
        raise RuntimeError('Remove the previous scratch schedule before installing this version')
    if loaded:
        if not PLIST.exists():
            raise RuntimeError('Another task uses the scratch schedule label')
        return
    PLIST.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not PLIST.exists():
        with os.fdopen(os.open(PLIST, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'wb') as handle:
            plistlib.dump(agent(), handle)
    subprocess.run(['/bin/launchctl', 'bootstrap', domain, str(PLIST)], check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    options = parser.add_mutually_exclusive_group(required=True)
    options.add_argument('--install', action='store_true')
    options.add_argument('--uninstall', action='store_true')
    options.add_argument('--if-due', action='store_true')
    args = parser.parse_args()
    from .settings import Profiles
    profiles = Profiles(CONFIG, CACHE_DIR / 'latest.json')
    if args.if_due:
        if profiles.setup or not profiles.schedule_enabled():
            print('No active scratch schedule for this profile')
            return
        cache, _ = profiles.paths(profiles.config)
        print(run_due(profiles.config, cache))
    else:
        if profiles.setup and args.install:
            parser.error('Complete dashboard setup first')
        profiles.set_schedule(args.install)


if __name__ == '__main__':
    main()
