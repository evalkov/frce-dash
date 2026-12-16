"""Daily Slurm summaries by Eastern completion date, without individual job records."""

from datetime import datetime
import re

from .efficiency import _cpu_seconds, add_efficiency, new_efficiency
from .lab_slurm import _response
from .planning import _add_balance, _attempts, _request
from .slurm import _ACTIVE_STATES, _absolute_path, _count, _job_folder
from .usage_history import EASTERN, FAILURE_STATES


_IGNORED = _ACTIVE_STATES | {'PENDING', 'CANCELLED', 'PREEMPTED', 'REQUEUED', 'REVOKED',
                            'REQUEUE_FED', 'REQUEUE_HOLD', 'RESV_DEL_HOLD', 'SPECIAL_EXIT',
                            'SIGNALING', 'STOPPED'}


def _completed(group, row, steps, span):
    # The available gpuutil counters do not establish an elapsed-time average.
    # Keep the same telemetry coverage and allocation totals as weekly planning.
    stats = group['efficiency']
    before = stats['cpu_jobs']
    add_efficiency(stats, row, steps)
    _add_balance(group, row, steps, span)
    if stats['cpu_jobs'] == before:
        return

    # Illustrative only. Retain ceil(1.25 * mean cores), with at least one
    # core per job. Integer microseconds avoid rounding an exact boundary up.
    elapsed = int(row['ElapsedRaw'])
    cpu_us = round(_cpu_seconds(row['TotalCPU']) * 1_000_000)
    denominator = 4 * elapsed * 1_000_000
    keep = max(1, (5 * cpu_us + denominator - 1) // denominator)
    group['cpu_review_seconds'] += max(0, int(row['AllocCPUS']) - keep) * elapsed


def daily_results(text, config, observed_at, start, end):
    """Count attempts ending in (start, end], attributing their entire run to that day."""
    if (not isinstance(observed_at, str) or type(start) is not int or type(end) is not int
            or start >= end):
        raise ValueError('Invalid efficiency observation interval')
    observed = datetime.fromisoformat(observed_at.replace('Z', '+00:00'))
    root = _absolute_path(config['beegfs_path'])
    if observed.utcoffset() is None or not root or root == '/':
        raise ValueError('Missing efficiency scope or observation time')
    until = int(observed.timestamp())
    members, _, raw = _response(text, config, history=True)
    groups = {}
    skipped = 0
    for row, steps in _attempts(raw, {member['name'] for member in members}):
        account = row['User']
        if account == config['service_account']:
            logs = dict(standard_output=row['StdOut'], standard_error=row['StdErr'])
            folder, _ = _job_folder(logs, _absolute_path(row['WorkDir']), root)
            if not folder:
                continue
        state = row['State'].partition(' ')[0]
        if state in _IGNORED:
            continue
        if state == 'OOM':
            state = 'OUT_OF_MEMORY'
        finish = _count(row['End'])
        if finish and not start < finish <= end:
            continue
        began = _count(row['Start'])
        # Failed launches can have an end but no start or allocation.
        if (not finish or finish > until or (began and began > finish)
                or (state == 'COMPLETED' and not began)
                or (state != 'COMPLETED' and state not in FAILURE_STATES)):
            skipped += 1
            continue

        date = datetime.fromtimestamp(finish, EASTERN).date().isoformat()
        partition = row['Partition']
        if not re.fullmatch(r'[\w.+-]{1,64}', partition):
            partition = 'unknown'
        model, gpus = _request(row)
        key = date, account, partition, model, gpus
        if key not in groups:
            groups[key] = dict(date=date, account=account, partition=partition, model=model, gpus=gpus,
                               efficiency=new_efficiency(), balance={}, cpu_review_seconds=0,
                               failed=0, timeouts=0, oom=0)
        group = groups[key]
        if state == 'COMPLETED':
            _completed(group, row, steps, finish-began)
        else:
            group['failed'] += 1
            group['timeouts'] += int(state == 'TIMEOUT')
            group['oom'] += int(state == 'OUT_OF_MEMORY')

    buckets = sorted(groups.values(), key=lambda group: group['date'])
    for group in buckets:
        group['balance'] = list(group['balance'].values())
    return dict(members=members, buckets=buckets, skipped=skipped)
