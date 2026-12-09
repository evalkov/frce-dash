"""Slurm allocation accounting; node availability is independent of workload."""

from collections import Counter
import re


def number(value):
    if isinstance(value, dict):
        value = value.get('number') if value.get('set') and not value.get('infinite') else None
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else None


def tres_fields(value: str | None) -> dict:
    return dict(item.split('=', 1) for item in (value or '').split(',') if '=' in item)


def parse_gres(value: str | None) -> dict[str, int]:
    result = Counter()
    for match in re.finditer(r'(?:^|,)gpu(?::([^:,()]+))?:(\d+)', value or ''):
        if int(match[2]):
            result[match[1] or 'gpu'] += int(match[2])
    return dict(result)


def gpu_resources(tres: str | None, gres: str | None):
    fields = tres_fields(tres)
    if any(not value.isdigit() for key, value in fields.items() if key == 'gres/gpu' or key.startswith('gres/gpu:')):
        return None, {}
    typed = {key[len('gres/gpu:'):]: int(value) for key, value in fields.items()
             if key.startswith('gres/gpu:') and value.isdigit()}
    fallback = parse_gres(gres)
    models = typed or {key: value for key, value in fallback.items() if key != 'gpu'}
    generic = fields.get('gres/gpu')
    fallback_total = fallback.get('gpu', sum(fallback.values()))
    total = int(generic) if generic and generic.isdigit() else (fallback_total if fallback else sum(typed.values()))
    if tres is None and gres is None:
        return None, {}
    if not models and total:
        models = {'gpu': total}
    return total, models


def category(states: list[str], reason: str) -> str:
    flags = set(states)
    if 'MAINT' in flags or (flags & {'DRAIN', 'DOWN', 'DRAINED', 'DRAINING'}
                             and re.match(r'^maint(?:enance)?\b', reason.strip(), re.I)):
        return 'maintenance'
    if flags & {'DOWN', 'FAIL', 'FAILING', 'NO_RESPOND', 'NOT_RESPONDING'}:
        return 'down'
    if flags & {'DRAIN', 'DRAINED', 'DRAINING'}:
        return 'drained'
    if flags & {'RESERVED', 'PLANNED'}:
        return 'reserved'
    if flags - {'IDLE', 'MIXED', 'ALLOCATED'}:
        return 'unavailable'
    for state, label in [('ALLOCATED', 'allocated'), ('MIXED', 'mixed'), ('IDLE', 'idle')]:
        if state in flags:
            return label
    return 'unknown'


def resource(total, allocated, usable, effective=None, qualified=True) -> dict:
    if total is None or allocated is None or allocated > total:
        return dict(total=total, allocated=None, candidate=0, unavailable=0, unknown=total)
    remaining = total - allocated
    if not usable:
        return dict(total=total, allocated=allocated, candidate=0, unavailable=remaining, unknown=0)
    if not qualified:
        return dict(total=total, allocated=allocated, candidate=0, unavailable=0, unknown=remaining)
    candidate = remaining if effective is None else max(0, min(total, effective) - allocated)
    return dict(total=total, allocated=allocated, candidate=candidate,
                unavailable=remaining - candidate, unknown=0)


def payload_rows(payload: dict, key: str) -> list:
    if not isinstance(payload, dict) or payload.get('errors') or not isinstance(payload.get(key), list):
        raise ValueError(f'Slurm did not return a valid {key} snapshot')
    return payload[key]


def normalize_nodes(payload: dict) -> dict:
    rows = payload_rows(payload, 'nodes')
    nodes, seen, diagnostics = [], {}, []
    for raw in rows:
        name = raw.get('name')
        if not name:
            raise ValueError('Node is missing its name')
        if name in seen:
            if raw != seen[name]:
                raise ValueError(f'Conflicting repeated node: {name}')
            diagnostics.append(f'Duplicate node {name} counted once')
            continue
        seen[name] = raw
        states = raw.get('state')
        if not isinstance(states, list):
            raise ValueError(f'Unrecognized state format for {name}')
        reason = raw.get('reason') or ''
        state = category(states, reason)
        usable = state in ('idle', 'mixed')
        cpus, allocated = number(raw.get('cpus')), number(raw.get('alloc_cpus'))
        effective = number(raw.get('effective_cpus'))
        memory, memory_allocated = number(raw.get('real_memory')), number(raw.get('alloc_memory'))
        memory_known = memory is not None and memory_allocated is not None and memory_allocated <= memory
        memory_free = memory - memory_allocated if memory_known else None
        issues = []
        cpu_known = cpus is not None and allocated is not None and allocated <= cpus
        effective_known = effective is not None and cpus is not None and effective <= cpus
        if not cpu_known:
            issues.append('CPU allocation is missing or inconsistent')
        if not effective_known:
            issues.append('Effective CPU capacity is missing or inconsistent')
        if not memory_known:
            issues.append('Scheduler memory availability is missing or inconsistent')
        cpu = resource(cpus, allocated, usable and (memory_free is None or memory_free > 0),
                       effective, qualified=effective_known and memory_known)
        total, models = gpu_resources(raw.get('tres'), raw.get('gres'))
        used, used_models = gpu_resources(raw.get('tres_used'), raw.get('gres_used'))
        models_consistent = total is not None and (not models or sum(models.values()) == total)
        if not models_consistent:
            models = {'unknown': total} if total else {}
        if used_models.get('gpu') is not None and len(models) == 1:
            used_models = {next(iter(models)): used_models['gpu']}
        if set(models) == {'gpu'} and used is not None:
            used_models = {'gpu': used}
        counts_consistent = (used is not None and total is not None and used <= total and
                             sum(used_models.values()) == used and
                             all(model == 'gpu' or model in models for model in used_models) and
                             all(model == 'gpu' or value <= models.get(model, 0) for model, value in used_models.items()))
        if not models_consistent or not counts_consistent:
            issues.append('GPU allocation is missing or inconsistent')
            used = None
        model_allocation_known = not ('gpu' in used_models and len(models) > 1)
        if not model_allocation_known:
            issues.append('GPU allocation by model is unknown')
        cpu_remaining = max(0, effective-allocated) if cpu_known and effective_known else None
        gpu_usable = usable and (cpu_remaining is None or cpu_remaining > 0) and (memory_free is None or memory_free > 0)
        qualified = cpu_known and effective_known and memory_known and model_allocation_known
        drained = parse_gres(raw.get('gres_drained'))
        if drained:
            gpu_usable = False
            issues.append('Some GPU resources are drained; unused GPUs conservatively excluded')
        gpu = resource(total, used, gpu_usable, qualified=qualified)
        per_model = []
        for model, count in sorted(models.items()):
            model_used = used_models.get(model, 0)
            if used is None or ('gpu' in used_models and len(models) > 1):
                model_used = None
            per_model.append(dict(model=model, **resource(count, model_used, gpu_usable, qualified=qualified)))
        nodes.append(dict(name=name, partitions=raw.get('partitions') or [], state=states, reason=reason,
                          category=state, gpu_capable=total > 0 if total is not None else None,
                          cpu=cpu, gpu=gpu, gpus=per_model,
                          memory_total_bytes=str(memory * 1024**2) if memory is not None else None,
                          memory_allocated_bytes=str(memory_allocated * 1024**2) if memory_allocated is not None else None,
                          diagnostics=issues))
    if not nodes:
        raise ValueError('Slurm returned no nodes; inventory cannot be verified')
    diagnostics.extend(f"{n['name']}: {issue}" for n in nodes for issue in n['diagnostics'])
    return dict(nodes=nodes, diagnostics=diagnostics, scheduler_update=payload.get('last_update'))


