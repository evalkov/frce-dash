"""Private, per-installation dashboard preferences and verified user profiles."""

from contextlib import contextmanager
from copy import deepcopy
import fcntl
import json
from pathlib import Path
import re
import sys
import threading
import time

from .collector import atomic_json, load_config, with_former_members
from .inventory import inventory_version
from .member_quota import validate_former_members
from .pool_inventory import Pool1Scan, supported as pool1_supported
from .profiles import build_profile, discover_profile, profile_values
from .service import APP_ID, configuration_id, Dashboard, project_build

ROOT = Path(__file__).resolve().parents[1]
PANELS = ['lab', 'jobs', 'cluster', 'compute', 'history', 'efficiency', 'planner', 'trends', 'usage',
          'pool', 'inventory', 'folders', 'storage', 'health']
DEFAULTS = dict(theme='system', density='comfortable', accent='blue', scope='lab',
                gpu='all', range='3m', storage_range='7d', auto_refresh=True,
                order=PANELS, hidden=[])
CHOICES = dict(theme=['system','light','dark'], density=['comfortable','compact'],
               accent=['blue','teal','indigo','slate'], scope=['lab','personal'],
               range=['7d','30d','3m'], storage_range=['24h','7d','30d','3m'])


def preferences(values):
    if not isinstance(values, dict) or set(values) - set(DEFAULTS):
        raise ValueError('Unknown dashboard preference')
    result = deepcopy(DEFAULTS) | values
    for key, choices in CHOICES.items():
        if result[key] not in choices:
            raise ValueError('Invalid setting for '+key)
    if type(result['auto_refresh']) is not bool or not isinstance(result['gpu'], str) or not re.fullmatch(
            r'[\w.+-]{1,64}', result['gpu'], re.ASCII):
        raise ValueError('Invalid automatic refresh or GPU preference')
    for name in ('order', 'hidden'):
        panels = result[name]
        if (not isinstance(panels, list) or any(p not in PANELS for p in panels)
                or len(set(panels)) != len(panels)):
            raise ValueError('Unknown or repeated dashboard section')
    # Preserve custom layouts saved before optional panels were introduced.
    order = list(result['order'])
    if set(PANELS) - set(order) <= {'efficiency', 'inventory'}:
        if 'efficiency' not in order:
            order.insert(order.index('history')+1, 'efficiency')
        if 'inventory' not in order:
            order.insert(order.index('folders'), 'inventory')
        result['order'] = order
    if set(result['order']) != set(PANELS) or len(result['hidden']) == len(PANELS):
        raise ValueError('Keep at least one section visible and list each section once')
    return result


def former_members(rows, config):
    validate_former_members(rows)
    if rows and not config['lab_group']:
        raise ValueError('Choose a lab group before adding former members')
    for row in rows:
        label = row.get('label', '')
        if (set(row) - {'name','id','label'} or not isinstance(label, str) or len(label)>100
                or (label and not label.isprintable())):
            raise ValueError('Use a short display name for each former member')
        if row['name'] in (config['account'], config['service_account']):
            raise ValueError('The owner and service account cannot be former members')
    return rows


def scope(config):
    return {k:config.get(k, '') for k in ('account','lab_group','service_account','beegfs_path','hosts')}


def settings_path(config_path, cache):
    from .launch import CACHE_DIR
    name = 'profiles-'+configuration_id(str(config_path.resolve()))+'.json'
    if cache.resolve() != (CACHE_DIR / 'latest.json').resolve():
        return cache.parent / (cache.stem+'-'+name)
    root = (Path.home()/'Library'/'Application Support'/'FRCE Dashboard' if sys.platform=='darwin'
            else Path.home()/'.config'/'frce-dashboard')
    return root/name


