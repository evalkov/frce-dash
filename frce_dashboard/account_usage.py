"""Fast Pool 1 usage from distinct account quotas and dated local samples."""

from contextlib import closing
from datetime import datetime, timezone
import json
import os
import sqlite3


DAY = 86400


def _comparison(path, observed, rows, save):
    """Prefer the nearest observation at least a week old, then a shorter span."""
    if not rows:
        return None, {}
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    descriptor = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        os.fchmod(descriptor, 0o600)
    finally:
        os.close(descriptor)
    with closing(sqlite3.connect(path, timeout=0.5)) as db, db:
        db.execute('CREATE TABLE IF NOT EXISTS samples (observed REAL PRIMARY KEY, accounts TEXT)')
        if save:
            db.execute('INSERT OR IGNORE INTO samples VALUES (?,?)', (observed, json.dumps(rows)))
            db.execute('DELETE FROM samples WHERE observed < ?', (observed - 30*DAY,))
        # Keep a single comparison time across rows. An account joining or
        # leaving the report cannot itself contribute to the delta.
        current = {(r['name'], r['id']) for r in rows}
        for low, high, order in ((8*DAY, 7*DAY, 'DESC'), (7*DAY, 3600, 'ASC')):
            for timestamp, accounts in db.execute(
                    'SELECT observed, accounts FROM samples WHERE observed BETWEEN ? AND ? '
                    'ORDER BY observed ' + order, (observed-low, observed-high)):
                previous = {(r['name'], r['id']): int(r['used_bytes']) for r in json.loads(accounts)}
                if current.intersection(previous):
                    return datetime.fromtimestamp(timestamp, timezone.utc).isoformat(), previous
    return None, {}


def account_usage(data, cache_path, config_id):
    """Keep the group GID out of the UID subtotal, even when a UID is missing."""
    checks = data.get('checks', {})
    members = data.get('members_1')
    pool = data.get('pools', {}).get('1', {})
    # A successful users query covers every configured account. The service is optional.
    direct = [pool[k] for k in ('you', 'service') if pool.get(k)]
    live_direct = pool.get('you') is not None and checks.get('users_1', {}).get('state') == 'ok'
    live_members = members and members['rows'] and checks.get('members_1', {}).get('state') == 'ok'
    # Never combine ownership snapshots from different checks. If the broad
    # check failed, report the independently measured accounts with their own date.
    if members is not None and (live_members or not live_direct):
        source, accounts, requested = 'members_1', members['rows'], members['requested']
    else:
        source, accounts, requested = 'users_1', direct, len(direct)
    check = checks.get(source, {})
    observed_at = check.get('last_success_at')
    if not observed_at:
        return None
    rows = [dict(name=r['name'], id=r['id'], used_bytes=r['used_bytes']) for r in accounts]
    path = cache_path.with_name(f'{cache_path.stem}-pool1-{config_id}.sqlite')
    history_error = False
    try:
        baseline, previous = _comparison(path, datetime.fromisoformat(observed_at).timestamp(),
                                         rows, check.get('state') == 'ok')
    except (OSError, sqlite3.Error, ValueError, KeyError, TypeError):
        # A missing or unwritable history must not hide the live ownership reading.
        baseline, previous, history_error = None, {}, True
    changes = []
    for row in rows:
        before = previous.get((row['name'], row['id']))
        row['delta'] = None
        if before is not None:
            changes.append(int(row['used_bytes']) - before)
            row['delta'] = str(changes[-1])
    rows.sort(key=lambda row: (-max(0, int(row['delta'] or 0)), -int(row['used_bytes']), row['name']))
    return dict(source=source, observed_at=observed_at, requested=requested, rows=rows,
                used_bytes=str(sum(int(r['used_bytes']) for r in rows)) if rows else None,
                matched=len(changes), baseline_at=baseline, delta=str(sum(changes)) if changes else None,
                history_error=history_error)
