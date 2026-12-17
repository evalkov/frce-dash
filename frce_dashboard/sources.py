"""Connect the fixed read-only probes to their domain parsers."""

from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from datetime import datetime, timezone
import json
import threading
import time

from . import lab_slurm, planning, usage_history
from .cluster_users import cluster_users_argv, normalize_cluster_users
from .collector import collect_ssh, merge_reading
from .efficiency_archive import build_archive
from .slurm import normalize_nodes, normalize_jobs, normalize_policy, payload_rows
from .beegfs import (configured_users, parse_pools, parse_targets, parse_nodes, parse_mirrors, parse_quota,
                     summarize_beegfs, summarize_quotas)
from .filesystems import probe_argv, parse_filesystem, summarize_filesystems
from .member_quota import member_probe_argv, parse_member_quota
from .pool_inventory import supported as pool1_supported
from .project_hints import project_hints_argv, parse_project_hints


QUEUE_FIELDS = {'jobs': 'own', 'cryosparc_jobs': 'cryosparc', 'lab_jobs': 'lab', 'cluster_users': 'cluster'}


class Sources:
    def __init__(self, config):
        self.config = config
        self.readings = {}
        self.observations = {}
        self._planning = None
        self.host_slots = threading.BoundedSemaphore(2)

    def seed(self, sections):
        """Restore only normalized observations and their original source timestamps."""
        for group, section in sections.items():
            data = section.get('data')
            if group == 'planning':
                self._planning = deepcopy(data)
                continue
            if not isinstance(data, dict) or not isinstance(data.get('checks'), dict):
                continue
            checks = data['checks']
            candidates = {}
            if group == 'compute':
                if not self.config['service_account']:
                    checks = {key: value for key, value in checks.items() if key != 'cryosparc_jobs'}
                candidates = {key: data.get(field) for key, field in QUEUE_FIELDS.items()}
                if isinstance(data.get('nodes'), list):
                    candidates['nodes'] = dict(nodes=data['nodes'], scheduler_update=data.get('scheduler_update'),
                        diagnostics=[f"{node['name']}: {message}" for node in data['nodes']
                                     for message in node.get('diagnostics', [])])
            elif group == 'beegfs':
                candidates = {key: data.get(field) for key, field in dict(
                    pools='pools', storage_targets='targets', metadata_targets='metadata', metadata_nodes='metadata_nodes',
                    management='management', mirrors='mirror_groups', mount='mount').items()}
            elif group == 'quotas':
                candidates['members_1'] = data.get('members_1')
                candidates['members_2'] = data.get('members_2')
                if not pool1_supported(self.config):
                    candidates['project_hints'] = data.get('project_hints')
                for pool, scopes in data.get('pools', {}).items():
                    users = [scopes[k] for k in ('you', 'service') if scopes.get(k) is not None]
                    if [row.get('name') for row in users] == configured_users(self.config):
                        candidates[f'users_{pool}'] = users
                    if scopes.get('lab') is not None:
                        candidates[f'group_{pool}'] = [scopes['lab']]
            elif group == 'filesystems':
                candidates = {row['id']: row for row in data.get('locations', []) if row.get('state') == 'ok'}
            self.observations[group] = {key: deepcopy(value) for key, value in candidates.items()
                                        if value is not None and checks.get(key, {}).get('last_success_at')}
            self.readings[group] = {key: dict(deepcopy(check), stdout=None) for key, check in checks.items()}

    def commands(self, group):
        account = self.config['account']
        if group == 'compute':
            commands = [('nodes', ['scontrol', '--json', 'show', 'nodes']),
                        ('jobs', ['squeue', '--json', f'--user={account}'])]
            service = self.config['service_account']
            if service:
                commands.append(('cryosparc_jobs', ['squeue', '--json', f'--user={service}']))
            return commands + [('lab_jobs', lab_slurm.lab_queue_argv(self.config)),
                               ('cluster_users', cluster_users_argv())]
        if group == 'history':
            return [('history', usage_history.history_argv(account))]
        if group == 'lab_history':
            return [('lab_history', lab_slurm.lab_history_argv(self.config))]
        if group == 'planning':
            return [('planning', planning.planning_argv(self.config))]
        if group == 'policy':
            return [('partitions', ['scontrol', '--json', 'show', 'partitions']),
                    ('qos', ['sacctmgr', '-nP', 'show', 'qos', 'format=Name,MaxTRESPU,MaxJobsPU,Flags']),
                    ('associations', ['sacctmgr', '-nP', 'show', 'assoc', 'where', f'user={account}',
                                      'format=Cluster,Account,Partition,QOS,DefaultQOS,GrpTRES,MaxTRES'])]
        if group == 'filesystems':
            return [(row['id'], probe_argv(row['path'], account)) for row in self.config['locations']]
        base = ['/usr/bin/beegfs-ctl', f"--cfgFile={self.config['beegfs_config']}", '--sysNoEnterpriseFeatureMsg=true']
        if group == 'beegfs':
            arguments = dict(pools=['--liststoragepools'],
                             storage_targets=['--listtargets', '--storagepools', '--spaceinfo', '--state'],
                             metadata_targets=['--listtargets', '--nodetype=meta', '--state', '--spaceinfo'],
                             metadata_nodes=['--listnodes', '--nodetype=metadata'],
                             management=['--listnodes', '--nodetype=management', '--reachable', '--reachretries=1', '--reachtimeout=500'],
                             mirrors=['--listmirrorgroups', '--nodetype=storage'])
            return [(key, base + args) for key, args in arguments.items()] + [
                ('mount', probe_argv(self.config['beegfs_path'] or '/mnt/beegfs', account, quota=False))]
        if group == 'quotas':
            commands = []
            users = ','.join(configured_users(self.config))
            for pool in (1, 2):
                prefix = base + ['--getquota', f'--storagepoolid={pool}']
                commands.append((f'users_{pool}', prefix + ['--uid', '--list', users, '--csv']))
                if self.config['lab_group']:
                    commands.append((f'group_{pool}', prefix + ['--gid', self.config['lab_group'], '--csv']))
            if self.config['lab_group']:
                commands.extend((f'members_{pool}', member_probe_argv(self.config, base, pool)) for pool in (1, 2))
            if self.config['beegfs_path'] and not pool1_supported(self.config):
                commands.append(('project_hints', project_hints_argv(self.config['beegfs_path'])))
            return commands
        raise ValueError('Unknown collector')

    def _fetch(self, group, commands, *, deadline=None):
        if deadline is None:
            deadline = time.monotonic() + 28
        default = self.config['hosts']['compute' if group in ('compute', 'policy', 'history', 'lab_history', 'planning') else 'storage']
        hosts = {row['id']: row['host'] for row in self.config['locations']} if group == 'filesystems' else {}
        batches = {}
        for key, argv in commands:
            batches.setdefault(hosts.get(key, default), []).append(dict(key=key, argv=argv))

        def fetch(item):
            host, tasks = item
            acquired = self.host_slots.acquire(timeout=max(0, deadline-time.monotonic()))
            try:
                remaining = deadline-time.monotonic()
                if not acquired or remaining <= 0:
                    expired = dict(stdout='', stderr='Collection deadline reached', exit_code=124, timed_out=True,
                                   observed_at=datetime.now(timezone.utc).isoformat(), duration_ms=28000)
                    return {task['key']: dict(expired) for task in tasks}
                return collect_ssh(host, tasks, timeout=remaining)
            finally:
                if acquired:
                    self.host_slots.release()

        if len(batches) == 1:
            return fetch(next(iter(batches.items())))
        with ThreadPoolExecutor(max_workers=min(8, len(batches) or 1)) as executor:
            return {key: value for batch in executor.map(fetch, batches.items()) for key, value in batch.items()}

    def _parse(self, group, key, text):
        if group == 'compute':
            if key == 'lab_jobs':
                return lab_slurm.normalize_lab_queue(text, self.config)
            if key == 'cluster_users':
                return normalize_cluster_users(text)
            payload = json.loads(text)
            if key == 'nodes':
                return normalize_nodes(payload)
            if key == 'jobs':
                return normalize_jobs(payload, account=self.config['account'])
            if key == 'cryosparc_jobs' and self.config['service_account']:
                return normalize_jobs(payload, account=self.config['service_account'],
                                      lab_root=self.config['beegfs_path'])
            raise ValueError('Unknown compute source')
        elif group == 'policy':
            if key == 'partitions':
                payload = json.loads(text)
                payload_rows(payload, 'partitions')
                return payload
            elif key == 'qos':
                normalize_policy({'partitions': []}, text, '', self.config['account'])
            else:
                normalize_policy({'partitions': []}, '', text, self.config['account'])
            return text
        elif group == 'beegfs':
            parsers = dict(pools=parse_pools, storage_targets=parse_targets,
                           metadata_targets=lambda value: parse_targets(value, metadata=True),
                           metadata_nodes=parse_nodes, management=lambda value: parse_nodes(value, reachable=True),
                           mirrors=parse_mirrors, mount=parse_filesystem)
            return parsers[key](text)
        elif group == 'quotas':
            if key in ('members_1', 'members_2'):
                return parse_member_quota(text, self.config)
            if key == 'project_hints':
                return parse_project_hints(text, self.config['beegfs_path'])
            names = [self.config['lab_group']] if key.startswith('group_') else configured_users(self.config)
            return parse_quota(text, names)
        elif group == 'filesystems':
            return parse_filesystem(text)

    def __call__(self, group):
        return self._collect(group, self.commands(group))

    def sample_resources(self, group):
        """Use the same SSH limits without modifying any live source caches."""
        keys = {'compute': {'nodes'}, 'beegfs': {'pools', 'storage_targets', 'mirrors'}}[group]
        probe = Sources(self.config)
        probe.host_slots = self.host_slots
        commands = [(key, argv) for key, argv in self.commands(group) if key in keys]
        result = probe._collect(group, commands)
        data = result.get('data') or {}
        if all(data.get('checks', {}).get(key, {}).get('state') == 'ok' for key in keys):
            return data
        return None

    def _collect(self, group, commands):
        deadline = time.monotonic() + 28
        fresh = self._fetch(group, commands)
        if group in ('history', 'lab_history', 'planning'):
            # Keep the raw allocation report out of both source caches. The
            # dashboard retains the previous daily aggregate if this fails.
            result = fresh[group]
            label = {'history':'Personal', 'lab_history':'Lab', 'planning':'Planning'}[group]
            if result['timed_out'] or result['exit_code'] or result['stderr'].strip():
                problem = 'timed out' if result['timed_out'] else 'failed'
                return dict(data=None, collection_state='error',
                            diagnostics=[f'{label} accounting query {problem}'])
            try:
                if group == 'planning':
                    data = planning.normalize_planning(result['stdout'], self.config, result['observed_at'])
                    skipped = data['skipped']
                elif group == 'lab_history':
                    data = lab_slurm.normalize_lab_history(result['stdout'], self.config, result['observed_at'])
                    skipped = sum(a['skipped'] for a in data['accounts'])
                else:
                    data = usage_history.normalize_history(result['stdout'], self.config['account'], result['observed_at'])
                    skipped = data['skipped']
            except (ValueError, TypeError, KeyError, OverflowError):
                return dict(data=None, collection_state='error', diagnostics=[f'Invalid {label.lower()} accounting report'])
            if group == 'planning':
                def backfill(argv):
                    if deadline - time.monotonic() < 2:
                        raise TimeoutError('Planning deadline reached')
                    batch = self._fetch(group, [('efficiency_history', argv)], deadline=deadline)
                    return batch['efficiency_history']

                try:
                    data['efficiency_history'] = build_archive(self.config, data, result['stdout'],
                                                               self._planning, backfill)
                except (OSError, ValueError, TypeError, KeyError, AttributeError, OverflowError):
                    # A damaged supplemental cache or unavailable historical
                    # report must not invalidate the independent weekly data.
                    pass
                else:
                    self._planning = data
            diagnostics = [f"Skipped {skipped} accounting record{'s' if skipped != 1 else ''}"] if skipped else []
            return dict(data=data, collection_state='partial' if diagnostics else 'ok', diagnostics=diagnostics)
        readings = self.readings.setdefault(group, {})
        observations = self.observations.setdefault(group, {})
        for key, result in fresh.items():
            result = dict(result)
            queue = group == 'compute' and key in QUEUE_FIELDS
            if queue and result['stderr'].strip():
                result['stderr'] = 'Job queue query timed out' if result['timed_out'] else 'Job queue query failed'
            if (group == 'beegfs' and key == 'mirrors' and result['exit_code'] == 0 and
                    not result['stdout'].strip() and result['stderr'].strip() == 'No mirror buddy groups defined.'):
                result.update(stderr='', notes=['No mirror buddy groups defined.'])
            if result['exit_code'] == 0 and not result['stderr'].strip() and not result['timed_out']:
                try:
                    observations[key] = self._parse(group, key, result['stdout'])
                except (ValueError, TypeError, KeyError, AttributeError) as exc:
                    message = f'Invalid {key} response'
                    result.update(exit_code=1, stderr=message if queue else f'{message}: {exc}')
            if queue:
                # Keep only filtered jobs or validated cluster aggregates.
                # Raw command output or diagnostics may contain unrelated jobs.
                result['stdout'] = None
                result.pop('notes', None)
            readings[key] = merge_reading(readings.get(key), result)
        checks = {key: {k: v for k, v in reading.items() if k != 'stdout'} for key, reading in readings.items()}
        diagnostics = [f"{key}: {r['error']}" for key, r in readings.items() if r['state'] != 'ok']

        def observation(key):
            if observations.get(key) is None:
                raise ValueError(f'{key}: no successful reading available')
            return deepcopy(observations[key])

        try:
            if group == 'compute':
                if not observations:
                    raise ValueError('No successful compute readings available')
                data = deepcopy(observations.get('nodes', dict(nodes=None, scheduler_update=None)))
                diagnostics.extend(data.pop('diagnostics', []))
                for key, field in QUEUE_FIELDS.items():
                    data[field] = deepcopy(observations.get(key))
                    if data[field] is not None:
                        diagnostics.extend(f'{key}: {msg}' for msg in data[field].get('diagnostics', []))
                for key, _ in commands:
                    if key not in readings:
                        diagnostics.append(f'{key}: no reading available')
            elif group == 'policy':
                data = normalize_policy(observation('partitions'), observation('qos'), observation('associations'), self.config['account'])
            elif group == 'beegfs':
                data = summarize_beegfs(observations, checks, self.config['capacity_thresholds'])
                diagnostics.extend(data.pop('diagnostics'))
            elif group == 'quotas':
                data = summarize_quotas(observations, self.config)
                data['members_1'] = deepcopy(observations.get('members_1'))
                data['members_2'] = deepcopy(observations.get('members_2'))
                data['project_hints'] = deepcopy(observations.get('project_hints'))
                diagnostics.extend(data.pop('diagnostics'))
            elif group == 'filesystems':
                data = summarize_filesystems(observations, self.config['locations'])
                diagnostics.extend(data.pop('diagnostics'))
            data['checks'] = checks
        except (ValueError, TypeError, KeyError) as exc:
            return dict(data=None, checks=checks, collection_state='error', diagnostics=[*diagnostics, str(exc)])
        return dict(data=data, collection_state='partial' if diagnostics else 'ok', diagnostics=list(dict.fromkeys(diagnostics)))
