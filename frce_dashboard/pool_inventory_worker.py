"""Pool 1 metadata walk. The submitter sends this program to a CPU allocation."""

from collections import deque
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from datetime import datetime
import gzip
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import time

if __package__:
    from .beegfs import parse_pools
    from .folder_probe import parse_entries, placement_state


GIB = 1024**3
WORKERS = 16
BATCH = 1024


def pool_targets(command):
    result = subprocess.run(command + ['--liststoragepools'], check=True, timeout=60,
                            capture_output=True, text=True)
    pools = parse_pools(result.stdout)
    targets = next((p['target_ids'] for p in pools if p['id'] == 1), [])
    if result.stderr.strip() or not targets:
        raise ValueError('Could not verify Pool 1 storage targets.')
    return set(targets)


def placements(command, paths, targets):
    # A missing file can shift every subsequent record. Never zip a partial
    # reply to the original paths. Split the failed batch to isolate races.
    result = subprocess.run(command + ['--getentryinfo', '--nomappings', '--null', '-'],
                            input=b'\0'.join(map(os.fsencode, paths)) + b'\0',
                            capture_output=True, timeout=120)
    try:
        if result.returncode or result.stderr.strip():
            raise ValueError('Incomplete placement query')
        entries = parse_entries(result.stdout.decode('utf-8', 'replace'), len(paths))
    except ValueError:
        if len(paths) > 1 and result.stdout:
            split = len(paths) // 2
            yield from placements(command, paths[:split], targets)
            yield from placements(command, paths[split:], targets)
        else:
            for path in paths:
                yield path, 'unmeasured'
        return
    for path, entry in zip(paths, entries):
        yield path, placement_state(entry, targets)


def scan_chunk(dirs, device, command, targets):
    """Batch across small directories, keeping at most one query per worker."""
    todo, batch, direct, gaps = list(dirs), [], {}, []
    checked = visited = linked = unknown = 0
    stop = time.monotonic() + 3

    def flush():
        nonlocal linked, unknown
        for path, state in placements(command, batch, targets):
            if state == 'other':
                continue
            if state != 'pool1':
                gaps.append(('unverified placement', path))
                unknown += 1
                continue
            try:
                st = os.lstat(path)
            except OSError as exc:
                gaps.append((exc.strerror, path))
                continue
            if st.st_dev != device or not stat.S_ISREG(st.st_mode):
                gaps.append(('file changed during scan', path))
                continue
            disk = st.st_blocks * 512
            if not disk:
                # A stripe pattern alone does not mean the file uses space.
                continue
            row = direct.setdefault(os.path.dirname(path), [0, 0, 0])
            row[0] += disk
            row[1] += 1
            row[2] = max(row[2], st.st_mtime)
            if st.st_nlink > 1:
                linked += disk
        batch.clear()

    while todo and time.monotonic() < stop:
        path = todo.pop()
        try:
            st = os.lstat(path)
            if st.st_dev != device or not stat.S_ISDIR(st.st_mode):
                gaps.append(('changed directory or other filesystem', path))
                continue
            iterator = os.scandir(path)
        except OSError as exc:
            gaps.append((exc.strerror, path))
            continue
        with iterator:
            visited += 1
            while True:
                try:
                    entry = next(iterator)
                except StopIteration:
                    break
                except OSError as exc:
                    gaps.append((exc.strerror, path))
                    break
                try:
                    if entry.is_dir(follow_symlinks=False):
                        todo.append(entry.path)
                    elif entry.is_file(follow_symlinks=False):
                        batch.append(entry.path)
                        checked += 1
                except OSError as exc:
                    gaps.append((exc.strerror, entry.path))
                if len(batch) == BATCH:
                    flush()
    if batch:
        flush()
    return direct, gaps, todo, visited, checked, linked, unknown


