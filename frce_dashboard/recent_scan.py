"""Select short, read-only folder checks from local evidence and current access scopes."""

from datetime import datetime
import heapq
from itertools import zip_longest
import os
import time

from .folder_history import MAX_FOLDER_LEVEL


RECENT_BUDGET = 30
WEEK = 7 * 86400


def _inside(root, path):
    return (isinstance(path, str) and path.isprintable() and os.path.normpath(path) == path
            and (path == root or path.startswith(root+'/')))


def recent_hints(sections, root):
    """Only take paths from the active dashboard profile. These say nothing about placement."""
    now = time.time()
    paths = {}

    def fresh(value, seconds):
        try:
            stamp = datetime.fromisoformat(value)
            return stamp.tzinfo is not None and now-seconds <= stamp.timestamp() <= now+60
        except (ValueError, TypeError, OverflowError):
            return False

    def add(path):
        if _inside(root, path) and path != root:
            parts = path[len(root)+1:].split('/', MAX_FOLDER_LEVEL)
            paths[root + '/' + '/'.join(parts[:MAX_FOLDER_LEVEL])] = None

    compute = sections.get('compute') or {}
    data = compute.get('data') or {}
    checks = data.get('checks') or {}
    # A fresh node reading can coexist with a stale job queue. Ignore that
    # queue even if the overall compute snapshot has a recent timestamp.
    queues = [('jobs', [data.get('own')]), ('cryosparc_jobs', [data.get('cryosparc')]),
              ('lab_jobs', (data.get('lab') or {}).get('accounts', ()))]
    def active(account):
        for job in account.get('rows', ()):
            path = job.get('folder')
            if job.get('pending') is False and _inside(root, path) and path != root:
                yield path

    sources = []
    for key, accounts in queues:
        if fresh((checks.get(key) or compute).get('last_success_at'), 3600):
            sources.extend(active(a) for a in accounts if a and a.get('rows'))
    for group in zip_longest(*sources):
        for path in group:
            if path and len(paths) < 8:
                add(path)
        if len(paths) >= 8:
            break
    quotas = (sections.get('quotas') or {}).get('data') or {}
    changes = quotas.get('project_hints') or {}
    if changes.get('root') == root:
        for row in changes.get('rows', ())[:5]:
            if fresh(row.get('modified_at'), WEEK):
                add(row.get('path'))
    return list(paths)[:12]


def recent_scopes(root, scopes, hints, weights, now):
    """Interleave active work, large recent Pool 1 allocations and newly changed folders."""
    routes = {s['path']: s for s in scopes}

    def route(path):
        if not _inside(root, path) or path[len(root):].count('/') > MAX_FOLDER_LEVEL:
            return None
        parent = path
        while parent not in routes and parent != root:
            parent = os.path.dirname(parent)
        origin = routes.get(parent)
        if not origin or (origin['shallow'] and path != parent):
            return None
        return dict(path=path, shallow=origin['shallow'], service=origin['service'])

    known = heapq.nlargest(24, ((size, path) for path, size in weights if size > 0 and route(path)))
    changed = heapq.nlargest(12, ((s['modified'], s['path']) for s in scopes
                                   if 'modified' in s and now-WEEK <= s['modified'] <= now))
    selected = {}
    for group in zip_longest(hints[:12], (p for _, p in known), (p for _, p in changed)):
        for path in group:
            if path is not None and path not in selected:
                scope = route(path)
                if scope:
                    selected[path] = scope
    # A write inside a run need not change its project's timestamp. Look
    # for other active runs there, even when the project itself looks old.
    for path in list(selected):
        if len(selected) >= 48:
            break
        if path[len(root):].count('/') == MAX_FOLDER_LEVEL:
            parent = os.path.dirname(path)
            scope = route(parent)
            if scope and not scope['shallow']:
                selected.setdefault(parent, scope)
    return list(selected.values())


def highlights(amounts):
    """Report disjoint verified amounts, without including cached siblings or counting parents twice."""
    largest = heapq.nlargest(5, ((size, path) for path, size in amounts.items() if size > 0))
    return [dict(path=path, verified_bytes=str(size)) for size, path in largest]
