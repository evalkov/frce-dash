"""BeeGFS 7.4 target, pool and ownership observations; no filesystem mutation."""

import csv
from copy import deepcopy
from decimal import Decimal
import io
import json
import re


def _ids(text: str) -> list[int]:
    if not re.fullmatch(r'[\d,\s]*', text):
        raise ValueError(f'Invalid target/group list: {text!r}')
    return [int(value) for value in re.findall(r'\d+', text)]


def parse_pools(text: str) -> list[dict]:
    lines = text.splitlines()
    if len(lines) < 2 or 'Pool ID' not in lines[0]:
        raise ValueError('Missing storage-pool table header')
    spans = [match.span() for match in re.finditer(r'=+', lines[1])]
    if len(spans) != 4:
        raise ValueError('Unexpected storage-pool columns')
    pools = []
    for line in lines[2:]:
        if not line.strip():
            continue
        identifier, name, targets, buddies = [line[a:b].strip() for a, b in spans]
        if identifier:
            if not identifier.isdigit() or any(p['id'] == int(identifier) for p in pools):
                raise ValueError('Invalid or duplicate pool ID')
            pools.append(dict(id=int(identifier), name=name, target_ids=[], buddy_group_ids=[]))
        elif not pools:
            raise ValueError('Pool continuation without a pool')
        elif name:
            pools[-1]['name'] += ' ' + name
        pools[-1]['target_ids'].extend(_ids(targets))
        pools[-1]['buddy_group_ids'].extend(_ids(buddies))
    if not pools:
        raise ValueError('No storage pools reported')
    targets = [target for pool in pools for target in pool['target_ids']]
    if len(targets) != len(set(targets)):
        raise ValueError('Duplicate target in pool membership')
    return sorted(pools, key=lambda pool: pool['id'])


def _bytes(value: str) -> str | None:
    if value.lower() in ('-', 'n/a', 'unknown'):
        return None
    match = re.fullmatch(r'(\d+(?:\.\d+)?)(B|KiB|MiB|GiB|TiB|PiB|EiB)', value)
    if not match:
        raise ValueError(f'Unrecognized capacity: {value}')
    multiplier = 1024 ** ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB', 'EiB'].index(match[2])
    return str(int((Decimal(match[1]) * multiplier).to_integral_value()))


def _percent(value: str) -> float | None:
    if value.lower() in ('-', 'n/a', 'unknown'):
        return None
    if not re.fullmatch(r'\d+(?:\.\d+)?%', value) or not 0 <= float(value[:-1]) <= 100:
        raise ValueError(f'Invalid percentage: {value}')
    return float(value[:-1])


def parse_targets(text: str, metadata: bool = False) -> list[dict]:
    lines = text.splitlines()
    if len(lines) < 2 or not lines[0].startswith('TargetID') or not lines[1].startswith('==='):
        raise ValueError('Missing target table header')
    targets, seen = [], set()
    for line in lines[2:]:
        if not line.strip():
            continue
        fields = line.split()
        if len(fields) != (10 if metadata else 11):
            raise ValueError(f'Malformed target row: {line[:140]}')
        identifier, reachability, consistency = fields[:3]
        pool = None if metadata else int(fields.pop(3))
        total, free, reported_percent, itotal, ifree, ipercent, node = fields[3:]
        identifier, node = int(identifier), int(node)
        if identifier in seen:
            raise ValueError(f'Duplicate target {identifier}')
        seen.add(identifier)
        total_bytes, free_bytes = _bytes(total), _bytes(free)
        if total_bytes is not None and free_bytes is not None and int(free_bytes) > int(total_bytes):
            raise ValueError(f'Target {identifier}: free capacity exceeds total')
        free_percent = 100 * int(free_bytes) / int(total_bytes) if total_bytes and int(total_bytes) and free_bytes is not None else None
        targets.append(dict(id=identifier, node_id=node, pool_id=pool, reachability=reachability,
                            consistency=consistency, total_bytes=total_bytes, free_bytes=free_bytes,
                            free_percent=free_percent, reported_free_percent=_percent(reported_percent),
                            inodes_total_reported=itotal, inodes_free_reported=ifree,
                            inode_free_percent=_percent(ipercent), approximate=True))
    return targets