class Profiles:
    def __init__(self, path, cache):
        self.path, self.cache = path.resolve(), cache.resolve()
        self.file = settings_path(self.path, self.cache)
        self.template = load_config(self.path)
        self.saved = self._read()
        # An upgraded installation may have a private copy of its old site
        # template. Keep the original location IDs and history keys there.
        legacy = self.file.with_suffix('.template.json')
        if self.saved and not self.template.get('account') and legacy.is_file():
            self.template = load_config(legacy)
        self.original = with_former_members(self.template, self.path)
        self.config = self.original
        self.prefs = preferences({})
        self.discovery = None
        if self.saved:
            row = self.saved['users'][self.saved['active']]
            self.config = self._config(row, self._trusted(row['profile']))
            self.prefs = preferences(row['preferences'])
        self.setup = not self.saved and (not self.template.get('account') or
                                         (self.path == ROOT/'config.json' and not self._has_previous_install()))

    def _has_previous_install(self):
        try:
            latest = json.loads(self.cache.read_text())
            return latest.get('config_id') in (configuration_id(self.original),configuration_id(self.template))
        except (OSError, ValueError, AttributeError):
            return False

    def _read(self):
        if not self.file.exists():
            return {}
        saved = json.loads(self.file.read_text())
        if not isinstance(saved, dict) or saved.get('version') != 1:
            raise ValueError('Unsupported dashboard settings file')
        return saved

    @property
    def launch_id(self):
        # Every fresh install has identical site defaults. Match its own
        # settings file so setup in one checkout cannot configure another.
        if self.setup:
            return configuration_id(dict(setup=str(self.file), defaults=self.template))
        return configuration_id(self.config)

    @property
    def revision(self):
        return configuration_id(self.saved)

    def paths(self, config):
        # Preserve the existing installations' storage, scratch and folder baselines.
        # Changing layout, thresholds, roster or cadence does not fork that history.
        if scope(config) == scope(self.template):
            return self.cache, configuration_id(self.template)
        identity = configuration_id(scope(config))
        return self.cache.parent/'profiles'/identity/self.cache.name, identity

    def _config(self, row, verified):
        config = build_profile(self.template, row['profile'], discovered=verified)
        former = former_members(row['former_members'], config)
        if former:
            config['former_members'] = former
        return config

    @staticmethod
    def _trusted(values):
        return dict(account=values['account'],home=values['home'],groups=[values['lab_group']])

    def _record(self):
        return dict(profile=profile_values(self.config), preferences=self.prefs,
                    former_members=self.config.get('former_members', []))

    def describe(self):
        # A fresh installation may have a template for a different FRCE user.
        row = self._record()
        if self.setup:
            row['former_members']=[]
            row['profile']={**row['profile'], 'account':'','home':'','scratch':'','lab_name':'',
                            'lab_group':'','service_account':'','beegfs_path':'','shares':[]}
        return dict(**row, revision=self.revision, setup=self.setup, hosts=self.template['hosts'])

    def detect(self):
        self.discovery = None
        found = discover_profile(self.template)
        self.discovery = (time.monotonic(), found)
        account = found['account']
        row = self.saved.get('users', {}).get(account)
        if not self.setup and self.config['account']==account:
            row = self._record()
        if not row:
            values = profile_values(self.template)
            # A group in common does not authorize copying another user's
            # chosen shares, service account, roster or folder into a new profile.
            values.update(lab_name='', lab_group='', service_account='', shares=[], beegfs_path='')
            row = dict(profile=values, preferences=preferences({}), former_members=[])
        row = deepcopy(row)
        row['profile'].update({k:found[k] for k in ('account','home','scratch')})
        return dict(**row, groups=found['groups'], locations=found['locations'])

    def prepare(self, data):
        if not isinstance(data,dict) or set(data) != {'revision','profile','preferences','former_members'}:
            raise ValueError('Expected a complete profile and dashboard preferences')
        if data['revision'] != self.revision or self.saved != self._read():
            raise ValueError('Settings changed elsewhere. Reload before saving.')
        values = data['profile']
        if not isinstance(values,dict) or set(values) != set(profile_values(self.template)):
            raise ValueError('Complete the account and lab settings')
        verified = self.discovery[1] if self.discovery and time.monotonic()-self.discovery[0]<900 else None
        if self.setup or any(values[k]!=profile_values(self.config)[k] for k in ('account','home','lab_group')):
            if not verified or values['account'] != verified['account'] or values['home'] != verified['home']:
                raise ValueError('Detect your FRCE account before changing the login or lab group')
            if values['lab_group'] and values['lab_group'] not in verified['groups']:
                raise ValueError('Choose a group listed for your FRCE login')
        else:
            verified = self._trusted(profile_values(self.config))
        config = self._config(data, verified)
        row = dict(profile=profile_values(config), preferences=preferences(data['preferences']),
                   former_members=config.get('former_members', []))
        # Retain old layout slots, but don't count panels the profile cannot show.
        visible = set(PANELS) - set(row['preferences']['hidden'])
        modern = pool1_supported(config)
        if not config['beegfs_path'] or modern:
            visible.discard('folders')
        if visible == {'inventory'} and not modern:
            cache, _ = self.paths(config)
            if not any(inventory_version(config, cache, pool) for pool in ('all', '1')):
                visible.discard('inventory')
        if not visible:
            raise ValueError('Keep at least one available dashboard section visible')
        users = dict(self.saved.get('users', {}))
        if not self.setup:
            users[self.config['account']] = self._record()
        users[config['account']] = row
        saved = dict(version=1, active=config['account'], users=users,
                     schedules=self.saved.get('schedules', {}))
        return config, row['preferences'], saved

    @contextmanager
    def _write_access(self):
        # Another service can save between prepare() and commit(). Lock a
        # stable sibling because atomic_json replaces the settings file.
        self.file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        with self.file.with_suffix('.lock').open('a') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise ValueError('Another dashboard is saving settings. Try again.') from None
            if self.saved != self._read():
                raise ValueError('Settings changed elsewhere. Reload before saving.')
            yield

    def _publish(self, config, prefs, saved):
        atomic_json(self.file, saved)
        self.saved, self.config, self.prefs, self.setup = saved, config, prefs, False

    def commit(self, config, prefs, saved):
        with self._write_access():
            self._publish(config, prefs, saved)

    def schedule_enabled(self):
        if self.setup:
            return False
        return self.saved.get('schedules', {}).get(self.config['account'],
                                                 self.config['account'] == self.template.get('account'))

    def set_schedule(self, enabled):
        from . import scratch_daily
        if not enabled and self.setup:
            scratch_daily.configure(False)
            return
        before = self.saved
        config, prefs, saved = self.prepare(dict(self._record(), revision=self.revision))
        saved['schedules'] = dict(saved['schedules'], **{config['account']:enabled})
        with self._write_access():
            self._publish(config, prefs, saved)
            try:
                scratch_daily.configure(enabled, config)
            except Exception:
                if before:
                    atomic_json(self.file, before)
                else:
                    self.file.unlink(missing_ok=True)
                self.saved = before
                raise


