"""Bounded statfs and mount-scoped quota observations, never directory scans."""

import inspect
import json
import re


def remote_probe(path, expected_account, include_quota):
    # This function is sent as fixed source to isolated remote Python.
    def command(argv, seconds):
        started = datetime.now(timezone.utc).isoformat()
        if os.path.exists('/usr/bin/timeout'):
            argv = ['/usr/bin/timeout', '--signal=TERM', '--kill-after=1s', f'{seconds}s', *argv]
        try:
            result = subprocess.run(argv, capture_output=True, text=True, timeout=seconds + 1)
            return dict(stdout=result.stdout, stderr=result.stderr, exit_code=result.returncode,
                        timed_out=result.returncode == 124, observed_at=started)
        except (OSError, subprocess.TimeoutExpired) as exc:
            return dict(stdout='', stderr=str(exc), exit_code=127,
                        timed_out=isinstance(exc, subprocess.TimeoutExpired), observed_at=started)

    observed_at = datetime.now(timezone.utc).isoformat()
    try:
        info = os.stat(path)
        space = os.statvfs(path)
        account = pwd.getpwuid(os.geteuid()).pw_name
        block_size = space.f_frsize or space.f_bsize
        total = space.f_blocks * block_size
        used = (space.f_blocks - space.f_bfree) * block_size
        available = max(0, space.f_bavail) * block_size
        result = dict(state='ok', observed_at=observed_at, account=account,
                      resolved_path=os.path.realpath(path), owner_uid=info.st_uid, owner_gid=info.st_gid,
                      total_bytes=str(total), used_bytes=str(used), available_bytes=str(available),
                      reserved_bytes=str(total - used - available),
                      inodes_total=str(space.f_files) if space.f_files > 0 else None,
                      inodes_available=str(max(0, space.f_favail)) if space.f_files > 0 else None,
                      readable=os.access(path, os.R_OK), searchable=os.access(path, os.X_OK),
                      writable=os.access(path, os.W_OK),
                      read_only=bool(space.f_flag & getattr(os, 'ST_RDONLY', 1)))
        mount = command(['findmnt', '--json', '--target', path, '--output', 'SOURCE,TARGET,FSTYPE'], 2)
        result.update(filesystem_type=None, backend=None, mountpoint=None)
        try:
            if mount['exit_code'] or mount['stderr'].strip():
                raise ValueError(mount['stderr'] or 'findmnt failed')
            rows = json.loads(mount['stdout'])['filesystems']
            if len(rows) != 1:
                raise ValueError('Expected one enclosing filesystem')
            result.update(filesystem_type=rows[0]['fstype'], backend=rows[0]['source'], mountpoint=rows[0]['target'])
        except (ValueError, KeyError, TypeError) as exc:
            result['mount_error'] = str(exc)
        if include_quota:
            if result['filesystem_type'] == 'beegfs':
                result['quota'] = dict(state='pool_quotas', reason='See BeeGFS pool ownership quotas')
            elif account != expected_account:
                result['quota'] = dict(state='unavailable', reason=f'SSH account {account} differs from {expected_account}')
            elif not result['mountpoint']:
                result['quota'] = dict(state='unavailable', reason='Mount identity could not be checked')
            else:
                result['quota_result'] = command(['quota', '-vwp', '--show-mntpoint', '--hide-device', '-f', result['mountpoint']], 3)
        return result
    except FileNotFoundError as exc:
        return dict(state='missing', observed_at=observed_at, error=str(exc))
    except PermissionError as exc:
        return dict(state='inaccessible', observed_at=observed_at, error=str(exc))
    except OSError as exc:
        return dict(state='error', observed_at=observed_at, error=str(exc))


def probe_argv(path: str, account: str, quota: bool = True) -> list[str]:
    program = ('import json, os, pwd, subprocess, sys\nfrom datetime import datetime, timezone\n' +
               inspect.getsource(remote_probe) +
               '\nprint(json.dumps(remote_probe(sys.argv[1], sys.argv[2], sys.argv[3] == "quota")))\n')
    return ['python3', '-I', '-c', program, path, account, 'quota' if quota else 'stat']


