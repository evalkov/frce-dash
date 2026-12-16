"""Editable local dashboard settings and fixed, read-only FRCE discovery."""

from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import hashlib
import inspect
import json
import re

from . import collector
from .member_quota import validate_names
from .slurm import _absolute_path


_FIXED = {'home', 'scratch', 'local', 'beegfs'}
_EDITABLE = ('account', 'service_account', 'lab_group', 'beegfs_path', 'default_partitions',
             'cadence', 'capacity_thresholds')
_LIMITS = {'critical_free_percent', 'warning_free_percent'}


def _lab_name(path):
    name = path.rstrip('/').split('/')[-1]
    return name[:1].upper() + name[1:] + ' lab'


def profile_values(config):
    """Return the form fields only. SSH aliases and the fixed local mount stay server-side."""
    locations = {r['id']: r for r in config['locations']}
    return dict({k: deepcopy(config[k]) for k in _EDITABLE},
                lab_name=config.get('lab_name') or _lab_name(config['beegfs_path']),
                home=locations['home']['path'], scratch=locations['scratch']['path'],
                shares=[dict(label=r['label'], path=r['path']) for r in config['locations']
                        if r['id'] not in _FIXED])


def _label(value):
    if not isinstance(value, str) or not value.isprintable() or not 1 <= len(value.strip()) <= 80:
        raise ValueError('Use a display name of 1–80 printable characters')
    return value.strip()


def _path(value):
    if not isinstance(value, str) or len(value)>512 or value.strip()!=value:
        raise ValueError('Expected an absolute folder path')
    path = value.rstrip('/')
    if not path or _absolute_path(path) != path or '\\' in path:
        raise ValueError('Use an absolute folder path without traversal')
    return path


def _shares(config, shares):
    if not isinstance(shares, list) or len(shares)>12:
        raise ValueError('Specify up to 12 additional network shares')
    known = {r['path']: r for r in config['locations'] if r['id'] not in _FIXED}
    seen = set()
    for item in shares:
        if not isinstance(item, dict) or set(item) != {'label','path'}:
            raise ValueError('A share needs a name and a path')
        path = _path(item['path'])
        if (not path.startswith('/mnt/') or path=='/mnt/beegfs' or path.startswith('/mnt/beegfs/')
                or path in seen):
            raise ValueError('Use distinct network shares under /mnt outside BeeGFS')
        seen.add(path)
        if path in known:
            row = deepcopy(known[path])
        else:
            key = hashlib.sha256(path.encode()).hexdigest()[:12]
            row = dict(id='share-'+key, host=config['hosts']['storage'], path=path, aliases=[])
        row['label'] = _label(item['label'])
        yield row


def build_profile(config, values, *, discovered=None):
    """Build a configuration from an editable allowlist and a trusted local template."""
    if not isinstance(values, dict) or set(values) != set(_EDITABLE) | {'lab_name','home','scratch','shares'}:
        raise ValueError('Unexpected or missing profile fields')
    account, group, service = (values[k] for k in ('account','lab_group','service_account'))
    validate_names([account] if service=='' else [account,service])
    validate_names([group])
    home, scratch, root = (_path(values[k]) for k in ('home','scratch','beegfs_path'))
    fixed = {r['id']: deepcopy(r) for r in config['locations'] if r['id'] in _FIXED}
    homes = {'/home/'+account}
    if account==config['account']:
        homes.add(fixed['home']['path'])
    if discovered is not None:
        if discovered['account']!=account or group not in discovered['groups']:
            raise ValueError('Account and lab group must match the discovered FRCE identity')
        homes.add(discovered['home'])
    if home not in homes or scratch!='/scratch/cluster_scratch/'+account:
        raise ValueError('Home and shared scratch must belong to the configured account')
    if not root.startswith('/mnt/beegfs/'):
        raise ValueError('Choose a lab folder under /mnt/beegfs')
    partitions, cadence, limits = (values[k] for k in ('default_partitions','cadence','capacity_thresholds'))
    if (not isinstance(partitions,list) or not 1<=len(partitions)<=32 or
            any(not isinstance(p,str) or not re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.+-]{0,63}',p)
                for p in partitions) or len(set(partitions))!=len(partitions)):
        raise ValueError('Specify 1–32 distinct Slurm partition names')
    if not isinstance(cadence,dict) or any(type(n) is not int for n in cadence.values()):
        raise ValueError('Refresh intervals must be whole seconds')
    if (not isinstance(limits,dict) or set(limits)!=_LIMITS or
            any(type(n) not in (int,float) for n in limits.values())):
        raise ValueError('Expected warning and critical free percentages')
    result = {key:deepcopy(config[key]) for key in ('hosts','pool_labels','beegfs_config')}
    result.update({k:deepcopy(values[k]) for k in _EDITABLE}, beegfs_path=root)
    name = _label(values['lab_name'])
    # Preserve the exact configuration identity when saving the shipped defaults.
    if 'lab_name' in config or name!=_lab_name(root):
        result['lab_name'] = name
    for key, path in (('home',home),('beegfs',root),('scratch',scratch)):
        fixed[key]['path'] = path
    result['locations'] = [fixed['home'],fixed['beegfs'],fixed['scratch'],*_shares(config,values['shares'])]
    if 'local' in fixed:
        result['locations'].append(fixed['local'])
    return collector.validate_config(result)


