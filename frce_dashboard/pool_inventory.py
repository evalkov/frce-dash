"""Explicit one-shot Slurm jobs. A dashboard refresh never submits work."""

import inspect
import json
from pathlib import Path
import re
import shlex
import sqlite3
import subprocess
import time

from . import beegfs, folder_probe, pool_inventory_worker
from .collector import atomic_json
from .folder_scan import SSH_OPTIONS
from .folders import folder_directory, scan_locked
from .inventory import inventory_path
from .scan_import import fetch_report, report_lock


def supported(config):
    root = config.get('beegfs_path', '').rstrip('/')
    return (root.startswith('/mnt/beegfs/') and
            all(part not in ('', '.', '..') for part in root[1:].split('/')))


def worker_source(root, client_config):
    # Reuse the dashboard's parsers on the compute node, without installing
    # a package or sending a profile, credentials or other storage locations.
    parsers = (beegfs._ids, beegfs.parse_pools, folder_probe.parse_entries, folder_probe.placement_state)
    return ('from __future__ import annotations\n' +
            Path(pool_inventory_worker.__file__).read_text() + '\n' +
            '\n'.join(inspect.getsource(fn) for fn in parsers) +
            f'\nrun({root!r}, {client_config!r})\n')


def _submit(config):
    root = config.get('beegfs_path', '').rstrip('/')
    script = """#!/bin/bash
#SBATCH --job-name=beegfs_pool1
#SBATCH --partition=norm
#SBATCH --ntasks=1
#SBATCH --cpus-per-task=16
#SBATCH --mem=32G
#SBATCH --time=24:00:00
#SBATCH --output=pool1_%j.log
set -eu
umask 077
cd "$SLURM_SUBMIT_DIR"
python3 -I -u - <<'POOL1_PROGRAM'
""" + worker_source(root, config['beegfs_config']) + 'POOL1_PROGRAM\n'
    # Serialize the queue check and submission even across dashboard copies.
    remote = f'''set -eu
umask 077
test "$(id -un)" = {shlex.quote(config['account'])}
work="/scratch/cluster_scratch/$USER/beegfs_scan"
mkdir -p "$work"
cd "$work"
test "$(pwd -P)" = "$work"
exec 9>>.submit.lock
flock -n 9
queued=$(squeue -h -u "$USER" --name=beegfs_pool1,beegfs_scan,pool1_check -o %i)
if test -n "$queued"; then
    echo "A BeeGFS scan is already queued or running ($queued)." >&2
    exit 1
fi
sbatch --parsable'''
    result = subprocess.run(['ssh', '-T', *SSH_OPTIONS, config['hosts']['compute'], remote],
                            text=True, input=script, capture_output=True, timeout=45)
    job = result.stdout.strip().split(';', 1)[0]
    if result.returncode or not re.fullmatch(r'[1-9][0-9]{0,17}', job):
        raise ValueError(result.stderr.strip() or 'Could not confirm submission. Check squeue before retrying.')
    return job


def _progress(config, job):
    if not re.fullmatch(r'[1-9][0-9]{0,17}', job):
        raise ValueError('Invalid saved job number.')
    remote = f'''set -eu
test "$(id -un)" = {shlex.quote(config['account'])}
cd "/scratch/cluster_scratch/$USER/beegfs_scan"
sacct -j {job} -X -nP -o JobIDRaw,JobName,User,State
if test -f pool1_{job}.log; then tail -n 1 pool1_{job}.log; fi'''
    result = subprocess.run(['ssh', '-T', *SSH_OPTIONS, config['hosts']['compute'], remote],
                            capture_output=True, text=True, timeout=30, check=True)
    lines = result.stdout.splitlines()
    fields = lines[0].split('|') if lines else []
    if len(fields) != 4 or fields[:3] != [job, 'beegfs_pool1', config['account']]:
        raise ValueError('Waiting for Slurm to confirm this Pool 1 job.')
    state = fields[3].split(' ', 1)[0]
    if state == 'COMPLETED':
        return dict(job=job, state='ready')
    if state in ('FAILED','CANCELLED','TIMEOUT','OUT_OF_MEMORY','NODE_FAIL','BOOT_FAIL','DEADLINE','PREEMPTED',
                 'REVOKED','SPECIAL_EXIT'):
        return dict(job=job, state='failed')
    value = dict(job=job, state='queued' if state in ('PENDING','CONFIGURING') else 'running')
    progress = re.match(r'\d+s · (\d+) checked · (\d+) Pool 1 files · (\d+) folders · (\d+) gaps', lines[-1])
    if progress:
        value.update(zip(('checked','matched','folders','gaps'), map(int, progress.groups())))
    return value


class Pool1Scan:
    """Keep a private receipt so closing the tab cannot lose the submitted job."""

    def __init__(self, config, cache):
        if not supported(config):
            raise ValueError('Choose a folder under /mnt/beegfs in Profile & lab first.')
        self.config, self.cache = config, cache
        self.receipt = inventory_path(config, cache, '1').with_suffix('.job.json')

    def status(self):
        try:
            value = json.loads(self.receipt.read_text())
        except FileNotFoundError:
            return dict(state='idle')
        except (ValueError, OSError):
            return dict(state='failed')
        if (not isinstance(value, dict) or not isinstance(value.get('job'), str)
                or not re.fullmatch(r'[1-9][0-9]{0,17}', value['job'])
                or value.get('state') not in ('queued','running','ready','failed')
                or value.keys() - {'state','job','checked_at','checked','matched','folders','gaps'}
                or type(value.get('checked_at', 0)) not in (float,int)
                or any(type(value.get(k, 0)) is not int for k in ('checked','matched','folders','gaps'))):
            return dict(state='failed')
        return value

    def admission(self):
        return report_lock(self.receipt)

    def update(self, action, *, replace_ready=None):
        with self.admission() as acquired:
            if not acquired:
                if action == 'start':
                    raise ValueError('Another dashboard is already updating Pool 1.') from None
                return self.status()
            saved = self.status()
            if action == 'start':
                if replace_ready is not None and (saved['state'] != 'ready' or saved['job'] != replace_ready):
                    raise ValueError('There is no matching ready report to replace.')
                if saved['state'] in ('queued', 'running') or (saved['state'] == 'ready' and replace_ready is None):
                    return saved
                directory, _ = folder_directory(self.config, self.cache.parent)
                if scan_locked(directory):
                    raise ValueError('Wait for the current folder scan to finish.')
                value = dict(job=_submit(self.config), state='queued')
                atomic_json(self.receipt, value)
                return value
            if action != 'check':
                raise ValueError('Expected a Pool 1 scan action.')
            if saved['state'] in ('idle', 'failed') or (
                    saved['state'] != 'ready' and 0 <= time.time()-saved.get('checked_at', 0) < 30):
                return saved
            value = saved if saved['state'] == 'ready' else _progress(self.config, saved['job'])
            value['checked_at'] = time.time()
            atomic_json(self.receipt, value)
            if value['state'] == 'ready':
                try:
                    fetch_report(self.config, self.cache, value['job'], '1')
                except (EOFError, ValueError, OverflowError, sqlite3.IntegrityError) as exc:
                    # An invalid report cannot recover by downloading it again.
                    # A network failure leaves the receipt ready for retry.
                    atomic_json(self.receipt, dict(job=value['job'], state='failed'))
                    raise ValueError('Invalid Pool 1 report. The saved map is unchanged.') from exc
                self.receipt.unlink(missing_ok=True)
                return dict(state='idle')
            return value
