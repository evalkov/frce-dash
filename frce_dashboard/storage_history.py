"""Configuration-scoped daily and hourly storage measurements."""

from contextlib import closing, contextmanager
from datetime import date, datetime, timedelta, timezone
import hashlib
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


def _identity(row, name=None):
    return (row and row.get('name') and (name is None or row['name'] == name)
            and type(row.get('id')) is int and row['id'] >= 0)


def _subtotal(pool, rows):
    """Only identical reported name/UID sets describe comparable allocations."""
    amounts = {}
    for row in rows:
        if not _identity(row):
            return None, None
        key = (row['name'], row['id'])
        amount = int(row['used_bytes'])
        if amounts.setdefault(key, amount) != amount:
            return None, None
    if not amounts:
        return None, None
    digest = hashlib.sha256(json.dumps(sorted(amounts)).encode()).hexdigest()
    return f'{pool}-members:{digest}', str(sum(amounts.values()))


def _pool_capacity(data):
    checks = data.get('checks', {})
    if not all(_live(checks, key) for key in ('storage_targets', 'pools', 'mirrors')):
        return
    observed = _live(checks, 'storage_targets')
    for pool in data.get('pools', []):
        # summarize_beegfs exposes usable_free_bytes only for healthy,
        # fully inventoried targets with verified absence of mirroring.
        if (not pool.get('complete') or pool.get('capacity_scope') != 'reported target capacity'
                or pool.get('usable_free_bytes') is None or pool['usable_free_bytes'] != pool.get('free_bytes')):
            continue
        rows = [t for t in data.get('targets', []) if t['pool_id'] == pool['id']]
        if (not rows or sorted(t['id'] for t in rows) != sorted(pool['target_ids'])
                or any(t['reachability'] != 'Online' or t['consistency'] != 'Good'
                       or not t.get('total_bytes') or t.get('free_bytes') is None for t in rows)):
            continue
        total = sum(int(t['total_bytes']) for t in rows)
        free = sum(int(t['free_bytes']) for t in rows)
        if (total <= 0 or str(total) != pool['total_bytes'] or str(free) != pool['free_bytes']
                or str(total-free) != pool['used_bytes']):
            continue
        scope = sorted((t['id'], t['node_id'], t['total_bytes']) for t in rows)
        yield f"capacity-pool-{pool['id']}", observed, pool['used_bytes'], str(total), scope


def _network_capacity(locations):
    for row in locations:
        if (row['id'] == 'home' or row['filesystem_type'] == 'beegfs' or row.get('same_filesystem_as')
                or not row.get('backend') or not row.get('mountpoint')
                or any(not isinstance(row.get(k), str) or not row[k].isdecimal()
                       for k in ('total_bytes', 'available_bytes', 'reserved_bytes'))):
            continue
        # Reserved blocks cannot be consumed by regular writers.
        total = int(row['used_bytes']) + int(row['available_bytes'])
        if total > 0 and total + int(row['reserved_bytes']) == int(row['total_bytes']):
            scope = [row.get(k) for k in ('host', 'path', 'resolved_path', 'filesystem_type', 'backend',
                                          'mountpoint', 'total_bytes', 'reserved_bytes')]
            yield 'capacity-fs-'+row['id'], row['observed_at'], row['used_bytes'], str(total), scope