def walk(root, command, targets, workers, deadline):
    device = os.lstat(root).st_dev
    pending, running = deque([root]), set()
    direct, gaps = {}, []
    checked = visited = matched = linked = unknown = 0
    start = time.monotonic()
    next_note = start + 60
    with ThreadPoolExecutor(max_workers=workers) as pool:
        while running or pending:
            while pending and len(running) < workers * 2 and time.monotonic() < deadline:
                count = max(1, min(64, len(pending) // (workers * 4)))
                dirs = [pending.popleft() for _ in range(count)]
                running.add(pool.submit(scan_chunk, dirs, device, command, targets))
            if not running:
                break
            done, running = wait(running, return_when=FIRST_COMPLETED)
            for job in done:
                rows, errors, todo, n_dirs, n_files, hardlinks, unverified = job.result()
                direct.update(rows)
                matched += sum(row[1] for row in rows.values())
                gaps.extend(errors)
                pending.extend(todo)
                visited += n_dirs
                checked += n_files
                linked += hardlinks
                unknown += unverified
            if time.monotonic() >= next_note:
                elapsed = time.monotonic() - start
                print(f'{elapsed:.0f}s · {checked} checked · {matched} Pool 1 files · '
                      f'{visited} folders · {len(gaps)} gaps · {checked/elapsed:.0f} files/s', flush=True)
                next_note = time.monotonic() + 60
    if not visited or (checked and checked == unknown):
        raise ValueError('No usable folder or placement readings.')
    info = dict(checked_files=checked, checked_dirs=visited, unverified=unknown,
                unreadable=len(gaps), pending=len(pending), partial=bool(pending),
                linked_gib=round(linked/GIB, 1))
    gaps.extend(('not scanned: time limit', path) for path in pending)
    return direct, gaps, info


def clean(path):
    return path.replace('\\', '\\\\').replace('\t', '\\t').replace('\n', '\\n')


def day(stamp):
    return time.strftime('%Y-%m-%d', time.localtime(stamp)) if stamp else '-'


def write_report(out, root, job, targets, direct, gaps, info):
    # Keep only paths to verified files. Empty branches from other pools
    # would otherwise dominate search results and folder counts.
    totals = {root: [0, 0, 0]}
    for path, (size, files, newest) in direct.items():
        while True:
            row = totals.setdefault(path, [0, 0, 0])
            row[0] += size
            row[1] += files
            row[2] = max(row[2], newest)
            if path == root:
                break
            path = os.path.dirname(path)
    encoding = dict(encoding='utf-8', errors='surrogateescape')
    with (out / 'errors.tsv').open('w', **encoding) as report:
        for reason, path in gaps:
            report.write(f'{clean(reason)}\t{clean(path)}\n')
    with (out / 'folders_direct.tsv').open('w', **encoding) as report:
        report.write('GiB\tfiles\tnewest_file\tpath\n')
        for path, (size, files, newest) in direct.items():
            if size > GIB:
                report.write(f'{size/GIB:.2f}\t{files}\t{day(newest)}\t{clean(path)}\n')
    with gzip.open(out / 'all_dirs.tsv.gz', 'wt', compresslevel=4, **encoding) as report:
        report.write('direct_bytes\ttotal_bytes\tdirect_files\ttotal_files\tnewest_file\tpath\n')
        for path in sorted(totals):
            own, n, _ = direct.get(path, (0, 0, 0))
            size, files, newest = totals[path]
            report.write(f'{own}\t{size}\t{n}\t{files}\t{day(newest)}\t{clean(path)}\n')
    size, files, _ = totals[root]
    info.update(pool='1', root=root, job=job, targets=sorted(targets),
                finished=datetime.now().astimezone().isoformat(timespec='seconds'),
                folders=len(totals), files=files, bytes=size, gib=round(size/GIB, 1),
                big_direct=sum(row[0] > GIB for row in direct.values()),
                big_total=sum(row[0] > GIB for row in totals.values()))
    # The importer requires this completion marker, written last.
    (out / 'pool1.json').write_text(json.dumps(info), encoding='utf-8')
    print(f'Finished · {size/GIB:.1f} GiB · {files} Pool 1 files · {len(totals)} folders · {len(gaps)} gaps')


def run(root, client_config):
    job = os.environ['SLURM_JOB_ID']
    # FRCE can route short norm pilots to the CPU-only short partition.
    if os.environ['SLURM_JOB_PARTITION'] not in ('norm', 'short') or not job.isdigit():
        raise ValueError('Expected an FRCE CPU job.')
    work = '/scratch/cluster_scratch/' + os.environ['USER'] + '/beegfs_scan'
    if os.getcwd() != work or not root.startswith('/mnt/beegfs/') or os.path.realpath(root) != root:
        raise ValueError('Unexpected scratch location or BeeGFS root.')
    workers = min(WORKERS, int(os.environ['SLURM_CPUS_PER_TASK']))
    command = ['/usr/bin/beegfs-ctl', '--cfgFile='+client_config, '--sysNoEnterpriseFeatureMsg=true']
    targets = pool_targets(command)
    print(f'Checking {len(targets)} Pool 1 targets with {workers} workers', flush=True)
    data = walk(root, command, targets, workers, time.monotonic()+23*3600)
    if pool_targets(command) != targets:
        raise ValueError('Pool 1 membership changed during this scan. Please run it again.')
    out = Path(work) / ('pool1_results_' + job)
    out.mkdir(mode=0o700)
    write_report(out, root, job, targets, *data)
