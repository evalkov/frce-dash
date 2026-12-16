"""Slurm allocation accounting; node availability is independent of workload."""

from collections import Counter
import posixpath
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
        # The node's OS reading is separate from Slurm's scheduling budget.
        reported_free = number(raw.get('free_mem'))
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
                          memory_free_bytes=str(reported_free * 1024**2) if reported_free is not None else None,
                          memory_allocated_bytes=str(memory_allocated * 1024**2) if memory_allocated is not None else None,
                          diagnostics=issues))
    if not nodes:
        raise ValueError('Slurm returned no nodes; inventory cannot be verified')
    diagnostics.extend(f"{n['name']}: {issue}" for n in nodes for issue in n['diagnostics'])
    return dict(nodes=nodes, diagnostics=diagnostics, scheduler_update=payload.get('last_update'))


_ACTIVE_STATES = {'RUNNING', 'COMPLETING', 'CONFIGURING', 'SUSPENDED', 'RESIZING', 'STAGE_OUT'}


def _text(value):
    return value if isinstance(value, str) and value.strip() else None


def _absolute_path(value):
    if (not isinstance(value, str) or not value.startswith('/') or value.startswith('//')
            or not value.isprintable() or '..' in value.split('/')):
        return None
    return posixpath.normpath(value)


def _job_folder(job, workdir, lab_root):
    if lab_root is None:
        return (workdir, 'workdir') if workdir else (None, None)
    # The CryoSPARC master's working directory is often shared by many labs.
    # Use the directory of a scheduler-provided log when it identifies a project.
    for source in ('output', 'error', 'workdir'):
        if source == 'workdir':
            folder = workdir
        else:
            log = _absolute_path(job.get('standard_' + source))
            folder = posixpath.dirname(log) if log else None
        if folder and (folder == lab_root or folder.startswith(lab_root + '/')):
            return folder, source
    return None, None


def _count(value):
    if re.fullmatch('[0-9]{1,10}', value):
        parsed = int(value)
        if parsed < 2**32-2:
            return parsed
    return None


def _job_counts(tres):
    if not _text(tres):
        return None, None, {}
    fields = tres_fields(tres)
    if len(fields) != tres.count(',') + 1:
        # A malformed or repeated field would silently disappear in the dict.
        return None, None, {}
    cpus = _count(fields.get('cpu', ''))
    if any(_count(value) is None for key, value in fields.items()
           if key == 'gres/gpu' or key.startswith('gres/gpu:')):
        return cpus, None, {}
    total, models = gpu_resources(tres, '')
    if sum(models.values()) != total or '' in models:
        return cpus, None, {}
    return cpus, total, models


def _job_time(value):
    parsed = number(value)
    # Slurm's NO_VAL/INFINITE sentinels are not observation times.
    if not parsed or parsed in (2**32-2, 2**32-1, 2**64-2, 2**64-1) or parsed > 2**53-1:
        return None
    return parsed


