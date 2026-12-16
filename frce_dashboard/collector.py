"""Bounded commands, SSH batches, and durable source observations."""

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import inspect
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import tempfile
import time


def run_command(argv: list[str], timeout: float = 8, input_text: str | None = None) -> dict:
    started = time.monotonic()
    output, error, code, expired = '', '', 127, False
    try:
        process = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, text=True, encoding='utf-8',
                                   errors='replace', start_new_session=True)
        try:
            output, error = process.communicate(input_text, timeout=timeout)
        except subprocess.TimeoutExpired:
            expired = True
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            try:
                output, error = process.communicate(timeout=1)
            except subprocess.TimeoutExpired:
                process.stdout.close()
                process.stderr.close()
                output, error = '', 'Timed-out process did not close its output streams'
            error = (error + '\nCommand timed out').strip()
        code = process.returncode
        expired = expired or code == 124
    except OSError as exc:
        error = str(exc)
    return dict(stdout=output, stderr=error, exit_code=code, timed_out=expired,
                observed_at=datetime.now(timezone.utc).isoformat(),
                duration_ms=round((time.monotonic() - started) * 1000))


def remote_program(tasks: list[dict]) -> str:
    # repr makes configuration literal Python data; it is never shell source.
    return ("import os, signal, subprocess, time, json\n"
            "from datetime import datetime, timezone\n"
            "from concurrent.futures import ThreadPoolExecutor\n" +
            inspect.getsource(run_command) + '\n' +
            f'tasks = {tasks!r}\n' + '''
deadline = time.monotonic() + 20
def execute(task):
    timeout = min(task.get('timeout', 8), 10, deadline - time.monotonic())
    if timeout <= 0:
        return task['key'], dict(stdout='', stderr='Batch deadline reached', exit_code=124,
                                timed_out=True, observed_at=datetime.now(timezone.utc).isoformat(), duration_ms=0)
    argv = task['argv']
    if os.path.exists('/usr/bin/timeout'):
        argv = ['/usr/bin/timeout', '--signal=TERM', '--kill-after=1s', str(timeout) + 's', *argv]
    return task['key'], run_command(argv, timeout=timeout + 1)
with ThreadPoolExecutor(max_workers=4) as executor:
    results = dict(executor.map(execute, tasks))
print(json.dumps(results))
''')


def collect_ssh(host: str, tasks: list[dict], timeout: float = 28) -> dict:
    argv = ['ssh', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
            '-o', 'ControlMaster=no', '-o', 'ControlPath=none',
            '-o', 'ConnectTimeout=6', '-o', 'ServerAliveInterval=5',
            '-o', 'ServerAliveCountMax=1', '-o', 'LogLevel=ERROR',
            host, 'python3 -I -']
    result = run_command(argv, timeout=timeout, input_text=remote_program(tasks))
    if result['exit_code'] == 0 and not result['stderr'].strip():
        try:
            data = json.loads(result['stdout'])
            if set(data) != {task['key'] for task in tasks}:
                raise ValueError('Incomplete SSH batch response')
            for item in data.values():
                if not isinstance(item, dict) or 'exit_code' not in item:
                    raise ValueError('Invalid command result')
            return data
        except (ValueError, TypeError) as exc:
            result.update(exit_code=1, stderr=f'Invalid SSH response: {exc}')
    result['stdout'] = ''
    return {task['key']: dict(result) for task in tasks}


def merge_reading(previous: dict | None, result: dict) -> dict:
    previous = previous or {}
    success = (result['exit_code'] == 0 and not result['timed_out']
               and not result['stderr'].strip())
    return dict(state='ok' if success else 'error',
                stdout=result['stdout'] if success else previous.get('stdout'),
                last_success_at=result['observed_at'] if success else previous.get('last_success_at'),
                last_attempt_at=result['observed_at'], duration_ms=result['duration_ms'],
                exit_code=result['exit_code'], timed_out=result['timed_out'],
                notes=result.get('notes', []),
                error=result['stderr'].strip() or (f"Command exited {result['exit_code']}" if not success else None))


def atomic_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent,
                                         prefix=f'.{path.name}.', delete=False) as handle:
            temporary = Path(handle.name)
            os.fchmod(handle.fileno(), 0o600)
            json.dump(data, handle, ensure_ascii=False)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        if temporary and temporary.exists():
            temporary.unlink()


def with_former_members(config, path):
    """Apply a private, group-specific list without changing storage cache identity."""
    local = path.with_name('former-members.local.json')
    if not config.get('account') or not local.is_file():
        return config
    payload = json.loads(local.read_text())
    if payload.get('group') != config['lab_group'] or payload.get('account') != config['account']:
        return config
    from .member_quota import validate_former_members
    validate_former_members(payload['members'])
    return dict(config, former_members=payload['members'])


def load_config(path: Path) -> dict:
    return validate_config(json.loads(path.read_text()))


def validate_config(config: dict) -> dict:
    # The shared file contains site settings only. A configured installation
    # also has an explicit account and a set of private storage locations.
    template = 'account' not in config
    if template and set(config) != {'hosts', 'default_partitions', 'beegfs_config', 'pool_labels',
                                    'cadence', 'capacity_thresholds'}:
        raise ValueError('Use only site settings until a profile is configured')
    if set(config['hosts']) != {'compute', 'storage'}:
        raise ValueError('Configure the compute and storage SSH aliases')
    locations = [] if template else config['locations']
    hosts = [*config['hosts'].values(), *(row['host'] for row in locations)]
    if any(not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.@-]{0,199}', host) for host in hosts):
        raise ValueError('SSH hosts must be plain configured aliases, not options or commands')
    paths = [config['beegfs_config'], *(r['path'] for r in locations)]
    if not template:
        for key in ('account', 'service_account', 'lab_group'):
            if key != 'account' and config[key] == '':
                continue
            if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_.-]*', config[key]):
                raise ValueError(f'Invalid {key}')
        if config['service_account'] == config['account']:
            raise ValueError('Use a distinct service account or leave it empty')
        if config['service_account'] and (not config['lab_group'] or not config['beegfs_path']):
            raise ValueError('A shared service account needs a lab group and BeeGFS folder')
        if config['beegfs_path'] != '':
            paths.append(config['beegfs_path'])
    if any(not path.startswith('/') or any(c in path for c in '\n\r\0') for path in paths):
        raise ValueError('Locations must be absolute paths without control characters')
    ids = [r['id'] for r in locations]
    if len(set(ids)) != len(ids) or any(not re.fullmatch(r'[a-z0-9_-]+', key) for key in ids):
        raise ValueError('Location IDs must be unique simple identifiers')
    if set(config['cadence']) != {'compute', 'policy', 'beegfs', 'quotas', 'filesystems'}:
        raise ValueError('Configure every collector cadence')
    if any(not isinstance(n, int) or not 15 <= n <= 86400 for n in config['cadence'].values()):
        raise ValueError('Collector cadence must be 15–86400 seconds')
    limits = config['capacity_thresholds']
    if not 0 < limits['critical_free_percent'] < limits['warning_free_percent'] < 100:
        raise ValueError('Invalid capacity thresholds')
    return config
