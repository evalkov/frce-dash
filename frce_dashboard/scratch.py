"""Private scratch summary shared by the local daily task and dashboard readers."""

from datetime import datetime, timedelta, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path
from zoneinfo import ZoneInfo

from .collector import atomic_json
from .scratch_probe import measure, validate_reading

EASTERN = ZoneInfo('America/New_York')
START = (7, 15)
RETRY_DELAY = timedelta(minutes=45)
INTERRUPTED = timedelta(minutes=15)


def scope(config):
    """One user directory only. A changed host, account or path gets its own cache."""
    account = config['account']
    path = next((r['path'] for r in config['locations'] if r['id'] == 'scratch'), None)
    if path == f'/scratch/cluster_scratch/{account}':
        return account, path, config['hosts']['compute']
    return None


def summary_path(cache_path: Path, target: tuple) -> Path:
    identity = hashlib.sha256(json.dumps(target).encode()).hexdigest()[:20]
    return cache_path.with_name(f'{cache_path.stem}-scratch-{identity}.json')


def _timestamp(value):
    timestamp = datetime.fromisoformat(value)
    if timestamp.tzinfo is None:
        raise ValueError('Missing observation time zone')
    return timestamp


def scratch_status(config, cache_path, now=None):
    """Only read the atomically published summary. Browser requests never start a job."""
    target = scope(config)
    if not target:
        return None
    now = now or datetime.now(timezone.utc)
    try:
        data = json.loads(summary_path(cache_path, target).read_text())
        attempt = _timestamp(data['last_attempt_at'])
        if attempt > now + timedelta(minutes=5):
            raise ValueError('Invalid attempt time')
        reading = data['reading']
        if reading is not None:
            reading = validate_reading(reading, *target[:2])
            if _timestamp(reading['observed_at']) > now + timedelta(minutes=5):
                raise ValueError('Invalid observation time')
        running = data.get('running') is True
        error = data.get('error')
        if running and now - attempt > INTERRUPTED:
            running, error = False, 'Last scratch measurement was interrupted.'
        return dict(reading=reading, last_attempt_at=attempt.isoformat(), running=running, error=error)
    except FileNotFoundError:
        return None
    except (OSError, KeyError, TypeError, AttributeError, ValueError, OverflowError):
        return dict(reading=None, last_attempt_at=None, running=False,
                    error='Saved scratch measurement could not be verified.')


def run_due(config, cache_path: Path, now=None) -> str:
    """Submit at most one successful scan per Eastern date, even across processes."""
    target = scope(config)
    if not target:
        raise ValueError('Expected a configured scratch path for the current FRCE account')
    now = now or datetime.now(timezone.utc)
    today = now.astimezone(EASTERN)
    if (today.hour, today.minute) < START:
        return 'not due'
    path = summary_path(cache_path, target)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with os.fdopen(os.open(path.with_suffix('.lock'), os.O_RDWR | os.O_CREAT, 0o600), 'r+') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 'running'
        previous = scratch_status(config, cache_path, now) or {}
        reading = previous.get('reading')
        if reading and _timestamp(reading['observed_at']).astimezone(EASTERN).date() >= today.date():
            return 'already measured'
        last_attempt = previous.get('last_attempt_at')
        if last_attempt and now - _timestamp(last_attempt) < RETRY_DELAY:
            return 'waiting to retry'
        state = dict(last_attempt_at=now.isoformat(), running=True, error=None, reading=reading)
        atomic_json(path, state)
        try:
            result = validate_reading(measure(*target), *target[:2])
        except Exception:
            atomic_json(path, dict(state, running=False,
                                   error='Scratch check failed. The daily task will retry when due.'))
            raise
        atomic_json(path, dict(state, running=False, reading=result))
        return 'measured'
