"""Reuse closed Eastern completion dates across visible planning refreshes."""

from datetime import date, datetime, timedelta, timezone

from .efficiency_history import daily_results
from .planning import WEEK, planning_argv
from .usage_history import EASTERN, _midnight


DAY = timedelta(days=1)
DAYS = 90


def _roster(members):
    if not members or any(type(m.get('id')) is not int for m in members):
        return None
    return sorted((m['name'], m['id']) for m in members)


def _before(day):
    return int(_midnight(day).timestamp()) - 1


def _older(config, fetch, roster, first, stop):
    # Keep exactly the same fields, step inclusion and group/owner restrictions
    # as the weekly query. Slurm selects overlaps, so filter finishes locally.
    start, end = _before(first), _before(stop)
    argv = planning_argv(config)
    for flag, epoch in (('-S', start), ('-E', end+1)):
        argv[argv.index(flag)+1] = datetime.fromtimestamp(epoch, timezone.utc).strftime('%Y-%m-%dT%H:%M:%S')
    result = fetch(argv)
    if result['timed_out'] or result['exit_code'] or result['stderr'].strip():
        raise ValueError('Historical query unavailable')
    data = daily_results(result['stdout'], config, result['observed_at'], start, end)
    if _roster(data['members']) != roster:
        raise ValueError('Historical roster changed')
    return data


def _saved(previous, roster, target, today):
    """Return reusable [first, stop) dates. The old observation day was unfinished."""
    try:
        if roster and previous and _roster(previous['members']) == roster:
            history = previous['efficiency_history']
            start, end = (date.fromisoformat(history[key]) for key in ('start_date', 'end_date'))
            limit = history.get('backfill_days', DAYS)
            if (target < end <= today and start <= end < start + DAYS*DAY and
                    type(limit) is int and 1 <= limit <= DAYS and isinstance(history['buckets'], list)):
                return max(target, start), end, history, limit
    except (KeyError, AttributeError, TypeError, ValueError, OverflowError):
        pass
    return today, today, {}, DAYS


def build_archive(config, weekly, text, previous, fetch):
    """Refresh seven local dates, then fill at most one missing range, newest first."""
    at = weekly['observed_at']
    observed = datetime.fromisoformat(at.replace('Z', '+00:00'))
    today = observed.astimezone(EASTERN).date()
    target, recent = today - 89*DAY, today - 6*DAY
    until = int(observed.timestamp())
    # On the autumn clock change, seven calendar dates can exceed 168 hours.
    if _before(recent) < until - WEEK:
        recent += DAY
    current = daily_results(text, config, at, _before(recent), until)
    roster = _roster(current['members'])
    start, stop, saved, limit = _saved(previous, roster, target, today)
    # A saved run spanning the weekly boundary needs only a missing prefix.
    # After a longer absence, fill the gap up to the weekly boundary first.
    first = min(start, recent) if stop >= recent else recent
    missing = stop if stop < recent else target
    older = []
    skips = {}
    if roster and first > missing:
        begin = max(missing, first - limit*DAY)
        try:
            data = _older(config, fetch, roster, begin, first)
        except (OSError, ValueError, TypeError, KeyError, OverflowError, AttributeError):
            # Persist the reduction even across restarts. Never keep asking
            # for the entire quarter when a large report exceeds the deadline.
            limit = min(28, max(1, (first-begin).days // 2))
        else:
            older = data['buckets']
            if data['skipped']:
                skips[(first-DAY).isoformat()] = data['skipped']
            first = begin
    if saved and first <= stop:
        first = min(start, first)
        low, high = first.isoformat(), min(stop, recent).isoformat()
        retained = [row for row in saved['buckets'] if low <= row['date'] < high]
        older = retained + older if stop < recent else older + retained
        # Some bad records have no usable date. Keep their query's count once
        # until its last archived day expires, separate from live weekly skips.
        skips.update({day: count for day, count in saved.get('archived_skips', {}).items()
                      if low <= day < high})
    skipped = current['skipped'] + sum(skips.values())
    result = dict(start_date=first.isoformat(), end_date=today.isoformat(),
                  buckets=older + current['buckets'], skipped=skipped,
                  partial=first > target or bool(skipped))
    if skips:
        result['archived_skips'] = skips
    if first > target and limit < DAYS:
        result['backfill_days'] = limit
    return result