def parse_nodes(text: str, reachable: bool = False) -> list[dict]:
    nodes = []
    for line in text.splitlines():
        if not line.strip():
            continue
        match = re.fullmatch(r'\s*(\S+) \[ID: (\d+)\]\s*', line)
        reach = re.fullmatch(r'\s*Reachable:\s*<(yes|no)>\s*', line)
        if match:
            nodes.append(dict(name=match[1], id=int(match[2]), reachable=None))
        elif reach and nodes and reachable:
            nodes[-1]['reachable'] = reach[1] == 'yes'
        else:
            raise ValueError(f'Unexpected node observation: {line[:120]}')
    if not nodes or len({n['id'] for n in nodes}) != len(nodes):
        raise ValueError('Missing or duplicate registered nodes')
    if reachable and any(n['reachable'] is None for n in nodes):
        raise ValueError('Node reachability was not reported')
    return nodes


def parse_mirrors(text: str) -> list[dict]:
    if not text.strip():
        return []
    lines = text.splitlines()
    if len(lines) < 2 or 'Group' not in lines[0] or 'Target' not in lines[0]:
        raise ValueError('Unexpected mirror-group table')
    groups = []
    for line in lines[2:]:
        if not line.strip():
            continue
        values = line.split()
        if len(values) != 3 or not all(v.isdigit() for v in values):
            raise ValueError('Invalid mirror-group row')
        groups.append(dict(id=int(values[0]), primary=int(values[1]), secondary=int(values[2])))
    if len({g['id'] for g in groups}) != len(groups):
        raise ValueError('Duplicate mirror group')
    return groups


def _integer(value: str) -> int:
    if not value.isdigit():
        raise ValueError(f'Expected a nonnegative integer, got {value!r}')
    return int(value)


def _limit(value: str) -> tuple[str, int | None]:
    if value.lower() == 'unlimited':
        return 'unlimited', None
    if value.lower() in ('', '-', 'unknown', 'n/a'):
        return 'unknown', None
    return 'finite', _integer(value)


def parse_quota(text: str, expected_names: list[str]) -> list[dict]:
    rows = list(csv.reader(io.StringIO(text)))
    if not rows or rows[0] != ['name', 'id', 'size', 'hard', 'files', 'hard']:
        raise ValueError('Unexpected quota CSV header')
    quotas = []
    for row in rows[1:]:
        if not row:
            continue
        if len(row) != 6:
            raise ValueError('Malformed quota CSV row')
        name, identifier, used, hard, chunks, chunk_hard = row
        used, chunks = _integer(used), _integer(chunks)
        kind, limit = _limit(hard)
        chunk_kind, chunk_limit = _limit(chunk_hard)
        quotas.append(dict(name=name, id=_integer(identifier), used_bytes=str(used), limit_kind=kind,
                           hard_bytes=str(limit) if limit is not None else None,
                           headroom_bytes=str(max(0, limit-used)) if limit is not None else None,
                           over_limit=limit is not None and used > limit,
                           used_chunks=str(chunks), chunk_limit_kind=chunk_kind,
                           hard_chunks=str(chunk_limit) if chunk_limit is not None else None,
                           chunk_headroom=str(max(0, chunk_limit-chunks)) if chunk_limit is not None else None,
                           over_chunk_limit=chunk_limit is not None and chunks > chunk_limit))
    if len({q['name'] for q in quotas}) != len(quotas) or len({q['id'] for q in quotas}) != len(quotas):
        raise ValueError('Duplicate/conflicting quota identity')
    if {q['name'] for q in quotas} != set(expected_names):
        raise ValueError('Quota response does not cover the requested accounts')
    return quotas


def capacity_pressure(free_percent: float | None, thresholds: dict) -> str:
    if free_percent is None:
        return 'unknown'
    if free_percent < thresholds['critical_free_percent']:
        return 'critical'
    if free_percent < thresholds['warning_free_percent']:
        return 'warning'
    return 'normal'