class _SetupDashboard:
    """Serve only the setup form and the launcher handshake until a login is verified."""
    folders = None
    clock = staticmethod(time.monotonic)

    def __init__(self, config_id):
        self.config_id = config_id
        self.identity = dict(app_id=APP_ID, config_id=self.config_id, build_id=project_build())
        self.touch()

    def touch(self):
        self.last_seen = self.clock()

    def sampling_tick(self):
        return False


class LocalDashboard:
    """Keep one loopback URL while switching the active, validated data sources."""
    def __init__(self, profiles):
        self.profiles = profiles
        self.changes = threading.RLock()
        self.current = _SetupDashboard(profiles.launch_id) if profiles.setup else self._open(profiles.config)

    def _open(self, config, monitor=None):
        from .folders import FolderMonitor
        from .sources import Sources
        cache, storage_id = self.profiles.paths(config)
        sources = Sources(config)
        dashboard = Dashboard(config, cache, collect=sources, storage_id=storage_id)
        try:
            sources.seed(dashboard.snapshot()['sections'])
            dashboard.pool1_scan = Pool1Scan(config, cache) if pool1_supported(config) else None
            dashboard.folders = monitor
            if config['beegfs_path'] and monitor is None:
                dashboard.folders = FolderMonitor(config, cache.parent)
        except Exception:
            dashboard.close()
            raise
        return dashboard

    def __getattr__(self, name):
        return getattr(self.current, name)

    def snapshot(self):
        with self.changes:
            data = self.current.snapshot()
            return dict(data, preferences=self.profiles.prefs, settings_revision=self.profiles.revision,
                        inventory_version=inventory_version(self.current.config, self.current.cache_path),
                        pool1_inventory_version=inventory_version(self.current.config, self.current.cache_path, '1'),
                        pool1_scan=self.current.pool1_scan.status() if self.current.pool1_scan else None,
                        profile_id=(configuration_id(self.profiles.original)
                                    if self.current.cache_path==self.profiles.cache else self.current.storage_id),
                        personal_only=not self.current.config['lab_group'],
                        lab_name=profile_values(self.current.config)['lab_name'],
                        beegfs_path=self.current.config['beegfs_path'])

    def settings_info(self):
        from . import scratch_daily
        from .launch import CACHE_DIR
        supported = (not self.profiles.setup and sys.platform=='darwin'
                     and self.profiles.path == scratch_daily.CONFIG and self.profiles.cache == CACHE_DIR/'latest.json')
        return dict(**self.profiles.describe(), schedule=dict(supported=supported,
                    enabled=supported and self.profiles.schedule_enabled() and scratch_daily.installed()))

    def schedule(self, data):
        import subprocess
        if (not isinstance(data,dict) or set(data)!={'enabled','revision'} or type(data['enabled']) is not bool
                or data['revision'] != self.profiles.revision or not self.settings_info()['schedule']['supported']):
            raise ValueError('This scratch schedule is unavailable. Check your active profile.')
        try:
            self.profiles.set_schedule(data['enabled'])
        except (subprocess.SubprocessError, RuntimeError) as exc:
            raise ValueError('Could not change the daily task. Check the macOS LaunchAgent.') from exc
        return self.settings_info()

    def save(self, data):
        with self.changes:
            config, prefs, saved = self.profiles.prepare(data)
            previous = self.current
            initializing = self.profiles.setup
            change = initializing or config != previous.config
            same_lab = not initializing and scope(config) == scope(previous.config)
            if not same_lab and previous.folders and previous.folders.running:
                raise ValueError('A folder scan is running. Wait for it to finish before changing sources.')
            # Changes like a different cadence do not affect an in-progress folder inventory.
            candidate = self._open(config, previous.folders if same_lab else None) if change else previous
            try:
                self.profiles.commit(config, prefs, saved)
            except Exception:
                if change:
                    if not same_lab and candidate.folders:
                        candidate.folders.close()
                    candidate.close()
                raise
            if initializing:
                self.current = candidate
            elif change:
                with previous.lock:
                    previous.retired = True
                self.current = candidate
                if previous.storage_id == candidate.storage_id and previous.sampling['enabled']:
                    candidate.set_sampling(True)
                if not same_lab and previous.folders:
                    previous.folders.close()
                # Old collectors have bounded timeouts. Drain outside the HTTP request.
                threading.Thread(target=previous.close, daemon=True).start()
            return dict(revision=self.profiles.revision, changed=change)

    def close(self):
        if self.current.folders:
            self.current.folders.close()
        if not self.profiles.setup:
            self.current.close()
