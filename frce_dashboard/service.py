"""Coalesced refreshes and independent, timestamped dashboard sections."""

from concurrent.futures import ThreadPoolExecutor, wait
from copy import deepcopy
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import sqlite3
import threading
import time

from .account_usage import account_usage
from .availability import Availability, INTERVAL
from .collector import atomic_json
from .scratch import scratch_status
from .storage_history import StorageHistory


APP_ID = 'frce-dashboard-v1'
ACCOUNTING = ('lab_history', 'planning', 'history')
GROUPS = ('compute', 'beegfs', 'quotas', 'filesystems', 'policy', *ACCOUNTING)
HISTORY_CADENCE = 3600
HISTORY_COOLDOWN = 300
STORAGE_ERRORS = (OSError, sqlite3.Error, ValueError, TypeError, KeyError, OverflowError)


def configuration_id(config: dict) -> str:
    return hashlib.sha256(json.dumps(config, sort_keys=True).encode()).hexdigest()[:20]


def project_build() -> str:
    root = Path(__file__).resolve().parents[1]
    digest = hashlib.sha256()
    for path in sorted([*root.joinpath('frce_dashboard').glob('*.py'), *root.joinpath('web').glob('*')]):
        if path.is_file():
            digest.update(str(path.relative_to(root)).encode())
            digest.update(path.read_bytes())
    return digest.hexdigest()[:20]


def _restorable(group, section):
    """Validate containers consumed at startup before seeding any live source."""
    if not isinstance(section, dict) or 'collection_state' not in section:
        return False
    data = section.get('data')
    if data is None:
        return True
    if not isinstance(data, dict):
        return False
    checks = data.get('checks', {})
    if not isinstance(checks, dict) or not all(isinstance(c, dict) for c in checks.values()):
        return False
    if group == 'quotas':
        pools = data.get('pools', {})
        return isinstance(pools, dict) and all(
            isinstance(pool, dict) and all(pool.get(k) is None or isinstance(pool[k], dict)
                                          for k in ('you', 'service', 'lab')) for pool in pools.values())
    if group == 'compute' and data.get('nodes') is not None:
        # Pre-history snapshots can carry just node names. Sources.seed skips
        # these legacy readings because they have no per-probe checks.
        if 'checks' not in data and isinstance(data['nodes'], list) and all(isinstance(n, str) for n in data['nodes']):
            return True
        return isinstance(data['nodes'], list) and all(
            isinstance(n, dict) and isinstance(n.get('name'), str)
            and isinstance(n.get('diagnostics', []), list) for n in data['nodes'])
    if group == 'filesystems':
        locations = data.get('locations', [])
        return isinstance(locations, list) and all(
            isinstance(row, dict) and isinstance(row.get('id'), str) for row in locations)
    return True


def _restore_lab_roster(section, group):
    """Remove legacy storage-only identities before serving or seeding Slurm data."""
    data = section.get('data')
    if not isinstance(data, dict):
        return
    lab = data.get('lab') if group == 'compute' else data
    if not isinstance(lab, dict):
        return
    roster = lab.get('members', [])
    members = [m for m in roster if isinstance(m, dict) and not m.get('former')]
    names = {m['name'] for m in members if isinstance(m.get('name'), str)}
    lab['members'] = members
    lab['accounts'] = [a for a in lab.get('accounts', []) if isinstance(a, dict)
                       and a.get('account') in names and not a.get('former')]
    lab.pop('excluded_former_records', None)
    lab.pop('unavailable_former', None)
    if group == 'planning':
        lab.pop('accounts', None)
        lab['buckets'] = [b for b in lab.get('buckets', []) if isinstance(b, dict)
                          and b.get('account') in names]
        archive = lab.get('efficiency_history')
        if (len(members) != len(roster) or not isinstance(archive, dict) or
                not isinstance(archive.get('buckets'), list) or
                any(not isinstance(b, dict) or b.get('account') not in names for b in archive['buckets'])):
            lab.pop('efficiency_history', None)
    if group == 'lab_history':
        section['diagnostics'] = [d for d in section.get('diagnostics', [])
                                  if not d.startswith('Former account history unavailable')]
        if section['collection_state'] == 'partial' and not section['diagnostics']:
            section['collection_state'] = 'ok'