def normalize_beegfs(texts: dict, checks: dict, thresholds: dict) -> dict:
    diagnostics, parsed = [], {}
    parsers = dict(pools=parse_pools, storage_targets=parse_targets,
                   metadata_targets=lambda text: parse_targets(text, metadata=True),
                   metadata_nodes=parse_nodes, management=lambda text: parse_nodes(text, reachable=True),
                   mirrors=parse_mirrors, mount=json.loads)
    for name, parser in parsers.items():
        try:
            if texts.get(name) is None:
                raise ValueError('No successful observation')
            parsed[name] = parser(texts[name])
        except (ValueError, TypeError, KeyError) as exc:
            parsed[name] = None
            diagnostics.append(f'{name}: {exc}')
    return summarize_beegfs(parsed, checks, thresholds, diagnostics)


def summarize_beegfs(observations: dict, checks: dict, thresholds: dict, diagnostics=None) -> dict:
    diagnostics = list(diagnostics or [])
    names = ('pools', 'storage_targets', 'metadata_targets', 'metadata_nodes', 'management', 'mirrors', 'mount')
    parsed = {name: deepcopy(observations.get(name)) for name in names}
    for name in names:
        if parsed[name] is None or checks.get(name, {}).get('state') != 'ok':
            diagnostics.append(f'{name}: latest check is incomplete or failed')
    targets, metadata = parsed['storage_targets'] or [], parsed['metadata_targets'] or []
    faults, pressure = [], []
    for kind, rows in (('storage', targets), ('metadata', metadata)):
        for target in rows:
            if target['reachability'] != 'Online' or target['consistency'] != 'Good':
                faults.append(dict(kind=kind, target_id=target['id'], node_id=target['node_id'],
                                   message=f"{target['reachability']} / {target['consistency']}"))
            for metric, value in (('space', target['free_percent']), ('inodes', target['inode_free_percent'])):
                level = capacity_pressure(value, thresholds)
                if level in ('warning', 'critical'):
                    pressure.append(dict(kind=kind, target_id=target['id'], node_id=target['node_id'],
                                         pool_id=target['pool_id'], metric=metric, level=level, free_percent=value))
                elif level == 'unknown':
                    diagnostics.append(f"{kind} target {target['id']}: {metric} capacity unavailable")

    pools, expected_ids = [], set()
    mirror_targets = {g[key] for g in parsed['mirrors'] or [] for key in ('primary', 'secondary')}
    for pool in parsed['pools'] or []:
        expected = set(pool['target_ids'])
        expected_ids.update(expected)
        rows = [t for t in targets if t['pool_id'] == pool['id']]
        reported = {t['id'] for t in rows}
        missing, unexpected = sorted(expected - reported), sorted(reported - expected)
        complete = not missing and not unexpected and all(t['total_bytes'] is not None and t['free_bytes'] is not None for t in rows)
        if not complete:
            diagnostics.append(f"Pool {pool['id']}: incomplete capacity/membership ({len(reported)}/{len(expected)} targets)")
        total = sum(int(t['total_bytes'] or 0) for t in rows)
        free = sum(int(t['free_bytes'] or 0) for t in rows)
        mirrored = bool(pool['buddy_group_ids'] or expected & mirror_targets)
        mirrors_known = parsed['mirrors'] is not None and checks.get('mirrors', {}).get('state') == 'ok'
        sources_current = all(checks.get(key, {}).get('state') == 'ok' for key in ('pools', 'storage_targets'))
        usable = complete and sources_current and mirrors_known and not mirrored and all(t['reachability'] == 'Online' and t['consistency'] == 'Good' for t in rows)
        free_percent = 100 * free/total if complete and total else None
        pool.update(expected_count=len(expected), reported_count=len(reported), missing_target_ids=missing,
                    unexpected_target_ids=unexpected, complete=complete, approximate=True,
                    state='empty' if not expected and not reported else 'complete' if complete else 'partial',
                    total_bytes=str(total) if complete else None, free_bytes=str(free) if complete else None,
                    used_bytes=str(total-free) if complete else None,
                    reported_total_bytes=str(total), reported_free_bytes=str(free),
                    usable_free_bytes=str(free) if usable else None, free_percent=free_percent,
                    least_free_target=min(rows, key=lambda t: t['free_percent'] if t['free_percent'] is not None else -1) if rows else None,
                    capacity_scope='raw targets; mirroring present' if mirrored else 'reported target capacity' if mirrors_known else 'raw targets; mirroring unverified',
                    pressure=capacity_pressure(free_percent, thresholds))
        pools.append(pool)
    unassigned = {t['id'] for t in targets} - expected_ids
    if unassigned:
        diagnostics.append(f'Targets outside discovered pools: {sorted(unassigned)}')
    if mirror_targets - {t['id'] for t in targets}:
        diagnostics.append('Mirror groups reference targets absent from the target observation')
    expected_meta = {n['id'] for n in parsed['metadata_nodes'] or []}
    reported_meta = {t['node_id'] for t in metadata}
    missing_meta = sorted(expected_meta - reported_meta)
    if expected_meta != reported_meta:
        diagnostics.append('Metadata target coverage differs from registered metadata nodes')
    if not targets or not metadata:
        diagnostics.append('No storage or metadata target coverage')
    for node in parsed['management'] or []:
        if not node['reachable']:
            faults.append(dict(kind='management', node_id=node['id'], message=f"{node['name']}: unreachable"))
    mount = parsed['mount']
    if mount and (mount.get('state') != 'ok' or mount.get('filesystem_type') != 'beegfs' or not mount.get('readable') or not mount.get('searchable')):
        faults.append(dict(kind='mount', message=mount.get('error') or 'BeeGFS path could not be read/searched as expected'))
    return dict(pools=pools, targets=targets, metadata=metadata, metadata_nodes=parsed['metadata_nodes'], management=parsed['management'],
                mount=mount, mirror_groups=parsed['mirrors'], health='degraded' if faults else 'unknown' if diagnostics else 'healthy',
                faults=faults, pressure=pressure, diagnostics=diagnostics,
                storage_online_good=sum(t['reachability'] == 'Online' and t['consistency'] == 'Good' for t in targets),
                metadata_online_good=sum(t['reachability'] == 'Online' and t['consistency'] == 'Good' for t in metadata),
                expected_metadata_count=len(expected_meta) if parsed['metadata_nodes'] is not None else None,
                missing_metadata_nodes=missing_meta)


