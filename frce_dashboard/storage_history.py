"""Configuration-scoped daily and hourly storage measurements."""

from contextlib import closing, contextmanager
from datetime import date, datetime, timedelta, timezone
import json
import os
import sqlite3
from zoneinfo import ZoneInfo


EASTERN = ZoneInfo('America/New_York')
NETWORK_TYPES = {'nfs', 'nfs4', 'cifs', 'beegfs'}
INTERVALS = {'daily': ('day', 'seen'), 'hourly': ('hour', 'hourly_seen')}


def _live(checks, source):
    check = checks.get(source, {})
    return check.get('last_success_at') if check.get('state') == 'ok' else None


def _identity(row, name):
    return (row and row.get('name') == name and type(row.get('id')) is int and row['id'] >= 0)


class StorageHistory:
    def __init__(self, cache_path, config_id, config):
        self.path = cache_path.with_name(f'{cache_path.stem}-storage-{config_id}.sqlite')
        self.legacy = cache_path.with_name(f'{cache_path.stem}-pool1-{config_id}.sqlite')
        self.names = dict(you=config['account'], service=config['service_account'], lab=config['lab_group'])
        self.locations = {item['id']: item for item in config.get('locations', [])}
        self.series = {f'{pool}-{scope}' for pool in ('1','2') for scope in self.names}
        self.series.update('fs-'+key for key in self.locations)

    @contextmanager
    def _connect(self):
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        fd = os.open(self.path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        try:
            os.fchmod(fd, 0o600)
        finally:
            os.close(fd)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS seen (
                    day TEXT, series TEXT, instant TEXT, PRIMARY KEY(day,series,instant)) WITHOUT ROWID;
                CREATE TABLE IF NOT EXISTS daily (
                    day TEXT, series TEXT, summary TEXT, PRIMARY KEY(day,series)) WITHOUT ROWID;
                CREATE TABLE IF NOT EXISTS hourly_seen (
                    hour TEXT, series TEXT, instant TEXT, PRIMARY KEY(hour,series,instant)) WITHOUT ROWID;
                CREATE TABLE IF NOT EXISTS hourly (
                    hour TEXT, series TEXT, summary TEXT, PRIMARY KEY(hour,series)) WITHOUT ROWID;
                CREATE TABLE IF NOT EXISTS imported (scope TEXT PRIMARY KEY);
            """)
            yield db

    def _quotas(self, data):
        checks = data.get('checks', {})
        usage = data.get('usage_1') or {}
        source = usage.get('source')
        members = {}
        if (source in ('members_1', 'users_1') and usage.get('observed_at')
                and _live(checks, source) == usage['observed_at']):
            members = {row['name']: row for row in usage['rows']}
        for pool in ('1','2'):
            quotas = data.get('pools', {}).get(pool, {})
            for scope, name in self.names.items():
                row = quotas.get(scope)
                key = ('group_' if scope == 'lab' else 'users_') + pool
                observed = _live(checks, key)
                if observed and _identity(row, name):
                    yield f'{pool}-{scope}', observed, row['used_bytes']
                elif pool == '1' and scope != 'lab':
                    member = members.get(name)
                    if _identity(member, name) and (not row or
                            (_identity(row, name) and row['id'] == member['id'])):
                        yield f'1-{scope}', usage['observed_at'], member['used_bytes']

    def _filesystems(self, data):
        for row in data.get('locations', []):
            key = row['id']
            location = self.locations.get(key)
            if (location and all(location.get(k) == row.get(k) for k in ('path', 'host'))
                    and row.get('state') == 'ok' and _live(data.get('checks', {}), key)
                    and row.get('filesystem_type') in NETWORK_TYPES and row.get('observed_at')):
                yield 'fs-'+key, row['observed_at'], row['used_bytes']

    def record(self, group, data):
        if not data:
            return
        if group == 'quotas':
            self.insert(self._quotas(data))
        elif group == 'filesystems':
            self.insert(self._filesystems(data))

    def insert(self, samples):
        """Merge an iterable of (series, ISO observation time, decimal bytes) atomically."""
        with self._connect() as db:
            self._insert(db, samples)

    def _insert(self, db, samples):
        updates = {table: {} for table in INTERVALS}
        for series, observed, size in samples:
            if (series not in self.series or not isinstance(observed, str)
                    or not isinstance(size, str) or not size.isascii() or not size.isdecimal()):
                raise ValueError('Invalid storage history sample')
            stamp = datetime.fromisoformat(observed.replace('Z', '+00:00'))
            if stamp.tzinfo is None:
                raise ValueError('Storage history timestamps require a time zone')
            instant = stamp.astimezone(timezone.utc).isoformat()
            day = stamp.astimezone(EASTERN).date().isoformat()
            hour = instant[:13] + ':00:00Z'
            # Independent timestamps let older daily-only databases replay
            # the same samples to populate hourly history exactly once.
            for table, label in (('daily', day), ('hourly', hour)):
                self._aggregate(db, table, updates[table], label, series, instant, size)
        for table, rows in updates.items():
            if not rows:
                continue
            column, seen = INTERVALS[table]
            db.executemany(f'INSERT OR REPLACE INTO {table} VALUES (?,?,?)',
                           ((*key, json.dumps(row)) for key, row in rows.items()))
            latest = db.execute(f'SELECT MAX({column}) FROM {table}').fetchone()[0]
            if table == 'daily':
                cutoff = (date.fromisoformat(latest) - timedelta(days=99)).isoformat()
            else:
                last_hour = datetime.fromisoformat(latest[:-1])
                cutoff = (last_hour - timedelta(hours=47)).isoformat() + 'Z'
            for target in (table, seen):
                db.execute(f'DELETE FROM {target} WHERE {column}<?', (cutoff,))

    @staticmethod
    def _aggregate(db, table, updates, label, series, instant, size):
        column, seen = INTERVALS[table]
        key = (label, series)
        if not db.execute(f'INSERT OR IGNORE INTO {seen} VALUES (?,?,?)', (*key, instant)).rowcount:
            return
        if key not in updates:
            row = db.execute(f'SELECT summary FROM {table} WHERE {column}=? AND series=?', key).fetchone()
            updates[key] = json.loads(row[0]) if row else dict(
                date=label, first_at=instant, observed_at=instant, first_bytes=size, used_bytes=size,
                min_bytes=size, max_bytes=size, count=0)
        summary = updates[key]
        if instant < summary['first_at']:
            summary.update(first_at=instant, first_bytes=size)
        if instant > summary['observed_at']:
            summary.update(observed_at=instant, used_bytes=size)
        summary['min_bytes'] = min(summary['min_bytes'], size, key=int)
        summary['max_bytes'] = max(summary['max_bytes'], size, key=int)
        summary['count'] += 1

    def read(self):
        return self._read('daily')

    def read_hourly(self):
        return self._read('hourly')

    def _read(self, table):
        result = {}
        column, _ = INTERVALS[table]
        with self._connect() as db:
            for series, summary in db.execute(f'SELECT series,summary FROM {table} ORDER BY {column}'):
                result.setdefault(series, []).append(json.loads(summary))
        return result

    def import_pool1(self, pools):
        """Import previously successful UID samples once per matched Pool 1 account."""
        pool = pools.get('1', {})
        matched = {(self.names[k], pool[k]['id']): k for k in ('you','service')
                   if _identity(pool.get(k), self.names[k])}
        if not matched:
            return
        with self._connect() as db:
            previous = {r[0] for r in db.execute('SELECT scope FROM imported')}
            wanted = {identity: scope for identity, scope in matched.items() if scope not in previous}
            if not wanted:
                return

            def samples():
                uri = self.legacy.absolute().as_uri() + '?mode=ro'
                with closing(sqlite3.connect(uri, uri=True)) as source:
                    for stamp, accounts in source.execute('SELECT observed,accounts FROM samples'):
                        instant = datetime.fromtimestamp(stamp, timezone.utc).isoformat()
                        for row in json.loads(accounts):
                            scope = wanted.get((row['name'], row['id']))
                            if scope and type(row['id']) is int:
                                yield '1-'+scope, instant, row['used_bytes']
            # Mark an absent legacy store too. Future member readings have
            # their own timestamp and must not duplicate live pair readings.
            if self.legacy.exists():
                self._insert(db, samples())
            db.executemany('INSERT OR IGNORE INTO imported VALUES (?)', ((k,) for k in wanted.values()))
