"""Aggregate comparable sacct measurements without retaining job or step records."""

import re

from .slurm import _count, _job_counts, _text, tres_fields


def new_efficiency():
    return dict(completed=0, cpu_jobs=0, cpu_seconds=0, cpu_allocated_seconds=0,
                memory_jobs=0, peak_kib=0, memory_allocated_kib=0,
                gpu_jobs=0, gpu_telemetry_jobs=0, gpu_seconds=0)


def _cpu_seconds(text):
    # Slurm prints [days-]hours:minutes:seconds or minutes:seconds.fraction.
    match = re.fullmatch(r'(?:(?:([0-9]{1,6})-)?([0-9]{1,4}):)?([0-5]?[0-9]):([0-5][0-9])(?:\.([0-9]{1,6}))?',
                         _text(text) or '')
    if not match:
        return None
    days, hours, minutes, seconds, fraction = match.groups()
    if days and int(hours) >= 24:
        return None
    whole = (int(days or 0)*24 + int(hours or 0))*3600 + int(minutes)*60 + int(seconds)
    return whole + int((fraction or '').ljust(6, '0'))/1000000


def _fields(text):
    text = _text(text) or ''
    fields = tres_fields(text)
    return fields if len(fields) == text.count(',') + 1 else {}


def _kib(text):
    # The probe requests --units=K. Do not reinterpret bare or rounded figures.
    match = re.fullmatch(r'([0-9]{1,15})(?:\.0+)?K', _text(text) or '')
    return int(match[1]) if match else None


def _memory_limit(row):
    fields = _fields(row.get('AllocTRES'))
    if row.get('NNodes') == '1' and fields.get('node', '1') == '1':
        return _kib(fields.get('mem'))
    return None


def _has_gpu_counter(row):
    for field in ('TRESUsageInAve', 'TRESUsageInMax'):
        value = _fields(row.get(field)).get('gres/gpuutil', '')
        if re.fullmatch(r'[0-9]{1,8}(?:\.[0-9]{1,6})?', value):
            return True
    return False


def add_efficiency(bucket, allocation, steps):
    """Accumulate one distinct completed attempt and its associated sacct steps.

    TotalCPU is already job-wide. MaxRSS is a per-task high-water mark, so
    only a sole, single-task batch step provides a comparable memory proxy.
    GPU counters indicate reporting coverage, never a utilization percentage.
    """
    if allocation.get('State', '').partition(' ')[0] != 'COMPLETED':
        return
    bucket['completed'] += 1
    elapsed = _count(_text(allocation.get('ElapsedRaw')) or '')
    start, end = (_count(_text(allocation.get(key)) or '') for key in ('Start', 'End'))
    if elapsed is not None and start and end and elapsed > end-start:
        elapsed = None
    cpus = _count(_text(allocation.get('AllocCPUS')) or '')
    tres = allocation.get('AllocTRES')
    allocated, gpus, _ = _job_counts(tres)
    cpu = _cpu_seconds(allocation.get('TotalCPU'))
    # Zero TotalCPU can be a placeholder even when the job ran for hours.
    if elapsed and cpus and (not tres or allocated == cpus) and cpu and cpu <= elapsed*cpus:
        bucket['cpu_jobs'] += 1
        bucket['cpu_seconds'] = round(bucket['cpu_seconds'] + cpu, 6)
        bucket['cpu_allocated_seconds'] += elapsed*cpus

    prefix = allocation['JobIDRaw'] + '.'
    work = [s for s in steps if s.get('DBIndex') == allocation['DBIndex']
            and s.get('User') in ('', None, allocation.get('User'))
            and s['JobIDRaw'].startswith(prefix) and s['JobIDRaw'] != prefix+'extern']
    if gpus and elapsed is not None:
        bucket['gpu_jobs'] += 1
        bucket['gpu_seconds'] += elapsed*gpus
        if _has_gpu_counter(allocation) or any(_has_gpu_counter(s) for s in work):
            bucket['gpu_telemetry_jobs'] += 1

    if len(work) == 1:
        batch = work[0]
        if (batch['JobIDRaw'] == prefix+'batch' and batch.get('NTasks') == '1'
                and batch.get('State') == 'COMPLETED'):
            peak, limit = _kib(batch.get('MaxRSS')), _memory_limit(batch)
            if peak and limit and peak <= limit and limit == _memory_limit(allocation):
                bucket['memory_jobs'] += 1
                bucket['peak_kib'] += peak
                bucket['memory_allocated_kib'] += limit
