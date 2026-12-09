"""Connect the fixed read-only probes to their domain parsers."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import json
import threading
import time

from .collector import collect_ssh, merge_reading
from .slurm import normalize_nodes, normalize_jobs, normalize_policy, payload_rows
from .beegfs import (parse_pools, parse_targets, parse_nodes, parse_mirrors, parse_quota,
                     normalize_beegfs, normalize_quotas)
from .filesystems import probe_argv, parse_filesystem, normalize_filesystems


class Sources:
    def __init__(self, config):
        self.config = config
        self.readings = {}
        self.host_slots = threading.BoundedSemaphore(2)

    def commands(self, group):
        account = self.config['account']
        if group == 'compute':
            return [('nodes', ['scontrol', '--json', 'show', 'nodes']),
                    ('jobs', ['squeue', '--json', f'--user={account}'])]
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
                ('mount', probe_argv(self.config['beegfs_path'], account, quota=False))]
        if group == 'quotas':
            commands = []
            for pool in (1, 2):
                prefix = base + ['--getquota', f'--storagepoolid={pool}']
                commands.extend([(f'users_{pool}', prefix + ['--uid', '--list', f"{account},{self.config['service_account']}", '--csv']),
                                 (f'group_{pool}', prefix + ['--gid', self.config['lab_group'], '--csv'])])
            return commands
        raise ValueError('Unknown collector')

    def _fetch(self, group, commands):
        deadline = time.monotonic() + 28
        default = self.config['hosts']['compute' if group in ('compute', 'policy') else 'storage']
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

    def _validate(self, group, key, text):
        if group == 'compute':
            (normalize_nodes if key == 'nodes' else normalize_jobs)(json.loads(text))
        elif group == 'policy':
            if key == 'partitions':
                payload_rows(json.loads(text), 'partitions')
            elif key == 'qos':
                normalize_policy({'partitions': []}, text, '', self.config['account'])
            else:
                normalize_policy({'partitions': []}, '', text, self.config['account'])
        elif group == 'beegfs':
            parsers = dict(pools=parse_pools, storage_targets=parse_targets,
                           metadata_targets=lambda value: parse_targets(value, metadata=True),
                           metadata_nodes=parse_nodes, management=lambda value: parse_nodes(value, reachable=True),
                           mirrors=parse_mirrors, mount=parse_filesystem)
            parsers[key](text)
        elif group == 'quotas':
            names = [self.config['lab_group']] if key.startswith('group_') else [self.config['account'], self.config['service_account']]
            parse_quota(text, names)
        elif group == 'filesystems':
            parse_filesystem(text)

    def __call__(self, group):
        commands = self.commands(group)
        fresh = self._fetch(group, commands)
        readings = self.readings.setdefault(group, {})
        for key, result in fresh.items():
            result = dict(result)
            if (group == 'beegfs' and key == 'mirrors' and result['exit_code'] == 0 and
                    not result['stdout'].strip() and result['stderr'].strip() == 'No mirror buddy groups defined.'):
                result.update(stderr='', notes=['No mirror buddy groups defined.'])
            if result['exit_code'] == 0 and not result['stderr'].strip() and not result['timed_out']:
                try:
                    self._validate(group, key, result['stdout'])
                except (ValueError, TypeError, KeyError, AttributeError) as exc:
                    result.update(exit_code=1, stderr=f'Invalid {key} response: {exc}')
            readings[key] = merge_reading(readings.get(key), result)
        checks = {key: {k: v for k, v in reading.items() if k != 'stdout'} for key, reading in readings.items()}
        diagnostics = [f"{key}: {r['error']}" for key, r in readings.items() if r['state'] != 'ok']

        def text(key):
            if readings[key]['stdout'] is None:
                raise ValueError(f'{key}: no successful reading available')
            return readings[key]['stdout']

        try:
            if group == 'compute':
                data = normalize_nodes(json.loads(text('nodes')))
                diagnostics.extend(data.pop('diagnostics', []))
                try:
                    data['own'] = normalize_jobs(json.loads(text('jobs')))
                    diagnostics.extend(data['own']['diagnostics'])
                except (ValueError, TypeError, KeyError) as exc:
                    data['own'] = None
                    diagnostics.append(str(exc))
            elif group == 'policy':
                data = normalize_policy(json.loads(text('partitions')), text('qos'), text('associations'), self.config['account'])
            elif group == 'beegfs':
                data = normalize_beegfs({key: reading['stdout'] for key, reading in readings.items()}, checks, self.config['capacity_thresholds'])
                diagnostics.extend(data.pop('diagnostics'))
            elif group == 'quotas':
                data = normalize_quotas({key: reading['stdout'] for key, reading in readings.items()}, self.config)
                diagnostics.extend(data.pop('diagnostics'))
            elif group == 'filesystems':
                data = normalize_filesystems({key: reading['stdout'] for key, reading in readings.items()}, self.config['locations'])
                diagnostics.extend(data.pop('diagnostics'))
            data['checks'] = checks
        except (ValueError, TypeError, KeyError) as exc:
            return dict(data=None, collection_state='error', diagnostics=[*diagnostics, str(exc)])
        return dict(data=data, collection_state='partial' if diagnostics else 'ok', diagnostics=list(dict.fromkeys(diagnostics)))
