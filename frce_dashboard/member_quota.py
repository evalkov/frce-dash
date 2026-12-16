"""A bounded quota query for the lab's listed group members on one pool."""

import csv
import inspect
import io
import json
import re

from .beegfs import configured_users, parse_quota


def validate_names(names):
    if (not isinstance(names, list) or not 1 <= len(names) <= 64 or
            any(not isinstance(name, str) or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_.-]{0,127}', name)
                for name in names) or len(set(names)) != len(names)):
        raise ValueError('Expected 1–64 unique lab account names')


def validate_former_members(entries):
    if not isinstance(entries, list) or not all(isinstance(row, dict) for row in entries):
        raise ValueError('Invalid former account list')
    if not entries:
        return
    validate_names([row.get('name') for row in entries])
    seen = set()
    for row in entries:
        uid = row.get('id')
        if uid is not None:
            if type(uid) is not int or not 0 < uid < 2**32 or uid in seen:
                raise ValueError('Invalid former UID')
            seen.add(uid)


def _former_accounts(config):
    entries = config.get('former_members', [])
    try:
        validate_former_members(entries)
    except ValueError:
        return {}
    return {row['name']: row for row in entries if row.get('id') != 2**32-1}


def _former_uid(name, uid):
    import pwd

    # Either lookup can legitimately return no account for a deactivated UID.
    # A successful lookup must still agree with the recorded identity.
    try:
        record = pwd.getpwnam(name)
    except KeyError:
        if uid is None:
            return None
    else:
        if record.pw_name != name or (uid is not None and record.pw_uid != uid):
            return None
        uid = record.pw_uid
    try:
        if pwd.getpwuid(uid).pw_name != name:
            return None
    except KeyError:
        pass
    return uid


def remote_members():
    import grp
    import pwd
    import subprocess
    import sys
    import time

    group, accounts, pool, candidates, *base = sys.argv[1:]
    deadline = time.monotonic() + 7

    def query(users, timeout):
        return subprocess.run(base + ['--getquota', '--storagepoolid='+pool, '--uid', '--list',
                                      ','.join(users), '--csv'], stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, universal_newlines=True, timeout=timeout)

    try:
        names = sorted(set(grp.getgrnam(group).gr_mem) | set(accounts.split(',')))
        validate_names(names)
        uids = {}
        for name in names:
            try:
                uids[name] = pwd.getpwnam(name).pw_uid
            except (KeyError, OSError):
                uids[name] = None
        result = query(names, 6)
    except (KeyError, ValueError, OSError, subprocess.TimeoutExpired) as exc:
        sys.exit('Lab member quota check failed: ' + str(exc))
    if result.returncode or result.stderr.strip():
        sys.exit(result.stderr.strip() or 'Lab member quota command failed')
    payload = dict(names=names, uids=uids, csv=result.stdout)
    former = {}
    for name, uid in json.loads(candidates).items():
        if name in names or time.monotonic() >= deadline:
            continue
        try:
            uid = _former_uid(name, uid)
        except (OSError, OverflowError):
            continue
        if uid is not None and uid not in uids.values() and uid not in former.values():
            former[name] = uid
    if former:
        payload['former_uids'] = former
        remaining = deadline - time.monotonic()
        if remaining > 0:
            try:
                extra = query([str(uid) for uid in former.values()], min(remaining, 4))
                if not extra.returncode and not extra.stderr.strip():
                    payload['former_csv'] = extra.stdout
            except (OSError, subprocess.TimeoutExpired):
                pass
    print(json.dumps(payload))


def member_probe_argv(config, base, pool=1):
    if type(pool) is not int or pool not in (1, 2):
        raise ValueError('Expected Pool 1 or Pool 2')
    accounts = configured_users(config)
    validate_names(accounts)
    candidates = {name: row.get('id') for name, row in _former_accounts(config).items()}
    source = ('import json, re\n' + inspect.getsource(validate_names) + '\n' + inspect.getsource(_former_uid) + '\n' +
              inspect.getsource(remote_members) + '\nremote_members()')
    return ['python3', '-I', '-c', source, config['lab_group'], ','.join(accounts),
            str(pool), json.dumps(candidates), *base]


def _quota_rows(report, names):
    # BeeGFS can omit individual accounts. Keep strict CSV and identity validation
    # for each row that it did report and never infer zero usage from an omission.
    try:
        records = csv.reader(io.StringIO(report))
        next(records, None)
        returned = [row[0] for row in records if row]
    except csv.Error as exc:
        raise ValueError('Malformed lab member quota CSV') from exc
    if not set(returned).issubset(names):
        raise ValueError('Unexpected account in lab member quota response')
    return parse_quota(report, returned)


def parse_member_quota(text, config):
    payload = json.loads(text)
    names, report = payload['names'], payload['csv']
    validate_names(names)
    if not set(configured_users(config)).issubset(names):
        raise ValueError('Configured accounts missing from quota request')
    rows = _quota_rows(report, names)
    directory = payload.get('uids', dict.fromkeys(names))
    if not isinstance(directory, dict) or set(directory) != set(names):
        raise ValueError('Unexpected lab member UID roster')
    reported = {row['name']: row['id'] for row in rows}
    members, seen = [], set()
    for name in names:
        uid = directory[name] if directory[name] is not None else reported.get(name)
        if uid is not None:
            if (type(uid) is not int or not 0 <= uid < 2**32 or uid in seen
                    or reported.get(name, uid) != uid):
                raise ValueError('Invalid or conflicting lab member UID')
            seen.add(uid)
        members.append(dict(name=name, id=uid))
    accounts = {name: row for name, row in _former_accounts(config).items() if name not in names}
    former = payload.get('former_uids', {})
    aliases = {}
    if isinstance(former, dict):
        for name, account in accounts.items():
            uid = former.get(name)
            if (type(uid) is not int or not 0 <= uid < 2**32-1 or uid in seen
                    or account.get('id') not in (None, uid)):
                continue
            seen.add(uid)
            aliases[str(uid)] = aliases[name] = name
            members.append(dict(name=name, id=uid, label=account.get('label') or name, former=True))
    if aliases and payload.get('former_csv'):
        try:
            extra = _quota_rows(payload['former_csv'], aliases)
        except (ValueError, TypeError):
            extra = []
        for row in extra:
            name = aliases[row['name']]
            if row['id'] == former[name]:
                rows.append(dict(row, name=name, former=True))
    unavailable = sorted(set(accounts) - {r['name'] for r in rows})
    return dict(rows=rows, requested=len(members), missing=len(members)-len(rows),
                members=members, unavailable_former=unavailable)
