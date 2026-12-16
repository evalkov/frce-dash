"""Private current metadata index and a durable directory work queue."""

from contextlib import contextmanager
import json
import os
from pathlib import PurePosixPath
import sqlite3
import time


def file_uid(stamp):
    """Decode an observed file owner. Older stamps have no ownership evidence."""
    if isinstance(stamp,str):
        _,suffix,value=stamp.rpartition(':uid=')
        if suffix and len(value)<=10 and value.isascii() and value.isdecimal():
            uid=int(value)
            if uid<2**32:
                return uid
    return None


class FolderIndex:
    def __init__(self,path,root):
        self.path,self.root=path,root.rstrip('/')
        self.active=None
        path.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
        descriptor=os.open(path,os.O_CREAT|os.O_RDWR,0o600)
        os.fchmod(descriptor,0o600)
        os.close(descriptor)
        with self.connect() as db:
            db.execute('PRAGMA journal_mode=WAL')
            db.executescript('''
                CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY,value TEXT);
                CREATE TABLE IF NOT EXISTS directories (
                    path TEXT PRIMARY KEY,parent TEXT,scope TEXT,shallow INTEGER,
                    service INTEGER,identity TEXT,stamp TEXT,checked_at REAL,full_at REAL);
                CREATE INDEX IF NOT EXISTS directory_parent ON directories(parent);
                CREATE TABLE IF NOT EXISTS entries (
                    path TEXT PRIMARY KEY,parent TEXT,identity TEXT,allocated INTEGER,
                    logical INTEGER,modified REAL,stamp TEXT,placement TEXT,verified REAL);
                CREATE INDEX IF NOT EXISTS entry_parent ON entries(parent);
                CREATE TABLE IF NOT EXISTS pending (id INTEGER PRIMARY KEY AUTOINCREMENT,path TEXT UNIQUE);
                CREATE TABLE IF NOT EXISTS errors (path TEXT PRIMARY KEY,message TEXT);
                CREATE TABLE IF NOT EXISTS staged_files (
                    path TEXT PRIMARY KEY,parent TEXT,identity TEXT,allocated INTEGER,
                    logical INTEGER,modified REAL,stamp TEXT,placement TEXT,verified REAL);
                CREATE TABLE IF NOT EXISTS staged_children (path TEXT PRIMARY KEY,identity TEXT);
            ''')

    @contextmanager
    def connect(self):
        db=sqlite3.connect(self.path,timeout=20)
        db.row_factory=sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()

    def checked(self,path):
        if (not isinstance(path,str) or '\0' in path or '..' in PurePosixPath(path).parts
                or not (path==self.root or path.startswith(self.root+'/'))):
            raise ValueError('Index path is outside the lab root')
        return str(PurePosixPath(path))

    @staticmethod
    def _state(db):
        row=db.execute("SELECT value FROM metadata WHERE key='cycle'").fetchone()
        return json.loads(row[0]) if row else {}

    @staticmethod
    def _save(db,state):
        db.execute("INSERT OR REPLACE INTO metadata VALUES ('cycle',?)",(json.dumps(state),))

    def status(self,quick=False):
        with self.connect() as db:
            state=self._state(db)
            state['pending']=db.execute('SELECT COUNT(*) FROM pending').fetchone()[0]
            state['total']=state.get('completed',0)+state['pending']
            if not quick:
                state['known_directories']=db.execute('SELECT COUNT(*) FROM directories').fetchone()[0]
            return state

    def cycle_info(self):
        """Read only the saved cycle metadata for interactive views."""
        with self.connect() as db:
            return self._state(db)

    def begin(self,targets,scopes,full=False,now=None,background=False):
        now=time.time() if now is None else now
        targets=sorted(set(targets))
        with self.connect() as db:
            state=self._state(db)
            changed=bool(state and state.get('targets')!=targets)
            roots,rerouted=[],[]
            for scope in scopes:
                path=self.checked(scope['path'])
                old=db.execute('SELECT service,shallow FROM directories WHERE path=?',(path,)).fetchone()
                if old and (bool(old['service'])!=bool(scope['service']) or bool(old['shallow'])!=bool(scope['shallow'])):
                    db.execute('UPDATE directories SET service=?,stamp=NULL,full_at=NULL WHERE scope=?',(int(scope['service']),path))
                    db.execute('UPDATE directories SET shallow=? WHERE path=?',(int(scope['shallow']),path))
                    rerouted.append(path)
                db.execute('INSERT OR IGNORE INTO directories VALUES (?,?,?,?,?,NULL,NULL,NULL,NULL)',
                           (path,str(PurePosixPath(path).parent),path,int(scope['shallow']),int(scope['service'])))
                roots.append(path)
            resume=state.get('active') and not changed and not (full and state['mode']!='full')
            if not resume:
                weekly=not background and state.get('last_full_at') and now-state['last_full_at']>=7*86400
                mode='full' if full or changed or not state.get('last_full_at') or weekly else 'incremental'
                state=dict(active=True,mode=mode,started=now,completed=0,targets=targets,
                           last_full_at=state.get('last_full_at'),last_full_complete=state.get('last_full_complete',False),
                           metrics={})
                db.execute('DELETE FROM pending')
                if changed:
                    db.execute('UPDATE directories SET stamp=NULL,full_at=NULL')
                    db.execute('UPDATE entries SET verified=0')
                db.execute('INSERT OR IGNORE INTO pending(path) SELECT path FROM directories ORDER BY length(path),path')
            else:
                for path in roots:
                    db.execute('INSERT OR IGNORE INTO pending(path) SELECT path FROM directories WHERE path=? AND (checked_at IS NULL OR stamp IS NULL)',(path,))
                for path in rerouted:
                    db.execute('INSERT OR IGNORE INTO pending(path) SELECT path FROM directories WHERE scope=? ORDER BY length(path),path',(path,))
            db.execute('DELETE FROM staged_files')
            db.execute('DELETE FROM staged_children')
            self._save(db,state)
        return self.status(quick=background)

    def tasks(self,limit=64):
        with self.connect() as db:
            return [dict(r) for r in db.execute('SELECT d.* FROM pending p JOIN directories d ON d.path=p.path ORDER BY p.id LIMIT ?',(limit,))]

    def files(self,parent=None):
        with self.connect() as db:
            query='SELECT * FROM entries'+(' WHERE parent=?' if parent else '')+' ORDER BY path'
            for row in db.execute(query,(parent,) if parent else ()):
                yield dict(row)

    def stage(self,path):
        self.active=self.checked(path)
        with self.connect() as db:
            db.execute('DELETE FROM staged_files')
            db.execute('DELETE FROM staged_children')

    def _child(self,path):
        path=self.checked(path)
        if str(PurePosixPath(path).parent)!=self.active:
            raise ValueError('Record is outside the active directory')
        return path

    def stage_files(self,records):
        rows=[]
        for r in records:
            path=self._child(r['path'])
            if not all(0<=int(r[k])<2**63 for k in ('allocated','logical')):
                raise ValueError('Invalid indexed file allocation')
            if r['placement'] not in ('pool1','watch'):
                raise ValueError('Invalid indexed placement')
            stamp=str(r['stamp'])
            uid=r.get('uid')
            if uid is not None:
                if type(uid) is not int or not 0<=uid<2**32:
                    raise ValueError('Invalid indexed file owner')
                if ':uid=' not in stamp:
                    stamp+=':uid='+str(uid)
                elif file_uid(stamp)!=uid:
                    raise ValueError('Indexed file owner disagrees with its stamp')
            rows.append((path,self.active,str(r['identity']),int(r['allocated']),int(r['logical']),
                         float(r['modified']),stamp,r['placement'],float(r['verified'])))
        with self.connect() as db:
            db.executemany('INSERT OR REPLACE INTO staged_files VALUES (?,?,?,?,?,?,?,?,?)',rows)

    def stage_children(self,records):
        with self.connect() as db:
            db.executemany('INSERT OR REPLACE INTO staged_children VALUES (?,?)',
                           [(self._child(r['path']),str(r['identity'])) for r in records])

    @staticmethod
    def _remove(db,path):
        prefix=path+'/'
        parameters=(path,prefix,path+'0')
        count=db.execute('SELECT COUNT(*) FROM pending WHERE path=? OR (path>=? AND path<?)',parameters).fetchone()[0]
        db.execute('DELETE FROM entries WHERE parent=? OR (parent>=? AND parent<?)',parameters)
        for table in ('directories','pending','errors'):
            db.execute(f'DELETE FROM {table} WHERE path=? OR (path>=? AND path<?)',parameters)
        return count

    def commit(self,path,stamp,full,listed,now=None,enqueue_existing=True):
        now=time.time() if now is None else now
        if self.active!=path:
            raise ValueError('Directory staging mismatch')
        with self.connect() as db:
            directory=db.execute('SELECT * FROM directories WHERE path=?',(path,)).fetchone()
            state=self._state(db)
            removed=0
            if listed and not directory['shallow']:
                children={r['path']:r['identity'] for r in db.execute('SELECT * FROM staged_children')}
                old={r['path']:r['identity'] for r in db.execute('SELECT path,identity FROM directories WHERE parent=? AND scope=?',(path,directory['scope']))}
                for child,identity in old.items():
                    if child not in children or (identity is not None and identity!=children[child]):
                        removed+=self._remove(db,child)
                for child,identity in children.items():
                    inserted=db.execute('INSERT OR IGNORE INTO directories VALUES (?,?,?,0,?,?,NULL,NULL,NULL)',
                                        (child,path,directory['scope'],directory['service'],identity)).rowcount
                    # A priority pass can finish a child before listing its parent.
                    # Keep the existing queue position or completion in that case.
                    if enqueue_existing or inserted:
                        db.execute('INSERT OR IGNORE INTO pending(path) VALUES (?)',(child,))
            db.execute('DELETE FROM entries WHERE parent=?',(path,))
            db.execute('INSERT INTO entries SELECT * FROM staged_files')
            db.execute('UPDATE directories SET stamp=?,checked_at=?,full_at=CASE WHEN ? THEN ? ELSE full_at END WHERE path=?',
                       (stamp,now,int(full),now,path))
            db.execute('DELETE FROM errors WHERE path=?',(path,))
            db.execute('DELETE FROM pending WHERE path=?',(path,))
            state['completed']+=1+removed
            self._save(db,state)
        self.active=None

    def remove(self,path):
        with self.connect() as db:
            state=self._state(db)
            state['completed']+=self._remove(db,self.checked(path))
            self._save(db,state)

    def fail(self,path,message):
        with self.connect() as db:
            db.execute('INSERT OR REPLACE INTO errors VALUES (?,?)',(self.checked(path),str(message)[:1000]))
            db.execute('UPDATE directories SET stamp=NULL WHERE path=?',(path,))
            removed=db.execute('DELETE FROM pending WHERE path=?',(path,)).rowcount
            state=self._state(db)
            state['completed']+=removed
            self._save(db,state)

    def fail_account(self,service,message):
        with self.connect() as db:
            state=self._state(db)
            state['completed']+=db.execute('SELECT COUNT(*) FROM pending p JOIN directories d ON d.path=p.path WHERE d.service=?',(int(service),)).fetchone()[0]
            db.execute('INSERT OR REPLACE INTO errors SELECT DISTINCT scope,? FROM directories WHERE service=?',(str(message)[:1000],int(service)))
            db.execute('DELETE FROM pending WHERE path IN (SELECT path FROM directories WHERE service=?)',(int(service),))
            db.execute('UPDATE directories SET stamp=NULL WHERE service=?',(int(service),))
            self._save(db,state)

    def finish(self,now=None):
        with self.connect() as db:
            if db.execute('SELECT COUNT(*) FROM pending').fetchone()[0]:
                return
            state=self._state(db)
            state.update(active=False,finished=time.time() if now is None else now)
            if state['mode']=='full':
                state['last_full_at']=state['finished']
                state['last_full_complete']=not db.execute('SELECT COUNT(*) FROM errors').fetchone()[0]
            self._save(db,state)

    def gaps(self):
        with self.connect() as db:
            rows=[dict(r) for r in db.execute('SELECT * FROM errors LIMIT 10001')]
            rows.extend(dict(path=r[0],message='Not checked in this update yet') for r in db.execute('SELECT path FROM pending LIMIT 10001'))
            if len(rows)>10000:
                return [dict(path=self.root,message='Inventory coverage is incomplete; many folders remain pending')]
            return rows

    def is_pending(self,path):
        with self.connect() as db:
            return db.execute('SELECT 1 FROM pending WHERE path=?',(path,)).fetchone() is not None

    def metrics(self,values):
        with self.connect() as db:
            state=self._state(db)
            for key,value in values.items():
                state['metrics'][key]=state['metrics'].get(key,0)+int(value)
            self._save(db,state)

    def evidence(self,since):
        with self.connect() as db:
            state=self._state(db)
            scopes=[dict(r) for r in db.execute('''SELECT scope AS path,MIN(checked_at) AS oldest_check,
                MAX(checked_at) AS newest_check,MIN(full_at) AS oldest_full_check,
                SUM(checked_at IS NULL) AS unindexed FROM directories GROUP BY scope''')]
            reused=db.execute('SELECT COUNT(*) FROM entries WHERE verified<?',(since,)).fetchone()[0]
            stale=db.execute('SELECT COUNT(*) FROM directories WHERE checked_at IS NULL OR checked_at<?',(since,)).fetchone()[0]
            return dict(mode=state.get('mode','full'),estimated=state.get('mode')=='incremental' or bool(stale or reused or state.get('active')),
                        last_full_at=state.get('last_full_at'),last_full_complete=state.get('last_full_complete',False),
                        scope_dates=scopes,cached_files=reused,metrics=state.get('metrics',{}),
                        unfinished=state.get('active',False))