class Dashboard:
    def __init__(self, config: dict, cache_path: Path, collect=None, clock=time.monotonic, *, storage_id=None):
        self.config, self.cache_path, self.clock = config, cache_path, clock
        self.retired = False
        self.config_id = configuration_id(config)
        self._efficiency_path = cache_path.with_name(f'{cache_path.stem}-efficiency-{self.config_id}.json')
        self._efficiency_saved = False
        # A changed private roster must invalidate the service and its snapshot.
        # Retain storage history, keyed separately by each account and UID.
        self.storage_id = storage_id or configuration_id({k: v for k, v in config.items() if k != 'former_members'})
        self.collect = collect or (lambda group: dict(data=None, collection_state='unavailable',
                                                       diagnostics=['Collector is not connected yet.']))
        self.lock = threading.RLock()
        # Each group starts its deadline immediately; Sources limits actual SSH concurrency to two.
        self.executor = ThreadPoolExecutor(max_workers=len(GROUPS), thread_name_prefix='frce')
        self.pending, self.attempts = {}, {}
        self.last_seen = clock()
        self.sampling = dict(enabled=False, running=False, last_attempt_at=None, incomplete=[])
        self._next_sample = None
        self.identity = dict(app_id=APP_ID, config_id=self.config_id, build_id=project_build())
        self._snapshot = dict(schema_version=1, **self.identity,
                              account=config['account'], service_account=config['service_account'],
                              storage_locations=[{k: row[k] for k in ('id', 'label', 'path')} for row in config['locations']],
                              default_partitions=config['default_partitions'],
                              pool_labels=config['pool_labels'],
                              capacity_thresholds=config['capacity_thresholds'], sections={})
        for group in GROUPS:
            host = config['hosts']['compute' if group in ('compute', 'policy', *ACCOUNTING) else 'storage']
            if group == 'filesystems':
                host = ', '.join(sorted({row['host'] for row in config['locations']}))
            self._snapshot['sections'][group] = dict(
                collection_state='unavailable', last_attempt_at=None, last_success_at=None,
                duration_ms=None, source=host,
                cadence_seconds=HISTORY_CADENCE if group in ACCOUNTING else config['cadence'][group],
                refreshing=False, data=None, diagnostics=[])
        try:
            saved = json.loads(cache_path.read_text())
        except (OSError, ValueError, RecursionError):
            saved = None
        if (isinstance(saved, dict) and isinstance(saved.get('sections'), dict)
                and saved.get('config_id') == self.config_id and saved.get('schema_version') == 1):
            for group in GROUPS:
                section = saved['sections'].get(group)
                if not _restorable(group, section):
                    continue
                try:
                    if group in ('compute', 'lab_history', 'planning'):
                        _restore_lab_roster(section, group)
                    if group == 'planning':
                        self._restore_efficiency(section)
                except (TypeError, AttributeError, KeyError, ValueError):
                    continue
                self._snapshot['sections'][group].update(section, refreshing=False)
        self.storage = StorageHistory(cache_path, self.storage_id, config)
        self._storage_lock = threading.Lock()
        self._storage_days = {}
        self._storage_hours = {}
        self._storage_errors = set()
        self._import_accounts(self._snapshot['sections']['quotas']['data'] or {})
        self._update_storage()
        self.availability = Availability(cache_path, self.storage_id)
        self._availability_lock = threading.Lock()
        self._gpu_history = {}
        self._update_availability()
        for group in ACCOUNTING:
            self._restore_cooldown(group)

    def _restore_efficiency(self, section):
        """An older open dashboard may have replaced the main snapshot."""
        data = section.get('data')
        if not isinstance(data, dict) or 'efficiency_history' in data:
            return
        try:
            saved = json.loads(self._efficiency_path.read_text())
            if saved['config_id'] != self.config_id or saved['schema_version'] != 1:
                return
            stored = saved['section']
            _restore_lab_roster(stored, 'planning')
            old = stored['data']
            if 'efficiency_history' not in old or old['members'] != data['members']:
                return
            # Keep the observation timestamp and the history it covers together.
            # Failed refreshes for that observation still retain their diagnostic.
            if old['observed_at'] == data['observed_at']:
                data['efficiency_history'] = old['efficiency_history']
            else:
                # A concurrently running legacy client may have a newer weekly
                # report with no daily data. Keep this version's complete report
                # and its original age, so a due refresh still runs normally.
                section.update(stored)
            self._efficiency_saved = True
        except (OSError, ValueError, TypeError, AttributeError, KeyError):
            return

    def _save_snapshot(self, group):
        # Write the large aggregate only on planning updates. The much more
        # frequent live and filesystem checks keep their small weekly snapshot.
        sections = self._snapshot['sections']
        planning = sections['planning']
        data = planning.get('data')
        snapshot = self._snapshot
        if isinstance(data, dict) and 'efficiency_history' in data:
            if group == 'planning' or not self._efficiency_saved:
                atomic_json(self._efficiency_path, dict(schema_version=1, config_id=self.config_id,
                                                        section=planning))
                self._efficiency_saved = True
            weekly = {k: v for k, v in data.items() if k != 'efficiency_history'}
            snapshot = dict(snapshot, sections=dict(sections, planning=dict(planning, data=weekly)))
        atomic_json(self.cache_path, snapshot)

    def _restore_cooldown(self, group):
        history = self._snapshot['sections'][group]
        if (group == 'planning' and history['collection_state'] in ('ok', 'partial')
                and history.get('data') and 'efficiency_history' not in history['data']):
            # Upgrade a weekly-only snapshot on the first visible refresh.
            return
        saved_at = (history.get('last_success_at') if history['collection_state'] in ('ok', 'partial')
                    else history.get('last_attempt_at'))
        if isinstance(saved_at, str):
            try:
                age = datetime.now(timezone.utc) - datetime.fromisoformat(saved_at.replace('Z', '+00:00'))
                self.attempts[group] = self.clock() - max(0, age.total_seconds())
            except (TypeError, ValueError):
                pass

    def snapshot(self) -> dict:
        # The independent daily task can publish while this service is running.
        scratch = scratch_status(self.config, self.cache_path)
        with self.lock:
            return deepcopy(dict(self._snapshot, storage_history=self._storage_days, storage_hours=self._storage_hours,
                                 gpu_history=self._gpu_history, sampling=self.sampling, scratch=scratch,
                                 storage_history_errors=sorted(self._storage_errors)))

    def _update_availability(self, data=None):
        with self._availability_lock:
            try:
                history = self.availability.update(data)
            except STORAGE_ERRORS:
                with self.lock:
                    self._gpu_history['error'] = True
                return False
            with self.lock:
                self._gpu_history = history
                return not history['incomplete']

    def _import_accounts(self, data):
        if not data.get('pools'):
            return
        try:
            self.storage.import_pool1(data['pools'])
        except STORAGE_ERRORS:
            with self.lock:
                self._storage_errors.add('import')
        else:
            with self.lock:
                self._storage_errors.discard('import')

    def _update_storage(self, group=None, data=None):
        # Storage probes finish independently. Serialize publication
        # without blocking live reads on SQLite or duplicating history in latest.json.
        with self._storage_lock:
            try:
                if group:
                    self.storage.record(group, data)
                days = self.storage.read()
                hours = self.storage.read_hourly()
            except STORAGE_ERRORS:
                with self.lock:
                    self._storage_errors.add(group or 'read')
                return False
            with self.lock:
                self._storage_days = days
                self._storage_hours = hours
                self._storage_errors.discard('read')
                self._storage_errors.discard(group)
                if group == 'quotas':
                    if self.storage.member_import_failed:
                        self._storage_errors.add('member_import')
                    else:
                        self._storage_errors.discard('member_import')
            return True

    def touch(self) -> None:
        self.last_seen = self.clock()

    def set_sampling(self, enabled):
        with self.lock:
            if enabled != self.sampling['enabled']:
                self.sampling.update(enabled=enabled, incomplete=[], last_attempt_at=None)
                self._next_sample = self.clock() + INTERVAL if enabled else None

    def sampling_tick(self):
        """Called by the idle watcher. A visible page manages its own refreshes."""
        with self.lock:
            if not self.sampling['enabled']:
                return False
            now = self.clock()
            if (self.sampling['running'] or now < self._next_sample or now - self.last_seen < 60
                    or any(s['refreshing'] for s in self._snapshot['sections'].values())):
                return True
            # A new build launches on another port. Its predecessor must not
            # keep polling after its own controls have gone away.
            try:
                current = project_build() == self._snapshot['build_id']
            except OSError:
                current = False
            if not current:
                self.set_sampling(False)
                return False
            self._next_sample = now + INTERVAL
            self.sampling.update(running=True, last_attempt_at=datetime.now(timezone.utc).isoformat())
            self.pending['sampling'] = self.executor.submit(self._sample)
            return True

    def _sample(self):
        failed = []
        try:
            for group in ('compute', 'beegfs'):
                with self.lock:
                    if not self.sampling['enabled']:
                        break
                try:
                    data = self.collect.sample_resources(group)
                    if not data:
                        ok = False
                    elif group == 'compute':
                        ok = self._update_availability(data)
                    else:
                        # Keep each usable pool even when a peer is incomplete.
                        pools = [p for p in data.get('pools', []) if p.get('state') != 'empty']
                        ok = (self._update_storage(group, data) and pools and
                              all(p.get('usable_free_bytes') is not None for p in pools))
                    if not ok:
                        failed.append(group)
                except Exception:
                    failed.append(group)
        finally:
            with self.lock:
                self.sampling.update(running=False, incomplete=failed if self.sampling['enabled'] else [])

    def refresh(self, force: bool = False, groups: list[str] | None = None) -> list[str]:
        # Let the fast usage estimate compete for one of the first two SSH slots.
        groups = sorted(GROUPS, key=lambda name: name != 'quotas') if groups is None else groups
        if not isinstance(force, bool) or not isinstance(groups, list) or any(g not in GROUPS for g in groups):
            raise ValueError('Unknown collector or invalid refresh request')
        started = []
        with self.lock:
            now = self.clock()
            for group in sorted(groups, key=lambda name: name in ACCOUNTING):
                section = self._snapshot['sections'][group]
                age = now - self.attempts.get(group, -float('inf'))
                if group in ACCOUNTING:
                    retry = section['collection_state'] in ('error', 'unavailable')
                    interval = HISTORY_COOLDOWN if force or retry else HISTORY_CADENCE
                else:
                    interval = 15 if force else self.config['cadence'][group]
                if section['refreshing'] or age < interval:
                    continue
                self.attempts[group] = now
                section['refreshing'] = True
                self.pending[group] = self.executor.submit(self._perform, group)
                started.append(group)
        return started

    def _perform(self, group: str) -> None:
        start = time.monotonic()
        attempted = datetime.now(timezone.utc).isoformat()
        try:
            result = self.collect(group)
            if result.get('collection_state') not in ('ok', 'partial', 'error', 'unavailable'):
                raise ValueError('Invalid normalized collector response')
            if group == 'quotas' and result.get('data') is not None:
                self._import_accounts(result['data'])
                result['data']['usage_1'] = account_usage(result['data'], self.cache_path, self.storage_id)
            if (group in ('quotas', 'filesystems', 'beegfs') and result['collection_state'] in ('ok', 'partial')
                    and result.get('data')):
                self._update_storage(group, result['data'])
            if group == 'compute' and result['collection_state'] in ('ok', 'partial') and result.get('data'):
                self._update_availability(result['data'])
        except Exception as exc:
            result = dict(collection_state='error', data=None, diagnostics=[str(exc) or type(exc).__name__])
        with self.lock:
            if self.retired:
                return
            section = self._snapshot['sections'][group]
            section.update(collection_state=result['collection_state'], last_attempt_at=attempted,
                           duration_ms=round((time.monotonic() - start) * 1000),
                           diagnostics=result.get('diagnostics', []), refreshing=False)
            if result.get('data') is not None:
                section['data'] = result['data']
            elif section.get('data') is not None and result.get('checks') is not None:
                retained = section['data'].get('checks', {})
                updates = deepcopy(result['checks'])
                for name, check in updates.items():
                    original_time = retained.get(name, {}).get('last_success_at')
                    if check.get('last_success_at') != original_time:
                        check['last_response_success_at'] = check.get('last_success_at')
                        check['last_success_at'] = original_time
                        if check.get('state') == 'ok':
                            check['state'] = 'cached'
                        check.setdefault('notes', []).append('Previous values retained after an incomplete refresh')
                section['data']['checks'] = updates
            if group in ACCOUNTING and result.get('data') is not None:
                section['last_success_at'] = result['data'].get('observed_at') or datetime.now(timezone.utc).isoformat()
            elif result['collection_state'] == 'ok':
                section['last_success_at'] = datetime.now(timezone.utc).isoformat()
            try:
                self._save_snapshot(group)
                self._snapshot.pop('cache_error', None)
            except OSError as exc:
                self._snapshot['cache_error'] = f'Could not save the latest reading: {exc}'

    def wait(self, timeout: float = 60) -> None:
        with self.lock:
            futures = list(self.pending.values())
        _, unfinished = wait(futures, timeout=timeout)
        if unfinished:
            raise TimeoutError('Collection did not finish before its deadline')

    def close(self) -> None:
        self.executor.shutdown(wait=True, cancel_futures=True)
