"""Bounded Slurm queries for current lab group members."""

from datetime import datetime
import inspect
import json
import re

from .beegfs import configured_users
from .member_quota import validate_names
from .slurm import _absolute_path, _count, _job_folder, normalize_jobs, number, payload_rows
from .usage_history import _midnight, _window, history_argv, normalize_history


def _safe_label(value):
    return (isinstance(value, str) and 0 < len(value) <= 128 and
            any(c.isalpha() for c in value) and all(c.isalpha() or c in " .-'’" for c in value))


def _member(name):
    import pwd

    try:
        record = pwd.getpwnam(name)
    except (KeyError, OSError):
        return dict(name=name, id=None, label=name)
    if record.pw_name != name:
        raise ValueError('Unexpected account identity')
    # The local directory uses Last, First. Discard subsequent GECOS fields.
    parts = [s.partition('(')[0].partition('[')[0].strip() for s in record.pw_gecos.split(',', 2)[:2]]
    label = name
    if len(parts) == 2 and all(_safe_label(part) for part in parts):
        display = parts[1] + ' ' + parts[0]
        if _safe_label(display):
            label = display
    return dict(name=name, id=record.pw_uid, label=label)


def _remote(include_owner=False):
    import grp
    import subprocess
    import sys
    import time

    group, accounts, *accounting = sys.argv[1:]
    deadline = time.monotonic() + 7

    def run(argv):
        remaining = min(6, deadline - time.monotonic())
        if remaining <= 0:
            raise ValueError('Query deadline reached')
        result = subprocess.run(argv, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                universal_newlines=True, timeout=remaining)
        if result.returncode or result.stderr.strip():
            raise ValueError('Slurm query failed')
        return result.stdout

    try:
        direct = accounts.split(',')
        names = direct if group == '-' else sorted(set(grp.getgrnam(group).gr_mem) | set(direct))
        validate_names(names)
        members = [_member(name) for name in names]
        # Queues already cover direct accounts. Accounting only has a separate owner query.
        excluded = direct[:1] if accounting else direct
        selected = [name for name in names if include_owner or name not in excluded]
        # An empty --user argument could accidentally select unrelated jobs.
        stdout = '' if accounting else '{"jobs":[]}'
        if selected:
            users = ','.join(selected)
            if accounting:
                accounting[accounting.index('-u')+1] = users
                argv = accounting
            else:
                argv = ['squeue', '--json', '--user=' + users]
            stdout = run(argv)
    except (OSError, KeyError, ValueError, subprocess.TimeoutExpired):
        sys.exit('Lab Slurm check failed')
    print(json.dumps(dict(members=members, stdout=stdout)))


def _argv(config, accounting=(), *, include_owner=False):
    accounts = configured_users(config)
    validate_names(accounts)
    group = config['lab_group']
    if group != '':
        validate_names([group])
    elif config['service_account']:
        raise ValueError('A shared service account needs a lab group')
    code = 'import json, re\n' + '\n'.join(inspect.getsource(fn) for fn in
                                            (validate_names, _safe_label, _member, _remote)) + f'\n_remote({include_owner!r})'
    return ['python3', '-I', '-c', code, group or '-', ','.join(accounts), *accounting]


def lab_queue_argv(config):
    return _argv(config)


def lab_history_argv(config, now=None):
    accounting = history_argv(config['account'], now)
    accounting[-1] += ',WorkDir,StdOut,StdErr'
    return _argv(config, accounting)


def _response(text, config, history):
    payload = json.loads(text)
    if (not isinstance(payload, dict) or not isinstance(payload.get('stdout'), str) or
            not isinstance(payload.get('members'), list)):
        raise ValueError('Invalid lab Slurm response')
    members = payload['members']
    if any(not isinstance(m, dict) or set(m) != {'name', 'id', 'label'} for m in members):
        raise ValueError('Invalid roster entry')
    names = [m['name'] for m in members]
    validate_names(names)
    direct = configured_users(config)
    validate_names(direct)
    if not config['lab_group'] and names != [config['account']]:
        raise ValueError('Unexpected account in personal report')
    if not set(direct).issubset(names):
        raise ValueError('Missing configured accounts')
    excluded = direct[:1] if history else direct
    seen, selected = set(), {}
    for member in members:
        name, uid, label = member['name'], member['id'], member['label']
        if uid is not None:
            if type(uid) is not int or not 0 <= uid < 2**32 or uid in seen:
                raise ValueError('Invalid or repeated account UID')
            seen.add(uid)
        if label != name and not _safe_label(label):
            raise ValueError('Invalid roster display name')
        if name not in excluded:
            selected[name] = uid
    return members, selected, payload['stdout']


def normalize_lab_queue(text, config):
    members, selected, stdout = _response(text, config, history=False)
    groups = {name: [] for name in selected}
    for job in payload_rows(json.loads(stdout), 'jobs'):
        name = job.get('user_name') if isinstance(job, dict) else None
        if not isinstance(name, str) or name not in groups:
            raise ValueError('Unexpected queue account')
        if selected[name] is not None and job.get('user_id') is not None:
            if number(job['user_id']) != selected[name]:
                raise ValueError('Queue identity differs from the roster')
        groups[name].append(job)
    accounts = [dict(normalize_jobs({'jobs': jobs}, account=name), id=selected[name])
                for name, jobs in groups.items()]
    return dict(members=members, accounts=accounts)


def service_root(config):
    # Only shared-account jobs need evidence of a particular project directory.
    if config['beegfs_path'] == '' and not config['service_account']:
        return None
    root = _absolute_path(config['beegfs_path'])
    if not root or root == '/':
        raise ValueError('Expected a lab directory')
    return root


def normalize_lab_history(text, config, observed_at):
    members, selected, stdout = _response(text, config, history=True)
    root = service_root(config)
    groups = {name: [] for name in selected}
    now = datetime.fromisoformat(observed_at.replace('Z', '+00:00'))
    beginning = _midnight(_window(config['account'], now)[0]).timestamp()
    until = now.timestamp()
    excluded = 0
    for line in stdout.splitlines():
        if not line.strip():
            continue
        fields = line.split('|')
        if len(fields) != 12 or fields[2] not in selected:
            raise ValueError('Invalid lab accounting row or account')
        name = fields[2]
        start, end = _count(fields[4]), _count(fields[5])
        if '.' in fields[1] or (start and start > until) or (end and end < beginning):
            continue
        if name == config['service_account']:
            logs = dict(standard_output=fields[10], standard_error=fields[11])
            folder, _ = _job_folder(logs, _absolute_path(fields[9]), root)
            if not folder:
                excluded += 1
                continue
        # Keep the raw row count for zero-duration jobs. Only numeric daily
        # aggregates leave this function. Folder evidence is transient.
        groups[name].append('|'.join(fields[:9]))
    accounts = [dict(normalize_history('\n'.join(lines), name, observed_at),
                     id=selected[name], records=len(lines)) for name, lines in groups.items()]
    return dict(members=members, accounts=accounts, excluded_records=excluded, observed_at=observed_at)
