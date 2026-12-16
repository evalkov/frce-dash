"""Seven-day queue timings and comparable efficiency measurements for current accounts."""

from collections import Counter, defaultdict
from datetime import datetime
import re

from .efficiency import _fields, _kib, add_efficiency, new_efficiency
from .lab_slurm import _argv, _response
from .slurm import _absolute_path, _count, _job_counts, _job_folder


FIELDS = ('DBIndex,JobIDRaw,User,State,Partition,Submit,Eligible,Start,End,ElapsedRaw,'
          'AllocCPUS,AllocTRES,ReqTRES,TotalCPU,MaxRSS,TRESUsageInAve,TRESUsageInMax,'
          'NTasks,NNodes,NodeList,WorkDir,StdOut,StdErr').split(',')
WEEK = 7 * 86400


def planning_argv(config):
    # The regular three-month queries use -X. This shorter, independent query
    # needs step measurements, including batch MaxRSS and GPU accounting TRES.
    args = ['env', 'TZ=UTC', 'SLURM_TIME_FORMAT=%s', 'sacct', '-n', '-P', '-D',
            '-u', config['account'], '-S', 'now-7days', '-E', 'now', '--units=K',
            '-o', ','.join(FIELDS)]
    return _argv(config, args, include_owner=True)


def _attempts(raw, names):
    """Join by database attempt AND raw allocation ID. Step users can be blank."""
    parents, steps = {}, defaultdict(dict)
    for line in raw.splitlines():
        if not line.strip():
            continue
        values = line.split('|')
        if len(values) != len(FIELDS):
            raise ValueError('Invalid planning fields')
        record = dict(zip(FIELDS, values))
        db = record['DBIndex']
        job, dot, step = record['JobIDRaw'].partition('.')
        if not re.fullmatch(r'[0-9]{1,20}', db) or not re.fullmatch(r'[0-9]+(?:[_+][0-9]+)*', job):
            raise ValueError('Invalid planning identity')
        if dot:
            if not step or steps[db, job].setdefault(step, record) != record:
                raise ValueError('Conflicting step details')
        elif record['User'] not in names or parents.setdefault(db, record) != record:
            raise ValueError('Unexpected or conflicting allocation')
    for db, row in parents.items():
        matches = list(steps[db, row['JobIDRaw']].values())
        if any(step['User'] and step['User'] != row['User'] for step in matches):
            raise ValueError('Step owner differs from allocation')
        yield row, matches


def _request(row):
    cpus, gpus, models = _job_counts(row['ReqTRES'])
    if gpus is None or (cpus is None and not gpus):
        return 'unknown', None
    if gpus == 0:
        return 'cpu', 0
    if len(models) != 1:
        return 'mixed', gpus
    model = next(iter(models))
    return (model.lower() if re.fullmatch(r'[\w.+-]{1,64}', model) else 'unknown'), gpus


def _add_balance(group, row, steps, span):
    """Group complete single-node GPU shapes without storing attempt identities."""
    node = row['NodeList']
    if (not group['gpus'] or row['NNodes'] != '1' or not 1 <= len(node) <= 253
            or node.lower() in ('unknown', 'none', 'null', 'unassigned')
            or not re.search('[a-zA-Z]', node)
            or not all(re.fullmatch('[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}', part) for part in node.split('.'))):
        return
    request, allocation = _fields(row['ReqTRES']), _fields(row['AllocTRES'])
    if any(fields.get('node', '1') != '1' for fields in (request, allocation)):
        return
    cpus = _count(request.get('cpu', ''))
    allocated_cpus, allocated_gpus, _ = _job_counts(row['AllocTRES'])
    memory, allocated_memory = _kib(request.get('mem')), _kib(allocation.get('mem'))
    elapsed = _count(row['ElapsedRaw'])
    if (not all((cpus, memory, allocated_cpus, allocated_gpus, allocated_memory))
            or allocated_cpus != _count(row['AllocCPUS']) or elapsed is None or elapsed > span):
        return
    key = node, cpus, memory, allocated_cpus, allocated_gpus, allocated_memory
    profiles = group['balance']
    if key not in profiles:
        profiles[key] = dict(node=node, cpus=cpus, memory_bytes=str(memory*1024),
                             allocated_cpus=allocated_cpus, allocated_gpus=allocated_gpus,
                             allocated_memory_bytes=str(allocated_memory*1024),
                             jobs=0, elapsed_seconds=0, max_peak_kib=None, efficiency=new_efficiency())
    profile = profiles[key]
    profile['jobs'] += 1
    profile['elapsed_seconds'] += elapsed
    efficiency = profile['efficiency']
    before = efficiency['peak_kib']
    add_efficiency(efficiency, row, steps)
    # Only eligible single-task batch measurements increment this sum.
    peak = efficiency['peak_kib'] - before
    if peak:
        profile['max_peak_kib'] = max(profile['max_peak_kib'] or 0, peak)


def normalize_planning(text, config, observed_at):
    members, _, raw = _response(text, config, history=True)
    root = _absolute_path(config['beegfs_path'])
    observed = datetime.fromisoformat(observed_at.replace('Z', '+00:00'))
    if not root or root == '/' or observed.utcoffset() is None:
        raise ValueError('Missing planning scope or observation time')
    end = int(observed.timestamp())
    begin = end - WEEK
    groups = {}
    skipped = 0
    for row, steps in _attempts(raw, {m['name'] for m in members}):
        name = row['User']
        if name == config['service_account']:
            logs = dict(standard_output=row['StdOut'], standard_error=row['StdErr'])
            folder, _ = _job_folder(logs, _absolute_path(row['WorkDir']), root)
            if not folder:
                continue
        state = row['State'].partition(' ')[0]
        if state == 'PENDING':
            continue
        start, finish = _count(row['Start']), _count(row['End'])
        if state == 'COMPLETED' and (not start or not finish or not start <= finish <= end):
            skipped += 1
            continue
        # Cancellations before dispatch and planned starts have no allocation.
        started = (start and begin < start <= end and (_count(row['AllocCPUS']) or 0) > 0
                   and bool(row['AllocTRES']) and (not finish or finish >= start))
        completed = state == 'COMPLETED' and finish and begin < finish <= end
        if not started and not completed:
            continue
        partition = row['Partition']
        if not re.fullmatch(r'[\w.+-]{1,64}', partition):
            partition = 'unknown'
        model, gpus = _request(row)
        key = name, partition, model, gpus
        if key not in groups:
            groups[key] = dict(account=name, partition=partition, model=model, gpus=gpus,
                               started=0, waits=Counter(), submission_waits=Counter(),
                               efficiency=new_efficiency(), balance={})
        group = groups[key]
        if started:
            group['started'] += 1
            submit, eligible = _count(row['Submit']), _count(row['Eligible'])
            if submit and eligible and submit <= eligible <= start:
                group['waits'][start-eligible] += 1
                group['submission_waits'][start-submit] += 1
        if completed:
            add_efficiency(group['efficiency'], row, steps)
            _add_balance(group, row, steps, finish-start)
    # Histograms preserve exact percentiles for any selection without keeping
    # individual job IDs, submission times, directories or raw accounting data.
    for group in groups.values():
        group['balance'] = list(group['balance'].values())
        for field in ('waits', 'submission_waits'):
            group[field] = sorted([seconds, count] for seconds, count in group[field].items())
    return dict(observed_at=observed_at, members=members, buckets=list(groups.values()), skipped=skipped)