def parse_system_quota(result: dict, mountpoint: str, account: str) -> dict:
    unknown = dict(state='unavailable', reason='No usable quota record returned for this mount')
    if result.get('timed_out') or result.get('stderr', '').strip():
        reason = result.get('stderr', '').strip() or 'Quota command timed out'
        state = 'unsupported' if re.search(r'not supported|not found|No such file', reason, re.I) else 'unavailable'
        return dict(state=state, reason=reason[:500])
    if result.get('exit_code') not in (0, 1):
        return dict(unknown, reason=f"Quota command exited {result.get('exit_code')}")
    lines = result.get('stdout', '').splitlines()
    if not any(re.search(rf'Disk quotas for user {re.escape(account)}\s+\(', line) for line in lines):
        return unknown
    records = []
    for line in lines:
        line = line.strip().replace('\\040', ' ')
        if line.startswith(mountpoint + ' '):
            fields = line[len(mountpoint):].split()
            if len(fields) != 8 or not all(re.fullmatch(r'\d+\*?', value) for value in fields):
                return dict(unknown, reason='Quota record format was not recognized')
            records.append([int(value.rstrip('*')) for value in fields])
    if len(records) != 1:
        return unknown
    used, soft, hard, grace, files, file_soft, file_hard, file_grace = records[0]
    finite = bool(soft or hard or file_soft or file_hard)
    return dict(state='finite' if finite else 'unlimited', used_bytes=str(used * 1024),
                soft_bytes=str(soft * 1024) if soft else None, hard_bytes=str(hard * 1024) if hard else None,
                headroom_bytes=str(max(0, hard-used) * 1024) if hard else None,
                soft_headroom_bytes=str(max(0, soft-used) * 1024) if soft else None,
                over_hard_limit=bool(hard and used > hard), over_soft_limit=bool(soft and used > soft),
                grace_expires_at=grace or None, used_files=str(files),
                soft_files=str(file_soft) if file_soft else None, hard_files=str(file_hard) if file_hard else None,
                file_grace_expires_at=file_grace or None)


def parse_filesystem(text: str) -> dict:
    data = json.loads(text)
    if not isinstance(data, dict) or data.get('state') != 'ok':
        raise ValueError(data.get('error', data.get('state', 'Invalid filesystem observation')) if isinstance(data, dict) else 'Invalid filesystem observation')
    keys = ('total_bytes', 'used_bytes', 'available_bytes', 'reserved_bytes')
    if any(not isinstance(data.get(key), str) or not data[key].isdigit() for key in keys):
        raise ValueError('Invalid filesystem byte counters')
    total, used, available, reserved = [int(data[key]) for key in keys]
    if total <= 0 or used + available + reserved != total:
        raise ValueError('Filesystem counters do not reconcile')
    if 'quota_result' in data:
        result = data.pop('quota_result')
        data['quota'] = parse_system_quota(result, data['mountpoint'], data['account'])
        data['quota']['observed_at'] = result.get('observed_at')
    return data


def normalize_filesystems(texts: dict, locations: list[dict]) -> dict:
    observations = {}
    for key, text in texts.items():
        try:
            observations[key] = parse_filesystem(text) if text is not None else None
        except (ValueError, TypeError, KeyError) as exc:
            observations[key] = dict(state='unavailable', error=str(exc))
    return summarize_filesystems(observations, locations)


def summarize_filesystems(observations: dict, locations: list[dict]) -> dict:
    rows, diagnostics, seen = [], [], {}
    for location in locations:
        try:
            observation = observations.get(location['id'])
            if observation is None:
                raise ValueError('No successful path observation')
            if observation.get('state') != 'ok':
                raise ValueError(observation.get('error', 'Invalid path observation'))
            row = dict(location, **observation)
            kind, backend = row.get('filesystem_type'), row.get('backend')
            identity = (kind, backend) if kind in ('nfs', 'nfs4', 'cifs') else (location['host'], kind, backend, row.get('mountpoint'))
            row['same_filesystem_as'] = seen.get(identity) if backend else None
            if backend:
                seen.setdefault(identity, location['id'])
            if row.get('mount_error'):
                diagnostics.append(f"{location['label']}: {row['mount_error']}")
        except (ValueError, TypeError, KeyError) as exc:
            row = dict(location, state='unavailable', error=str(exc), quota=dict(state='unavailable'))
            diagnostics.append(f"{location['label']}: {exc}")
        rows.append(row)
    return dict(locations=rows, diagnostics=diagnostics)