def _candidates(groups, group, root):
    # Group-derived suggestions are a few exact paths, never a mount listing.
    candidates = [root] if group in groups else []
    for name in groups:
        match = re.fullmatch(r'ncif-cryoem-([A-Za-z0-9_-]+)-grp', name)
        if match:
            candidates.append('/mnt/beegfs/'+match[1])
    return list(dict.fromkeys(candidates))[:4]


def _remote():
    import grp
    import os
    import pwd
    import sys

    def accessible(path):
        return os.path.isdir(path) and os.access(path, os.R_OK | os.X_OK)

    me = pwd.getpwuid(os.geteuid())
    names = set()
    for gid in sorted(set(os.getgroups()) | {me.pw_gid})[:128]:
        try:
            name = grp.getgrgid(gid).gr_name
        except (KeyError, OSError):
            continue
        if re.fullmatch(r'[A-Za-z_][A-Za-z0-9_.-]{0,127}', name):
            names.add(name)
    result = dict(account=me.pw_name, uid=me.pw_uid, home=me.pw_dir, groups=sorted(names))
    spec = json.loads(sys.argv[1])
    if spec:
        result['accessible'] = [key for key,path in spec['shares'] if accessible(path)]
        roots = _candidates(result['groups'], spec['group'], spec['root'])
        result['beegfs_path'] = next((path for path in roots if accessible(path)), None)
    text = json.dumps(result)
    if len(text)>32768:
        sys.exit('FRCE identity report too large')
    print(text)


def _identity(host, spec):
    code = 'import json, re\n' + inspect.getsource(_candidates) + '\n' + inspect.getsource(_remote) + '\n_remote()'
    task = dict(key='identity', argv=['python3','-I','-c',code,json.dumps(spec)])
    try:
        response = collector.collect_ssh(host, [task], timeout=15)['identity']
        if (response['timed_out'] or response['exit_code'] or response['stderr'].strip()
                or len(response['stdout'])>32768):
            raise ValueError()
        item = json.loads(response['stdout'])
        validate_names([item['account']])
        if (type(item['uid']) is not int or not 0<item['uid']<2**32 or
                not isinstance(item['groups'],list) or len(item['groups'])>128):
            raise ValueError()
        for name in item['groups']:
            validate_names([name])
        item['home'] = _path(item['home'])
        return item
    except (OSError, ValueError, TypeError, KeyError, AttributeError, RecursionError):
        raise ValueError('Could not verify FRCE login on '+host+'. Check SSH access and try again.') from None


def discover_profile(config, lab_group=None):
    """Match both SSH identities and expose only bounded, verified suggestions."""
    collector.validate_config(config)
    if lab_group is not None:
        validate_names([lab_group])
    shares = [r for r in config['locations'] if r['id'] not in _FIXED
              and r['host']==config['hosts']['storage'] and _path(r['path']).startswith('/mnt/')][:12]
    root = _path(config['beegfs_path'])
    if not root.startswith('/mnt/beegfs/'):
        raise ValueError('Invalid configured BeeGFS lab path')
    spec = dict(root=root,group=config['lab_group'],shares=[(r['id'],r['path']) for r in shares])
    with ThreadPoolExecutor(max_workers=2) as workers:
        compute = workers.submit(_identity,config['hosts']['compute'],{})
        storage = workers.submit(_identity,config['hosts']['storage'],spec)
        a,b = compute.result(),storage.result()
    if (a['account'],a['uid'])!=(b['account'],b['uid']):
        raise ValueError('Compute and storage SSH aliases must use the same FRCE account')
    groups = sorted(set(a['groups']) & set(b['groups']))
    if lab_group is not None and lab_group not in groups:
        raise ValueError('Lab group membership could not be verified on both hosts')
    accessible = b.get('accessible',[])
    if not isinstance(accessible,list) or len(accessible)>12:
        raise ValueError('Invalid FRCE storage report')
    locations = [dict(id=r['id'],label=r['label'],path=r['path']) for r in shares if r['id'] in accessible]
    suggested = b.get('beegfs_path')
    if suggested not in _candidates(groups,spec['group'],root):
        suggested = None
    return dict(account=b['account'],home=b['home'],scratch='/scratch/cluster_scratch/'+b['account'],
                groups=groups,locations=locations,beegfs_path=suggested)
