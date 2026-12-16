"""Quarter-hour GPU availability samples. Persist only aggregate candidate counts."""

from contextlib import closing
from datetime import datetime, timedelta, timezone
import os
import sqlite3
from zoneinfo import ZoneInfo


EASTERN = ZoneInfo('America/New_York')
DAYS = 28
INTERVAL = 15 * 60


def candidates(data):
    """Count each node in the GPU partition once. An unknown allocation isn't zero."""
    counts = {'': 0}
    seen = set()
    for node in data.get('nodes') or []:
        if 'gpu' not in node.get('partitions', []):
            continue
        if not node.get('name') or node['name'] in seen or node.get('category') == 'unknown':
            return None
        seen.add(node['name'])
        gpu = node.get('gpu', {})
        devices = node.get('gpus') or []
        if (gpu.get('unknown') != 0 or gpu.get('allocated') is None
                or sum(item['total'] for item in devices) != gpu.get('total')
                or sum(item['candidate'] for item in devices) != gpu.get('candidate')):
            return None
        for item in devices:
            model, free = item['model'], item['candidate']
            if (not model or model == 'unknown' or item.get('unknown') != 0
                    or item.get('allocated') is None or not 0 <= free <= item['total']):
                return None
            counts[model] = counts.get(model, 0) + free
            counts[''] += free
    return counts if len(counts) > 1 else None


class Availability:
    def __init__(self, cache_path, config_id):
        self.path = cache_path.with_name(f'{cache_path.stem}-availability-{config_id}.sqlite')

    def update(self, data=None, *, now=None):
        now = (now or datetime.now(timezone.utc)).astimezone(EASTERN)
        first_day = now.date() - timedelta(days=DAYS-1)
        reading = (data or {}).get('checks', {}).get('nodes') or {}
        sample = None
        if reading.get('state') == 'ok' and reading.get('last_success_at'):
            observed = datetime.fromisoformat(reading['last_success_at'].replace('Z', '+00:00'))
            if observed.tzinfo and observed <= now.astimezone(timezone.utc):
                local = observed.astimezone(EASTERN)
                if local.date() >= first_day:
                    sample = candidates(data)
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd = os.open(self.path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            os.fchmod(fd, 0o600)
        finally:
            os.close(fd)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("""CREATE TABLE IF NOT EXISTS samples (
                slot INTEGER, observed INTEGER, day TEXT, weekday INTEGER, hour INTEGER,
                model TEXT, free INTEGER, PRIMARY KEY (slot, model)) WITHOUT ROWID""")
            db.execute('DELETE FROM samples WHERE day < ?', (first_day.isoformat(),))
            if sample:
                instant = int(observed.timestamp())
                slot = instant // INTERVAL
                # Replace the entire model set together. Another tab or build may
                # have observed the same slot more recently.
                existing = db.execute('SELECT observed FROM samples WHERE slot=? LIMIT 1', (slot,)).fetchone()
                if not existing or existing[0] < instant:
                    db.execute('DELETE FROM samples WHERE slot=?', (slot,))
                    db.executemany('INSERT INTO samples VALUES (?,?,?,?,?,?,?)',
                                   [(slot, instant, local.date().isoformat(), local.weekday(),
                                     local.hour, model, free) for model, free in sample.items()])
            models = {}
            for model, day, hour, total, n, days in db.execute("""
                    SELECT model, weekday, hour, SUM(free), COUNT(*), COUNT(DISTINCT day)
                    FROM samples GROUP BY model, weekday, hour ORDER BY model, weekday, hour"""):
                models.setdefault(model, []).append(dict(day=day, hour=hour, total=total, n=n, days=days))
            first, last = db.execute('SELECT MIN(observed), MAX(observed) FROM samples').fetchone()
        return dict(models=[dict(model=name, cells=cells) for name, cells in models.items()],
                    first_at=datetime.fromtimestamp(first, timezone.utc).isoformat() if first else None,
                    last_at=datetime.fromtimestamp(last, timezone.utc).isoformat() if last else None,
                    incomplete=data is not None and not sample)