def normalize_jobs(payload: dict) -> dict:
    jobs = payload_rows(payload, 'jobs')
    cpus, gpus, running, pending, unknown = 0, 0, 0, 0, False
    models, allocations, seen = Counter(), [], set()
    for job in jobs:
        identity = (job.get('job_id'), str(job.get('array_task_id')))
        if identity in seen:
            continue
        seen.add(identity)
        state = job.get('job_state') or []
        state = [state] if isinstance(state, str) else state
        if 'PENDING' in state:
            pending += 1
            continue
        if not set(state) & {'RUNNING', 'COMPLETING', 'CONFIGURING', 'SUSPENDED', 'RESIZING', 'STAGE_OUT'}:
            continue
        running += 1
        tres = job.get('tres_alloc_str')
        if not tres:
            unknown = True
            continue
        fields = tres_fields(tres)
        if not fields.get('cpu', '').isdigit():
            unknown = True
            continue
        count, typed = gpu_resources(tres, '')
        cpus += int(fields['cpu'])
        gpus += count
        models.update(typed)
        allocations.append(dict(id=job.get('job_id'), state=state, partition=job.get('partition'),
                                qos=job.get('qos'), cpus=int(fields['cpu']), gpus=count))
    return dict(cpus=None if unknown else cpus, gpus=None if unknown else gpus, gpu_types=dict(models),
                running_records=running, pending_records=pending, allocations=allocations,
                diagnostics=['Some allocated job resources are unknown'] if unknown else [])


def normalize_policy(partitions: dict, qos_text: str, associations_text: str, account: str) -> dict:
    associations, qos, result = [], {}, []
    for line in associations_text.splitlines():
        fields = line.split('|')
        if len(fields) < 7:
            raise ValueError('Unexpected association output')
        associations.append(dict(cluster=fields[0], account=fields[1], partition=fields[2],
                                 qos=fields[3], default_qos=fields[4], group_tres=fields[5], max_tres=fields[6]))
    own_accounts = {row['account'] for row in associations}
    for line in qos_text.splitlines():
        fields = line.split('|')
        if len(fields) < 4:
            raise ValueError('Unexpected QoS output')
        tres = tres_fields(fields[1])
        gpu_total, types = gpu_resources(fields[1], '')
        qos[fields[0]] = dict(cpu_limit=int(tres['cpu']) if tres.get('cpu', '').isdigit() else None,
                             gpu_limit=gpu_total if 'gres/gpu' in tres else None,
                             gpu_types=types, flags=fields[3], raw_limits=fields[1])
    for row in payload_rows(partitions, 'partitions'):
        acl = row.get('accounts') or {}
        allowed = set(filter(None, (acl.get('allowed') or '').split(',')))
        denied = set(filter(None, (acl.get('deny') or '').split(',')))
        if any(value.upper() == 'ALL' for value in allowed):
            allowed = set()
        access = 'visible ACL permits' if own_accounts else 'unknown'
        if (allowed and not own_accounts & allowed) or own_accounts & denied or any(value.upper() == 'ALL' for value in denied):
            access = 'restricted' if own_accounts else 'unknown'
        if (row.get('groups') or {}).get('allowed'):
            access = 'group eligibility unknown' if access != 'restricted' else access
        result.append(dict(name=row['name'], state=(row.get('partition') or {}).get('state', []),
                           access=access, qos=(row.get('qos') or {}).get('assigned'),
                           configured_nodes=(row.get('nodes') or {}).get('total')))
    return dict(partitions=result, qos=qos, associations=associations, account=account)
