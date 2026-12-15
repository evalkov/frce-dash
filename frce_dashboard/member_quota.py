"""A single bounded Pool 1 quota query for the lab's listed group members."""

import csv
import inspect
import io
import json
import re

from .beegfs import parse_quota


def validate_names(names):
    if (not isinstance(names, list) or not 1 <= len(names) <= 64 or
            any(not isinstance(name, str) or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_.-]{0,127}', name)
                for name in names) or len(set(names)) != len(names)):
        raise ValueError('Expected 1–64 unique lab account names')


def remote_members():
    import grp
    import subprocess
    import sys

    group, owner, service, *base = sys.argv[1:]
    try:
        names = sorted(set(grp.getgrnam(group).gr_mem) | {owner, service})
        validate_names(names)
        result = subprocess.run(base + ['--getquota', '--storagepoolid=1', '--uid', '--list', ','.join(names), '--csv'],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=6)
    except (KeyError, ValueError, OSError, subprocess.TimeoutExpired) as exc:
        sys.exit('Lab member quota check failed: ' + str(exc))
    if result.returncode or result.stderr.strip():
        sys.exit(result.stderr.strip() or 'Lab member quota command failed')
    print(json.dumps(dict(names=names, csv=result.stdout)))


def member_probe_argv(config, base):
    source = ('import json, re\n' + inspect.getsource(validate_names) + '\n' +
              inspect.getsource(remote_members) + '\nremote_members()')
    return ['python3', '-I', '-c', source, config['lab_group'], config['account'], config['service_account'], *base]


def parse_member_quota(text, config):
    payload = json.loads(text)
    names, report = payload['names'], payload['csv']
    validate_names(names)
    if not {config['account'], config['service_account']}.issubset(names):
        raise ValueError('Configured accounts missing from quota request')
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
    rows = parse_quota(report, returned)
    return dict(rows=rows, requested=len(names), missing=len(names)-len(rows))
