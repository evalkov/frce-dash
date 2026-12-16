from datetime import datetime, timezone
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

from frce_dashboard.collector import load_config
from frce_dashboard.sources import Sources


class ProjectHintsTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve() / 'lab'
        (self.root / 'projects').mkdir(parents=True)
        self.config = dict(load_config(Path(__file__).resolve().parents[1] / 'tests/fixtures/config.json'),
                           beegfs_path=str(self.root))
        self.sources = Sources(self.config)

    def probe(self):
        argv = dict(self.sources.commands('quotas'))['project_hints']
        self.assertEqual(argv[:3], ['python3', '-I', '-c'])
        return subprocess.check_output(argv, text=True, timeout=5)

    def hints(self):
        return self.sources._parse('quotas', 'project_hints', self.probe())

    def test_only_directories_found_under_the_root_are_opened(self):
        from frce_dashboard.project_hints import shallow_projects
        with patch('os.open', wraps=os.open) as opened:
            shallow_projects(str(self.root))
        self.assertEqual([c.args[0] for c in opened.call_args_list],[str(self.root),'projects'])

    def test_live_directory_sample_stops_at_three_levels(self):
        (self.root/'projects'/'project-alpha'/'new-job').mkdir(parents=True)
        (self.root/'projects'/'project-alpha'/'new-job'/'deeper').mkdir()
        (self.root/'active'/'run'/'batch').mkdir(parents=True)
        outside = self.root.parent/'outside'
        (outside/'secret').mkdir(parents=True)
        (self.root/'active'/'link').symlink_to(outside)
        (self.root/'__pycache__').mkdir()
        (self.root/'file').touch()
        (self.root/'alias').symlink_to(self.root/'projects'/'project-alpha')
        now = int(time.time())
        for name, age in [('projects', 120), ('projects/project-alpha/new-job', 15), ('projects/project-alpha', 30),
                          ('old', 8*86400), ('future', -3600), ('active/run/batch', 10),
                          ('active/run', 40), ('active', 50)]:
            folder = self.root/name
            folder.mkdir(exist_ok=True)
            os.utime(folder, (now-age, now-age))
        hints = self.hints()
        self.assertEqual(hints['root'], str(self.root))
        self.assertEqual([r['path'] for r in hints['rows']],
                         [str(self.root/p) for p in ['active/run/batch','projects/project-alpha/new-job',
                                                     'projects/project-alpha','active/run','active']])
        self.assertEqual(hints['rows'][0]['modified_at'], datetime.fromtimestamp(now-10, timezone.utc).isoformat())
        self.assertFalse(hints['partial'])

    def test_five_newest_survive_and_symlinked_scope_is_never_traversed(self):
        (self.root/'projects').rmdir()
        outside = self.root.parent / 'outside'
        (outside/'secret').mkdir(parents=True)
        (self.root/'projects').symlink_to(outside)
        for i in range(7):
            folder = self.root / str(i)
            folder.mkdir()
            when = time.time() - (100 - i)
            os.utime(folder, (when, when))
        hints = self.hints()
        self.assertFalse(hints['partial'])
        self.assertEqual([Path(row['path']).name for row in hints['rows']], ['6', '5', '4', '3', '2'])

    def test_shallow_sample_never_opens_level_three_and_stops_at_deadline(self):
        from frce_dashboard.project_hints import shallow_projects
        (self.root/'projects'/'project'/'job'/'deeper').mkdir(parents=True)
        with patch('os.open', wraps=os.open) as opened:
            result = shallow_projects(str(self.root))
        self.assertIn(str(self.root/'projects/project/job'), [row['path'] for row in result['rows']])
        self.assertNotIn('job', [call.args[0] for call in opened.call_args_list])
        with patch('time.monotonic', side_effect=[0, 3, 3]):
            result = shallow_projects(str(self.root))
        self.assertTrue(result['partial'])
        self.assertEqual(result['rows'], [])

    def test_entry_limit_in_one_scope_still_allows_the_other(self):
        (self.root/'busy').mkdir()
        for i in range(513):
            (self.root/'busy'/str(i)).touch()
        (self.root/'projects'/'recent').mkdir()
        hints = self.hints()
        self.assertTrue(hints['partial'])
        self.assertIn(str(self.root/'projects/recent'), [row['path'] for row in hints['rows']])

    def test_invalid_timestamp_in_a_hint_does_not_break_the_quota_batch(self):
        text = json.dumps(dict(root=str(self.root), partial=False, rows=[
            dict(path=str(self.root/'project'), modified=10**400)]))
        with self.assertRaises(ValueError):
            self.sources._parse('quotas', 'project_hints', text)

    def test_untrusted_response_cannot_escape_three_levels(self):
        for name in ('../outside', 'projects/p/job/deeper', 'p/../job', '__pycache__', 'p/__pycache__/job'):
            with self.subTest(name=name):
                text = json.dumps(dict(root=str(self.root), partial=False, rows=[
                    dict(path=str(self.root/name), modified=time.time())]))
                with self.assertRaises(ValueError):
                    self.sources._parse('quotas', 'project_hints', text)

    @patch('frce_dashboard.sources.collect_ssh')
    def test_failed_check_retains_hints_and_original_observation_after_restart(self, ssh):
        (self.root/'recent').mkdir()
        result = dict(stdout=self.probe(), exit_code=0, stderr='', timed_out=False, duration_ms=50,
                      observed_at='2026-12-15T12:00:00+00:00')
        ssh.return_value = {'project_hints': result}
        previous = self.sources('quotas')
        restarted = Sources(self.config)
        restarted.seed({'quotas': previous})
        result.update(exit_code=124, timed_out=True, observed_at='2026-12-15T13:00:00+00:00')
        data = restarted('quotas')['data']
        self.assertEqual(data['project_hints'], previous['data']['project_hints'])
        self.assertEqual(data['checks']['project_hints']['last_success_at'], '2026-12-15T12:00:00+00:00')
        self.assertEqual(data['checks']['project_hints']['state'], 'error')