def _capacity_signature(name, scope, prior):
    if not name.startswith('capacity-pool-'):
        return hashlib.sha256(json.dumps(scope).encode()).hexdigest()
    # FRCE reports rounded target sizes. Pool 2 totals can drift by 0.1 GiB
    # between checks even with the identical target/node inventory. Compare
    # to the first reading so repeated small increases cannot hide a resize.
    if prior and prior.startswith('['):
        baseline = json.loads(prior)
        if len(baseline) == len(scope) and all(
                (tid, node) == (old_id, old_node) and
                abs(int(size)-int(old_size)) <= min(1024**3, int(old_size)//10000)
                for (tid, node, size), (old_id, old_node, old_size) in zip(scope, baseline)):
            return prior
    return json.dumps(scope, separators=(',', ':'))


class StorageHistory:
    def __init__(self, cache_path, config_id, config):
        self.path = cache_path.with_name(f'{cache_path.stem}-storage-{config_id}.sqlite')
        self.legacy = cache_path.with_name(f'{cache_path.stem}-pool1-{config_id}.sqlite')
        self.member_import_failed = False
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
                CREATE TABLE IF NOT EXISTS member_names (uid INTEGER PRIMARY KEY, name TEXT, observed TEXT);
                CREATE TABLE IF NOT EXISTS cohorts (pool TEXT PRIMARY KEY, series TEXT, observed TEXT);
                CREATE TABLE IF NOT EXISTS capacity_scopes (
                    name TEXT PRIMARY KEY, signature TEXT, total_bytes TEXT, series TEXT, observed TEXT);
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
                yield row

    def record(self, group, data):
        if not data:
            return
        if group == 'quotas':
            with self._connect() as db:
                self._insert(db, self._quotas(data))
                backfill = self._members(db, data)
            # Commit both pools before trying the optional legacy store. On
            # failure, roll back only the import and retry next live reading.
            if backfill:
                try:
                    with self._connect() as db:
                        self._import(db, *backfill)
                except (OSError, sqlite3.Error, ValueError, TypeError, KeyError, OverflowError):
                    self.member_import_failed = True
                else:
                    self.member_import_failed = False
        elif group == 'filesystems':
            rows = list(self._filesystems(data))
            with self._connect() as db:
                self._insert(db, (('fs-'+r['id'], r['observed_at'], r['used_bytes']) for r in rows))
                self._capacity(db, _network_capacity(rows))
        elif group == 'beegfs':
            with self._connect() as db:
                self._capacity(db, _pool_capacity(data))

    def _capacity(self, db, readings):
        # Rotate the internal key on each scope change, even if a previous
        # inventory returns. Older runs age out under normal retention.
        samples = []
        for name, observed, used, total, scope in readings:
            stamp = datetime.fromisoformat(observed.replace('Z', '+00:00'))
            if stamp.tzinfo is None:
                continue
            instant = stamp.astimezone(timezone.utc).isoformat()
            if not db.in_transaction:
                db.execute('BEGIN IMMEDIATE')
            previous = db.execute('SELECT signature,series,observed FROM capacity_scopes WHERE name=?',
                                  (name,)).fetchone()
            if previous and previous[2] >= instant:
                continue
            signature = _capacity_signature(name, scope, previous[0] if previous else None)
            series = previous[1] if previous and previous[0] == signature else name+':'+instant
            db.execute('INSERT OR REPLACE INTO capacity_scopes VALUES (?,?,?,?,?)',
                       (name, signature, total, series, instant))
            samples.append((series, instant, used))
        self._insert(db, samples, (s[0] for s in samples))

    def _members(self, db, data):
        backfill = None
        for pool in ('1', '2'):
            key = 'members_' + pool
            observed = _live(data.get('checks', {}), key)
            report = data.get(key)
            if not observed or not report:
                continue
            stamp = datetime.fromisoformat(observed.replace('Z','+00:00'))
            if stamp.tzinfo is None:
                raise ValueError('Member observations require a time zone')
            instant = stamp.astimezone(timezone.utc).isoformat()
            # Keep the name in the internal key. A recycled UID must never
            # give a new account its predecessor's observations.
            identities = {(r['name'], r['id']): f"member-{pool}-{r['id']}:{r['name']}"
                          for r in [*report.get('members', []), *report['rows']]
                          if _identity(r)}
            db.executemany("""INSERT INTO member_names VALUES (?,?,?)
                ON CONFLICT(uid) DO UPDATE SET name=excluded.name, observed=excluded.observed
                WHERE excluded.observed>member_names.observed""",
                ((uid, name, instant) for name, uid in identities))
            samples = [(identities[r['name'], r['id']], instant, r['used_bytes'])
                       for r in report['rows'] if (r['name'], r['id']) in identities]
            cohort, total = _subtotal(pool, report['rows'])
            # A successful empty report hides earlier subtotals without
            # writing zero or discarding the earlier measurements.
            db.execute("""INSERT INTO cohorts VALUES (?,?,?)
                ON CONFLICT(pool) DO UPDATE SET series=excluded.series, observed=excluded.observed
                WHERE excluded.observed>=cohorts.observed""", (pool, cohort, instant))
            if cohort:
                samples.append((cohort, instant, total))
            self._insert(db, samples, [*identities.values(), cohort])
            if pool == '1':
                backfill = (identities, cohort)
        return backfill

    def insert(self, samples):
        """Merge an iterable of (series, ISO observation time, decimal bytes) atomically."""
        with self._connect() as db:
            self._insert(db, samples)

    def _insert(self, db, samples, allowed=()):
        allowed = set(allowed)
        updates = {table: {} for table in INTERVALS}
        for series, observed, size in samples:
            if ((series not in self.series and series not in allowed) or not isinstance(observed, str)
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
            db.execute('BEGIN')
            names = {f'member-{pool}-{uid}:{name}': f'member-{pool}-{uid}'
                     for uid, name in db.execute('SELECT uid,name FROM member_names')
                     for pool in (1,2)}
            names.update({series: f'{pool}-members' for pool, series in
                          db.execute('SELECT pool,series FROM cohorts WHERE series IS NOT NULL')})
            capacities = {}
            for series, name, total in db.execute('SELECT series,name,total_bytes FROM capacity_scopes'):
                names[series] = name
                capacities[name] = total
            for series, summary in db.execute(f'SELECT series,summary FROM {table} ORDER BY {column}'):
                if series not in self.series and series not in names:
                    continue
                series = names.get(series, series)
                row = json.loads(summary)
                if series in capacities:
                    row['total_bytes'] = capacities[series]
                result.setdefault(series, []).append(row)
        return result

    def import_pool1(self, pools):
        """Import previously successful UID samples once per matched Pool 1 account."""
        pool = pools.get('1', {})
        matched = {(self.names[k], pool[k]['id']): '1-'+k for k in ('you','service')
                   if _identity(pool.get(k), self.names[k])}
        if not matched:
            return
        with self._connect() as db:
            self._import(db, matched)

    def _import(self, db, matched, cohort=None):
        # Preserve the existing 'you' and 'service' migration markers.
        previous = {r[0] for r in db.execute('SELECT scope FROM imported')}
        wanted = {identity: series for identity, series in matched.items()
                  if series.removeprefix('1-') not in previous}
        if cohort in previous:
            cohort = None
        targets = set(wanted.values())
        if cohort:
            targets.add(cohort)
        if not targets:
            return

        def samples():
            uri = self.legacy.absolute().as_uri() + '?mode=ro'
            with closing(sqlite3.connect(uri, uri=True, timeout=0.5)) as source:
                for stamp, accounts in source.execute('SELECT observed,accounts FROM samples'):
                    instant = datetime.fromtimestamp(stamp, timezone.utc).isoformat()
                    rows = json.loads(accounts)
                    if not isinstance(rows, list) or not all(isinstance(r, dict) for r in rows):
                        raise ValueError('Invalid Pool 1 history record')
                    if cohort:
                        series, size = _subtotal('1', rows)
                        if series == cohort:
                            yield cohort, instant, size
                    for row in rows:
                        series = wanted.get((row['name'], row['id']))
                        if series and type(row['id']) is int:
                            yield series, instant, row['used_bytes']
        # Mark an absent legacy store too. Future member readings have
        # their own timestamp and must not duplicate live pair readings.
        if self.legacy.exists():
            self._insert(db, samples(), targets)
        db.executemany('INSERT OR IGNORE INTO imported VALUES (?)',
                       ((s if s == cohort else s.removeprefix('1-'),) for s in targets))