def _tres_resources(tres):
    """Read total RAM and nodes from one TRES string, without per-CPU guesses."""
    if not _text(tres):
        return None, None
    fields = tres_fields(tres)
    if len(fields) != tres.count(',') + 1:
        return None, None
    nodes = _count(fields.get('node', '')) or None
    # Slurm TRES memory is MiB without a suffix. K/M/G/T/P/E are binary units.
    value = re.fullmatch(r'([0-9]{1,20})(?:\.([0-9]{1,6}))?([KMGTPE]?)', fields.get('mem', ''), re.I)
    memory = None
    if value:
        fraction = value[2] or ''
        denominator = 10**len(fraction)
        amount = int(value[1] + fraction)
        power = 'KMGTPE'.index(value[3].upper()) + 1 if value[3] else 2
        numerator = amount * 1024**power
        # Zero may mean all node memory. Do not turn it into a finite zero request.
        if numerator and numerator % denominator == 0:
            memory = str(numerator // denominator)
    return memory, nodes


def _hosts_match(hostlist, names):
    if not hostlist:
        return True
    if '[' not in hostlist:
        return hostlist.split(',') == names
    # Check simple Slurm ranges against explicit per-node records. Do not
    # assign indices by expanding a hostlist without those records.
    group = re.fullmatch(r'([\w.-]*)\[([0-9,-]+)\]([\w.-]*)', hostlist)
    if not group:
        return False
    numbers = _indices(group[2], len(names))
    width = len(re.split('[,-]', group[2])[0])
    return [group[1] + str(n).zfill(width) + group[3] for n in numbers] == names


def _detail_nodes(job, length):
    """Pair each GRES detail with its node only when the allocation agrees."""
    hostlist = _text(job.get('nodes'))
    counts = (number(job.get('node_count')), _count(tres_fields(job['tres_alloc_str']).get('node', '')))
    if any(n is not None and n != length for n in counts):
        return []
    resources = job.get('job_resources')
    nodes = resources.get('nodes') if isinstance(resources, dict) else None
    allocation = nodes.get('allocation') if isinstance(nodes, dict) else None
    if isinstance(allocation, list) and allocation:
        names = [_text(n.get('name')) for n in allocation if isinstance(n, dict)]
        if len(names) != length or len(set(names)) != length:
            return []
        if not all(re.fullmatch(r'[\w.-]+', name or '') for name in names) or not _hosts_match(hostlist, names):
            return []
        return names
    if length == 1 and (hostlist is None or re.fullmatch(r'[\w.-]+', hostlist)):
        return [hostlist]
    return []


def _indices(text, count):
    """Bound expansion and reject duplicate, malformed, or inconsistent IDX data."""
    indices = []
    for part in text.split(','):
        span = re.fullmatch(r'([0-9]{1,5})(?:-([0-9]{1,5}))?', part)
        if not span:
            return []
        start, end = int(span[1]), int(span[2] or span[1])
        if end < start or end-start+1 > count-len(indices):
            return []
        indices.extend(range(start, end+1))
    return indices if len(indices) == len(set(indices)) == count else []


def _job_devices(job, count, models):
    details = job.get('gres_detail')
    if isinstance(details, str):
        details = [details]
    if not count or not isinstance(details, list) or not details:
        return [], models
    nodes = _detail_nodes(job, len(details))
    if not nodes:
        return [], models
    default = next(iter(models)) if len(models) == 1 else 'gpu'
    devices, totals = [], Counter()
    for node, detail in zip(nodes, details):
        if not _text(detail):
            return [], models
        seen = set()
        for token in re.split(r',\s*(?=gpu:)', detail):
            match = re.fullmatch(r'gpu(?::([\w.+-]+))?:([0-9]{1,5})\(IDX:([0-9,-]+)\)', token.strip())
            if not match or int(match[2]) > min(4096, count):
                return [], models
            model = match[1] or default
            indices = _indices(match[3], int(match[2]))
            if not indices or seen.intersection(indices):
                return [], models
            seen.update(indices)
            totals[model] += len(indices)
            devices.append(dict(node=node, model=model, indices=indices))
    # Keep allocated TRES authoritative when detail is incomplete or disagrees.
    if sum(totals.values()) != count or ('gpu' not in models and totals != models):
        return [], models
    return devices, dict(totals)


def normalize_jobs(payload: dict, account=None, lab_root=None) -> dict:
    jobs = payload_rows(payload, 'jobs')
    if lab_root is not None:
        lab_root = _absolute_path(lab_root)
        if not lab_root or lab_root == '/':
            raise ValueError('Expected an absolute lab directory')
    cpus = gpus = running = pending = excluded = 0
    models, allocations, seen, rows = Counter(), [], set(), []
    for job in jobs:
        if not isinstance(job, dict) or (account is not None and job.get('user_name') != account):
            continue
        states = job.get('job_state')
        if isinstance(states, str):
            states = [states]
        if not isinstance(states, list):
            continue
        waiting = 'PENDING' in states
        state = 'PENDING' if waiting else next((s for s in states if isinstance(s, str) and s in _ACTIVE_STATES), None)
        if not state:
            continue
        job_id = number(job.get('job_id'))
        task = number(job.get('array_task_id'))
        if task is not None and task >= 2**32-2:
            task = None
        task_string = _text(job.get('array_task_string'))
        identity = (job_id, task, task_string)
        if job_id is not None:
            if identity in seen:
                continue
            seen.add(identity)
        workdir = _absolute_path(job.get('current_working_directory'))
        folder, source = _job_folder(job, workdir, lab_root)
        if lab_root and not folder:
            excluded += 1
            continue
        request = job.get('tres_req_str')
        requested_cpu, requested_gpu, requested_types = _job_counts(request)
        requested_memory, requested_nodes = _tres_resources(request)
        allocation = None if waiting else job.get('tres_alloc_str')
        cpu, gpu, types = (requested_cpu, requested_gpu, requested_types) if waiting else _job_counts(allocation)
        allocated_memory, _ = _tres_resources(allocation)
        devices, types = ([], types) if waiting else _job_devices(job, gpu, types)
        partition = _text(job.get('partition'))
        rows.append(dict(id=job_id, name=_text(job.get('name')), state=state, pending=waiting,
                         partition=partition, cpus=cpu, gpus=gpu, gpu_types=types, devices=devices,
                         nodes=None if waiting else _text(job.get('nodes')), folder=folder,
                         folder_source=source, workdir=workdir, reason=_text(job.get('state_reason')),
                         start_time=None if waiting else number(job.get('start_time')) or None,
                         submit_time=_job_time(job.get('submit_time')), eligible_time=_job_time(job.get('eligible_time')),
                         requested_cpus=requested_cpu, requested_gpus=requested_gpu, requested_gpu_types=requested_types,
                         requested_memory_bytes=requested_memory, requested_nodes=requested_nodes,
                         allocated_memory_bytes=allocated_memory,
                         array_job_id=number(job.get('array_job_id')) or None,
                         array_task_id=task, array_task_string=task_string))
        if waiting:
            pending += 1
            continue
        running += 1
        if cpu is None or gpu is None:
            continue
        cpus += cpu
        gpus += gpu
        models.update(types)
        allocations.append(dict(id=job_id, state=states, partition=partition,
                                qos=_text(job.get('qos')), cpus=cpu, gpus=gpu))
    unknown = len(allocations) != running
    return dict(account=account, rows=rows, excluded_records=excluded,
                cpus=None if unknown else cpus, gpus=None if unknown else gpus, gpu_types=dict(models),
                running_records=running, pending_records=pending, allocations=allocations,
                diagnostics=['Some allocated job resources are unknown'] if unknown else [])


def _qos_resource_limits(text):
    limits = {}
    for item in text.split(','):
        key, separator, value = item.partition('=')
        resource = key.strip()
        if resource not in ('cpu', 'gres/gpu') and not resource.startswith('gres/gpu:'):
            continue
        if (not separator or resource != key or key in limits or
                (key.startswith('gres/gpu:') and not re.fullmatch(r'[A-Za-z0-9_.+-]{1,64}', key[9:]))):
            raise ValueError('Malformed or repeated CPU/GPU QoS limit')
        if value == '':
            limits[key] = None
        elif re.fullmatch(r'[0-9]{1,16}', value) and int(value) <= 2**53-1:
            limits[key] = int(value)
        else:
            raise ValueError('Invalid CPU/GPU QoS limit')
    types = {key[9:]: value for key, value in limits.items()
             if key.startswith('gres/gpu:') and value is not None}
    gpu = limits.get('gres/gpu')
    if not types and gpu:
        types = {'gpu': gpu}
    # Model caps need not sum to the overall cap. They are independent limits.
    return dict(cpu_limit=limits.get('cpu'), gpu_limit=gpu, gpu_types=types)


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
        limits = _qos_resource_limits(fields[1])
        previous = qos.get(fields[0])
        if previous and any(previous[key] != value for key, value in limits.items()):
            raise ValueError('Conflicting CPU/GPU limits for the same QoS')
        qos[fields[0]] = dict(**limits, flags=fields[3], raw_limits=fields[1])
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