def configured_users(config: dict) -> list[str]:
    """Directly queried accounts, with the owner first and an optional service."""
    owner, service = config['account'], config['service_account']
    return [owner] if service == '' else [owner, service]


def normalize_quotas(texts: dict, config: dict) -> dict:
    observations, diagnostics = {}, []
    for key, value in texts.items():
        try:
            names = [config['lab_group']] if key.startswith('group_') else configured_users(config)
            observations[key] = parse_quota(value, names) if value is not None else None
        except (ValueError, TypeError) as exc:
            diagnostics.append(f'{key}: {exc}')
    return summarize_quotas(observations, config, diagnostics)


def summarize_quotas(observations: dict, config: dict, diagnostics=None) -> dict:
    pools, diagnostics = {}, list(diagnostics or [])
    for identifier in (1, 2):
        pool = dict(you=None, service=None, lab=None)
        for kind, names in (('users', configured_users(config)), ('group', [config['lab_group']])):
            if kind == 'group' and not config['lab_group']:
                continue
            key = f'{kind}_{identifier}'
            try:
                if observations.get(key) is None:
                    raise ValueError('No successful quota observation')
                quotas = {q['name']: deepcopy(q) for q in observations[key]}
                if set(quotas) != set(names):
                    raise ValueError('Quota observations do not match the configured accounts')
                if kind == 'users':
                    pool.update(you=quotas[config['account']], service=quotas.get(config['service_account']))
                else:
                    pool['lab'] = quotas[config['lab_group']]
                if any(q['limit_kind'] == 'unknown' or q['chunk_limit_kind'] == 'unknown' for q in quotas.values()):
                    diagnostics.append(f'{key}: a quota limit was not reported')
            except (ValueError, TypeError) as exc:
                diagnostics.append(f'{key}: {exc}')
        pools[str(identifier)] = pool
    return dict(pools=pools, diagnostics=diagnostics)
