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

    def inspect_scope(descriptor, parent, device):
        nonlocal partial
        if os.fstat(descriptor).st_dev != device:
            partial = True
            return
        with os.scandir(descriptor) as entries:
            for i, entry in enumerate(entries):
                if i >= 512:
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

    lab = os.open(root, flags)
    try:
        device = os.fstat(lab).st_dev
        for name in ('.', 'cryoem'):
            parent = root if name == '.' else root + '/cryoem'
            try:
                descriptor = os.open(name, flags, dir_fd=lab)
                try:
                    inspect_scope(descriptor, parent, device)
                finally:
                    os.close(descriptor)
            except OSError:
                partial = True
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
                os.path.dirname(path) not in (root, root+'/cryoem') or path == root+'/cryoem' or
                os.path.basename(path) == '__pycache__' or path in seen or
                type(when) not in (float, int) or not now-7*86400-60 <= when <= now+60):
            raise ValueError('Invalid project folder path or timestamp')
        seen.add(path)
        rows.append(dict(path=path, modified_at=datetime.fromtimestamp(when, timezone.utc).isoformat()))
    return dict(root=root, partial=payload['partial'], rows=rows)
