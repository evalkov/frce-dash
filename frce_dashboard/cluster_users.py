"""Summarize the full queue on the scheduler host. Only aggregates leave it."""

from collections import Counter
import inspect
import json
import re

from .slurm import _count, _job_counts, _text, gpu_resources, parse_gres, payload_rows, tres_fields


def _validate(report):
    def count(n):
        return type(n) is int and 0 <= n < 2**53

    def label(value):
        return isinstance(value, str) and re.fullmatch(r'[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,127}', value)

    if (not isinstance(report, dict) or set(report) != {'rows', 'other_records'} or
            not count(report['other_records']) or not isinstance(report['rows'], list)
            or len(report['rows']) > 20000):
        raise ValueError('Invalid cluster queue report')
    records = report['other_records']
    seen = set()
    keys = {'user', 'partition', 'running', 'pending', 'cpus', 'gpus', 'models', 'pending_cpus', 'pending_gpus'}
    for row in report['rows']:
        if not isinstance(row, dict) or set(row) != keys:
            raise ValueError('Invalid cluster queue row')
        user, partition = row['user'], row['partition']
        if (not label(user) or not isinstance(partition, str) or len(partition) > 1024
                or not all(label(p) for p in partition.split(',')) or (user, partition) in seen):
            raise ValueError('Invalid cluster queue grouping')
        seen.add((user, partition))
        for state, prefix in (('running', ''), ('pending', 'pending_')):
            if not count(row[state]):
                raise ValueError('Invalid queue record count')
            records += row[state]
            for name in ('cpus', 'gpus'):
                n = row[prefix + name]
                if not (count(n) or n is None) or (not row[state] and n != 0):
                    raise ValueError('Invalid resource total')
        models = row['models']
        if (not (row['running'] or row['pending']) or not isinstance(models, dict)
                or any(not label(k) or not count(v) or not v for k, v in models.items())
                or sum(models.values()) != (row['gpus'] or 0)):
            raise ValueError('Inconsistent queue totals')
    if records > 200000:
        raise ValueError('Cluster queue exceeds the record limit')
    return report


def _aggregate(payload):
    jobs = payload_rows(payload, 'jobs')
    if len(jobs) > 200000:
        raise ValueError('Queue too large')
    groups = {}
    other = 0
    for job in jobs:
        states = job['job_state']
        if isinstance(states, str):
            states = [states]
        if not isinstance(states, list) or not states or not all(_text(s) for s in states):
            raise ValueError('Missing job state')
        pending = 'PENDING' in states
        if pending and 'RUNNING' in states:
            raise ValueError('Ambiguous job state')
        if not pending and 'RUNNING' not in states:
            other += 1
            continue
        key = job['user_name'], job['partition']
        if key not in groups:
            groups[key] = dict(user=key[0], partition=key[1], running=0, pending=0,
                               cpus=0, gpus=0, models=Counter(), pending_cpus=0, pending_gpus=0)
        row = groups[key]
        row['pending' if pending else 'running'] += 1
        cpus, gpus, models = _job_counts(job.get('tres_req_str' if pending else 'tres_alloc_str'))
        for name, value in (('cpus', cpus), ('gpus', gpus)):
            field = 'pending_' + name if pending else name
            row[field] = row[field] + value if row[field] is not None and value is not None else None
        if not pending:
            if row['gpus'] is None:
                row['models'].clear()
            else:
                row['models'].update({k: v for k, v in models.items() if v})
    return _validate(dict(rows=[groups[k] for k in sorted(groups)], other_records=other))


def _remote():
    import subprocess
    import sys

    try:
        result = subprocess.run(['squeue', '--all', '--json'], stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, timeout=6)
        if result.returncode or result.stderr.strip() or len(result.stdout) > 128 * 1024**2:
            raise ValueError()
        text = json.dumps(_aggregate(json.loads(result.stdout)), separators=(',', ':'))
        if len(text) > 8 * 1024**2:
            raise ValueError()
    except Exception:
        # Slurm output, including errors and exception details, must stay on this host.
        sys.exit('Cluster queue summary unavailable')
    print(text)


def cluster_users_argv():
    functions = (payload_rows, _text, _count, tres_fields, parse_gres, gpu_resources, _job_counts,
                 _validate, _aggregate, _remote)
    code = ('from __future__ import annotations\nimport json, re\nfrom collections import Counter\n' +
            '\n'.join(inspect.getsource(fn) for fn in functions) + '\n_remote()')
    return ['python3', '-I', '-c', code]


def normalize_cluster_users(text):
    if not isinstance(text, str) or len(text) > 8 * 1024**2:
        raise ValueError('Invalid cluster queue response')
    try:
        return _validate(json.loads(text))
    except (ValueError, RecursionError):
        raise ValueError('Invalid cluster queue response') from None
