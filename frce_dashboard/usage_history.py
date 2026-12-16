"""Per-account Slurm allocation time and recent failed attempts."""

from bisect import bisect_right
from calendar import monthrange
from collections import Counter
from datetime import date, datetime, time, timedelta, timezone
import re
from zoneinfo import ZoneInfo

from .slurm import _count, _job_counts


EASTERN = ZoneInfo('America/New_York')
FIELDS = 'DBIndex,JobIDRaw,User,State,Start,End,ElapsedRaw,AllocCPUS,AllocTRES'
FAILURE_STATES = {'FAILED', 'OUT_OF_MEMORY', 'TIMEOUT', 'NODE_FAIL', 'BOOT_FAIL', 'DEADLINE', 'LAUNCH_FAILED'}


def _window(account, now):
    if not isinstance(account, str) or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_.-]*', account):
        raise ValueError('Expected a single Slurm account')
    if not isinstance(now, datetime) or now.utcoffset() is None:
        raise ValueError('Expected a timezone-aware observation')
    today = now.astimezone(EASTERN).date()
    year, month = divmod(today.year*12 + today.month-1 - 3, 12)
    month += 1
    day = min(today.day, monthrange(year, month)[1])
    return date(year, month, day), today


def _midnight(day):
    return datetime.combine(day, time.min, EASTERN)


def history_argv(account, now=None):
    first, _ = _window(account, datetime.now(timezone.utc) if now is None else now)
    start = _midnight(first).astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S')
    return ['env', 'TZ=UTC', 'SLURM_TIME_FORMAT=%s', 'sacct', '-X', '-n', '-P', '-D',
            '-u', account, '-S', start, '-E', 'now', '-o', FIELDS]


def _records(text, account):
    """Filter job steps and unrelated users before accounting for repeated jobs."""
    seen = {}
    for line in text.splitlines():
        if not line.strip():
            continue
        fields = [part.strip() for part in line.split('|')]
        if len(fields) != 9:
            raise ValueError('Unexpected Slurm accounting columns')
        db, job, user, state, start, end, elapsed, cpus, tres = fields
        state = state.partition(' ')[0]
        if state == 'OOM':
            state = 'OUT_OF_MEMORY'
        if user != account or '.' in job or state == 'PENDING':
            continue
        if start in ('Unknown', '0') and elapsed == '0' and state not in FAILURE_STATES:
            continue
        if (not re.fullmatch('[0-9]{1,20}', db) or
                not re.fullmatch('[0-9]+(?:[_+][0-9]+)*', job) or not state):
            raise ValueError('Invalid Slurm accounting record')
        # DBIndex identifies an allocation attempt, even when the job ID was reused.
        if db in seen:
            if seen[db] != line:
                raise ValueError('Conflicting Slurm accounting records')
            continue
        seen[db] = line
        yield state, _count(start), end, _count(elapsed), _count(cpus), tres


def _add_days(days, edges, start, end, elapsed, until, cpus, gpus, models):
    """Distribute elapsed seconds across clipped ET days without rounding drift."""
    left, right = max(start, edges[0]), min(end, until)
    index = bisect_right(edges, left) - 1
    span = end - start
    while left < right:
        stop = min(right, edges[index+1])
        # Suspensions have no time-of-day information. Use differences of
        # cumulative elapsed seconds so the full interval sums to ElapsedRaw.
        seconds = (stop-start)*elapsed//span - (left-start)*elapsed//span
        day = days[index]
        day['cpu_seconds'] += seconds * cpus
        day['gpu_seconds'] += seconds * gpus
        for model, count in models.items():
            day['models'][model] = day['models'].get(model, 0) + seconds * count
        left = stop
        index += 1


def normalize_history(text, account, observed_at):
    """Aggregate resource-seconds and failed attempts without retaining job IDs."""
    if not isinstance(text, str) or not isinstance(observed_at, str):
        raise ValueError('Expected Slurm accounting output and timestamp')
    now = datetime.fromisoformat(observed_at.replace('Z', '+00:00'))
    first, today = _window(account, now)
    dates = [first + timedelta(days=i) for i in range((today-first).days+1)]
    days = [dict(date=d.isoformat(), gpu_seconds=0, cpu_seconds=0, models={}, failures={}) for d in dates]
    # Consecutive midnights can be 23 or 25 hours apart.
    edges = [int(_midnight(d).timestamp()) for d in dates + [today+timedelta(days=1)]]
    until = int(now.timestamp())
    allocations = skipped = estimated = 0
    failures = {'24h': {}, '7d': {}, 'undated': 0}
    recent = Counter()
    for state, start, end_text, elapsed, cpus, tres in _records(text, account):
        # A launch can fail without any billable allocation. Use the recorded
        # end, never a scheduled end, start day or inferred resource interval.
        end = _count(end_text)
        if state in FAILURE_STATES:
            if not end or (start and end < start):
                failures['undated'] += 1
            elif edges[0] <= end <= until:
                # An attempt ending at midnight belongs to the new Eastern
                # day, even when its entire allocation preceded midnight.
                buckets = [days[bisect_right(edges, end)-1]['failures']]
                if end > until - 7*86400:
                    buckets.append(failures['7d'])
                if end > until - 86400:
                    buckets.append(failures['24h'])
                    recent[end] += 1
                for counts in buckets:
                    counts[state] = counts.get(state, 0) + 1
        if elapsed == 0 or (start and start >= until):
            continue
        if not start or elapsed is None:
            skipped += 1
            continue
        if state == 'RUNNING':
            end = start + elapsed
        elif state == 'SUSPENDED' and end_text in ('Unknown', '', '0'):
            end = until
        if end and start <= end <= edges[0]:
            continue
        # AllocCPUS is authoritative when a GPU-only TRES omits CPU. Reject
        # disagreement and missing or ambiguous GPU accounting.
        allocated, gpus, models = _job_counts(tres)
        if (not end or end-start < elapsed or not cpus or gpus is None or
                (allocated != cpus and ('cpu=' in tres or not gpus)) or
                any(not re.fullmatch('[A-Za-z0-9_.+-]{1,64}', model) for model in models)):
            skipped += 1
            continue
        _add_days(days, edges, start, end, elapsed, until, cpus, gpus, models)
        allocations += 1
        if elapsed < end-start:
            estimated += 1
    if skipped and not allocations:
        raise ValueError('No usable Slurm allocation records')
    failures['recent'] = [[second, n] for second, n in sorted(recent.items())]
    first_record = next((day['date'] for day in days if day['cpu_seconds']), None)
    return dict(account=account, timezone=EASTERN.key, start=first.isoformat(), end=today.isoformat(),
                observed_at=observed_at, days=days, first_record_date=first_record,
                allocations=allocations, skipped=skipped, estimated=estimated, failures=failures)
