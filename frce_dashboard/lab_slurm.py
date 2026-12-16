"""Bounded Slurm queries for the configured lab roster."""

from datetime import datetime
import inspect
import json
import re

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


def _remote():
    import grp
    import pwd
    import subprocess
    import sys
    import time

    group, owner, service, former_json, *accounting = sys.argv[1:]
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
        names = sorted(set(grp.getgrnam(group).gr_mem) | {owner, service})
        validate_names(names)
        members = [_member(name) for name in names]
        selected = [name for name in names if name != owner and (accounting or name != service)]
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
    payload = dict(members=members, stdout=stdout)
    if accounting:
        # A deleted user can invalidate an entire -u query. Check former IDs
        # individually, then query only verified matches in a separate batch.
        active_ids = {m['id'] for m in members}
        prior, retired = {}, {}
        for name, (uid, verified_account) in json.loads(former_json).items():
            if name in names or uid is None or uid in active_ids:
                continue
            try:
                record = pwd.getpwnam(name)
                if record.pw_name == name and record.pw_uid == uid:
                    prior[name] = uid
            except KeyError:
                if verified_account:
                    # Only an explicit absence on both lookups is usable.
                    # An assigned UID or directory error makes it ambiguous.
                    try:
                        pwd.getpwuid(uid)
                    except KeyError:
                        retired[name] = uid
                    except OSError:
                        pass
            except OSError:
                continue
        if prior:
            command = list(accounting)
            command[command.index('-u')+1] = ','.join(map(str, prior.values()))
            command[-1] += ',UID'
            try:
                payload.update(former_stdout=run(command), former_queried=list(prior))
            except (OSError, ValueError, subprocess.TimeoutExpired):
                pass
        if retired:
            accounts = sorted(retired)
            validate_names(accounts)
            command = list(accounting)
            offset = command.index('-u')
            # Replace the user selector atomically with a non-empty account list.
            command[offset:offset+2] = ['-a', '-A', ','.join(accounts)]
            command[-1] += ',Account,UID'
            try:
                data = run(command)
                for line in data.splitlines():
                    if not line.strip():
                        continue
                    fields = line.split('|')
                    if (len(fields) != 14 or fields[-2] not in retired or
                            str(retired[fields[-2]]) != fields[-1]):
                        raise ValueError('Unexpected retired account')
                payload.update(retired_stdout=data, retired_queried=accounts)
            except (OSError, ValueError, subprocess.TimeoutExpired):
                pass
    print(json.dumps(payload))


def _former(config):
    data = config.get('former_members', [])
    if not data:
        return []
    if not isinstance(data, list) or not all(isinstance(m, dict) for m in data):
        raise ValueError('Invalid former account list')
    validate_names([m.get('name') for m in data])
    former, seen = [], set()
    for m in data:
        uid, name, label = m.get('id'), m['name'], m.get('label')
        if uid is not None:
            if type(uid) is not int or not 0 < uid < 2**32 or uid in seen:
                raise ValueError('Invalid former UID')
            seen.add(uid)
        former.append(dict(name=name, id=uid, label=label if _safe_label(label) else name, former=True))
    return former


def _verified_accounts(config):
    return {m['name'] for m in config.get('former_members', []) if m.get('slurm_account') == m['name']}


def _argv(config, accounting=()):
    validate_names([config['account'], config['service_account']])
    validate_names([config['lab_group']])
    code = 'import json, re\n' + '\n'.join(inspect.getsource(fn) for fn in
                                            (validate_names, _safe_label, _member, _remote)) + '\n_remote()'
    prior = {}
    if accounting:
        former = _former(config)
        verified = _verified_accounts(config)
        prior = {m['name']: (m['id'], m['name'] in verified) for m in former}
    return ['python3', '-I', '-c', code, config['lab_group'], config['account'],
            config['service_account'], json.dumps(prior), *accounting]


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
    owner, service = config['account'], config['service_account']
    validate_names([owner, service])
    if owner not in names or service not in names:
        raise ValueError('Missing configured accounts')
    seen, selected = set(), {}
    for member in members:
        name, uid, label = member['name'], member['id'], member['label']
        if uid is not None:
            if type(uid) is not int or not 0 <= uid < 2**32 or uid in seen:
                raise ValueError('Invalid or repeated account UID')
            seen.add(uid)
        if label != name and not _safe_label(label):
            raise ValueError('Invalid roster display name')
        if name != owner and (history or name != service):
            selected[name] = uid
    return members, selected, payload


def normalize_lab_queue(text, config):
    members, selected, payload = _response(text, config, history=False)
    groups = {name: [] for name in selected}
    for job in payload_rows(json.loads(payload['stdout']), 'jobs'):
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


def _histories(stdout, selected, config, observed_at, former=False, retired=False):
    root = _absolute_path(config['beegfs_path'])
    if not root or root == '/':
        raise ValueError('Expected a lab directory')
    groups = {name: [] for name in selected}
    identities = {str(uid):name for name, uid in selected.items()}
    now = datetime.fromisoformat(observed_at.replace('Z', '+00:00'))
    beginning = _midnight(_window(config['account'], now)[0]).timestamp()
    until = now.timestamp()
    excluded = 0
    for line in stdout.splitlines():
        if not line.strip():
            continue
        fields = line.split('|')
        if former:
            expected = identities.get(fields.pop())
            if retired and (len(fields) != 13 or fields.pop() != expected):
                raise ValueError('Unverified Slurm account')
            if not expected or len(fields) != 12 or fields[2] not in (expected, '', 'Unknown', str(selected[expected])):
                raise ValueError('Unverified former account identity')
            fields[2] = expected
        if len(fields) != 12 or fields[2] not in selected:
            raise ValueError('Invalid lab accounting row or account')
        name = fields[2]
        start, end = _count(fields[4]), _count(fields[5])
        if '.' in fields[1] or (start and start > until) or (end and end < beginning):
            continue
        if former or name == config['service_account']:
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
    return accounts, excluded


def normalize_lab_history(text, config, observed_at):
    members, selected, payload = _response(text, config, history=True)
    accounts, excluded = _histories(payload['stdout'], selected, config, observed_at)
    current = {m['name'] for m in members}
    prior = [m for m in _former(config) if m['name'] not in current]
    active_ids = {m['id'] for m in members}
    verified = _verified_accounts(config)
    older, omitted = {}, 0
    for key in ('former', 'retired'):
        queried = payload.get(key+'_queried', [])
        stdout = payload.get(key+'_stdout')
        if not queried or not isinstance(stdout, str):
            continue
        try:
            validate_names(queried)
            matched = {m['name']:m['id'] for m in prior if m['name'] in queried and m['name'] not in older
                       and m['id'] is not None and m['id'] not in active_ids}
            if set(matched) != set(queried) or (key == 'retired' and not verified.issuperset(queried)):
                continue
            details, skipped = _histories(stdout, matched, config, observed_at, former=True, retired=key=='retired')
            older.update((d['account'], d) for d in details)
            omitted += skipped
        except ValueError:
            pass  # Keep current readings when a former account cannot be verified.
    accounts.extend(older[m['name']] for m in prior if m['name'] in older)
    return dict(members=members + prior, accounts=accounts, excluded_records=excluded,
                excluded_former_records=omitted, observed_at=observed_at,
                unavailable_former=[m['name'] for m in prior if m['name'] not in older])
