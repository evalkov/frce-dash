"""Small, all-pool directory entry activity hints independent of the file index."""

from datetime import datetime, timezone
import inspect
import json
import os
import time


def shallow_projects(root):
    import stat

    if os.path.realpath(root) != root:
        raise ValueError('Invalid lab root or symlinked path')
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    partial = False
    candidates = []
    now = time.time()
    deadline = time.monotonic() + 2

    def inspect_scope(descriptor, parent, device, depth):
        nonlocal partial
        if os.fstat(descriptor).st_dev != device:
            partial = True
            return
        # Check the lab root and the optional cryoem directory. Sample recently changed
        # branches below them. Never open the directories at level three.
        primary = parent in (root, root+'/cryoem')
        limit = 512 if primary else 64
        recent = []
        with os.scandir(descriptor) as entries:
            for i, entry in enumerate(entries):
                if i >= limit or time.monotonic() >= deadline:
                    partial = True
                    break
                if entry.name == '__pycache__' or (parent == root and entry.name == 'cryoem'):
                    continue
                try:
                    info = entry.stat(follow_symlinks=False)
                except OSError:
                    partial = True
                    continue
                if not stat.S_ISDIR(info.st_mode):
                    continue
                if info.st_dev != device or not entry.name.isprintable():
                    partial = True
                    continue
                if now - 7*86400 <= info.st_mtime <= now:
                    candidates.append((info.st_mtime, parent + '/' + entry.name))
                    if depth < 2:
                        recent.append((-info.st_mtime, entry.name))
        branches = ['cryoem'] if depth == 0 else []
        branches.extend(name for _,name in sorted(recent)[:4 if depth==1 and primary else 2])
        for name in branches:
            if time.monotonic() >= deadline:
                partial = True
                break
            try:
                child = os.open(name, flags, dir_fd=descriptor)
                try:
                    inspect_scope(child, parent + '/' + name, device, depth+1)
                finally:
                    os.close(child)
            except FileNotFoundError:
                if depth or name != 'cryoem':
                    partial = True
            except OSError:
                partial = True

    lab = os.open(root, flags)
    try:
        inspect_scope(lab, root, os.fstat(lab).st_dev, 0)
    finally:
        os.close(lab)
    candidates.sort(key=lambda item: (-item[0], item[1]))
    return dict(root=root, partial=partial, rows=[dict(path=path, modified=when) for when, path in candidates[:5]])


def project_hints_argv(root):
    program = ('import json, os, sys, time\n' + inspect.getsource(shallow_projects) +
               '\nprint(json.dumps(shallow_projects(sys.argv[1])))')
    return ['python3', '-I', '-c', program, root.rstrip('/')]


def parse_project_hints(text, root):
    root = root.rstrip('/')
    payload = json.loads(text)
    if (not isinstance(payload, dict) or payload.get('root') != root or
            not isinstance(payload.get('partial'), bool) or
            not isinstance(payload.get('rows'), list) or len(payload['rows']) > 5):
        raise ValueError('Invalid project folder observation')
    now, seen, rows = time.time(), set(), []
    for row in payload['rows']:
        path, when = row['path'], row['modified']
        if (not isinstance(path, str) or not path.isprintable() or os.path.normpath(path) != path or
                not path.startswith(root+'/') or path == root+'/cryoem' or
                path.count('/') > root.count('/')+3 or '__pycache__' in path[len(root)+1:].split('/') or path in seen or
                type(when) not in (float, int) or not now-7*86400-60 <= when <= now+60):
            raise ValueError('Invalid project folder path or timestamp')
        seen.add(path)
        rows.append(dict(path=path, modified_at=datetime.fromtimestamp(when, timezone.utc).isoformat()))
    return dict(root=root, partial=payload['partial'], rows=rows)
