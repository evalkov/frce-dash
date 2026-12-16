import contextlib
import io
import json
import subprocess
import unittest
from unittest.mock import patch

from frce_dashboard.cluster_users import cluster_users_argv, normalize_cluster_users


def job(user='alice', partition='gpu', state='RUNNING', allocated='cpu=4', requested='cpu=20'):
    return dict(user_name=user, partition=partition, job_state=[state],
                tres_alloc_str=allocated, tres_req_str=requested,
                job_id=987654321, name='private-name', nodes='private-node',
                command='private-command', current_working_directory='/private-project')


def row(**changes):
    values = dict(user='alice', partition='gpu', running=1, pending=0, cpus=4, gpus=0,
                  models={}, pending_cpus=0, pending_gpus=0)
    return dict(values, **changes)


class ClusterUsersTests(unittest.TestCase):
    def execute(self, result, out):
        argv = cluster_users_argv()
        self.assertEqual(argv[:3], ['python3', '-I', '-c'])
        self.assertEqual(len(argv), 4)
        with patch('subprocess.run', side_effect=[result]) as run, contextlib.redirect_stdout(out):
            exec(argv[3], {})
        run.assert_called_once()
        self.assertEqual(run.call_args.args[0], ['squeue', '--all', '--json'])
        self.assertTrue(0 < run.call_args.kwargs['timeout'] < 8)
        self.assertEqual(run.call_args.kwargs['stdout'], subprocess.PIPE)
        self.assertEqual(run.call_args.kwargs['stderr'], subprocess.PIPE)

    def probe(self, payload):
        out = io.StringIO()
        self.execute(subprocess.CompletedProcess([], 0, stdout=json.dumps(payload).encode(), stderr=b''), out)
        self.assertNotIn('private-', out.getvalue())
        self.assertNotIn('987654321', out.getvalue())
        return normalize_cluster_users(out.getvalue())

    def test_running_and_pending_stay_separate_across_users_and_exact_partitions(self):
        jobs = [job(allocated='cpu=16,mem=48G,node=1,gres/gpu=4,gres/gpu:v100=4'),
                job(allocated='cpu=2,gres/gpu=1'), job(allocated='cpu=8,gres/gpu:l40s=2'),
                job(state='PENDING', requested='cpu=64,gres/gpu=8,gres/gpu:a100=8'),
                job(partition='gpu,short', state='PENDING', requested='cpu=10'),
                dict(job('bob'), job_state='RUNNING'),
                job(state='SUSPENDED'), job(state='COMPLETING')]
        result = self.probe(dict(jobs=jobs))
        self.assertEqual(result['other_records'], 2)
        self.assertCountEqual(result['rows'], [
            row(running=3, pending=1, cpus=26, gpus=7, models={'v100':4,'gpu':1,'l40s':2},
                pending_cpus=64, pending_gpus=8),
            row(partition='gpu,short', running=0, pending=1, cpus=0, pending_cpus=10),
            row(user='bob')])

    def test_large_queue_counts_records_and_returns_only_totals(self):
        jobs = [job(), job(allocated='cpu=16,gres/gpu=2'), job(state='PENDING')] * 1000
        self.assertEqual(self.probe(dict(jobs=jobs))['rows'], [
            row(running=2000, pending=1000, cpus=20000, gpus=2000, models={'gpu':2000}, pending_cpus=20000)])
        self.assertEqual(self.probe(dict(jobs=[])), dict(rows=[], other_records=0))

    def test_unknown_counts_are_independent_and_never_use_the_opposite_tres(self):
        jobs = [job(allocated='cpu=8,gres/gpu=1'), job(allocated='cpu=4,gres/gpu=2,gres/gpu:l40s=3'),
                job(state='PENDING', requested='cpu=?,gres/gpu=4'), job('bob', allocated=None),
                job('bob', state='PENDING', requested=None)]
        self.assertCountEqual(self.probe(dict(jobs=jobs))['rows'], [
            row(running=2, pending=1, cpus=12, gpus=None, pending_cpus=None, pending_gpus=4),
            row(user='bob', pending=1, cpus=None, gpus=None, pending_cpus=None, pending_gpus=None)])

    def test_failed_or_invalid_remote_results_never_emit_private_output(self):
        for data, stderr, status in [
            ({'jobs':[job()]}, 'private-diagnostic', 0), ({'jobs':[job()]}, '', 1),
            ({'jobs':[], 'errors':['private-error']}, '', 0), ({'jobs':[None]}, '', 0),
            ({'jobs':[job('/private-user')]}, '', 0), ({'jobs':[job(partition='private-part\n')]}, '', 0),
            ({'jobs':[job(allocated='cpu=4,gres/gpu:/private-model=1')]}, '', 0)]:
            with self.subTest(data=data):
                out = io.StringIO()
                with self.assertRaises(SystemExit) as error:
                    self.execute(subprocess.CompletedProcess([], status, json.dumps(data), stderr), out)
                self.assertNotIn('private', str(error.exception))
                self.assertEqual(out.getvalue(), '')

    def test_timeout_and_broken_json_return_only_generic_failure(self):
        for failure in [subprocess.TimeoutExpired('private-command', 6, output=b'private-partial'),
                        subprocess.CompletedProcess([], 0, b'private-truncated', b'')]:
            out = io.StringIO()
            with self.assertRaises(SystemExit) as error:
                self.execute(failure, out)
            self.assertNotIn('private', str(error.exception))
            self.assertEqual(out.getvalue(), '')

    def test_reject_unexpected_fields_duplicate_rows_and_impossible_totals(self):
        bad_rows = [row(job_id=5), row(user='/secret'), row(partition='gpu,,cpu'), row(running=False),
                    row(pending=-1), row(cpus=1.5), row(running=0), row(pending_cpus=1),
                    row(models={'v100':1}), row(gpus=1), row(gpus=True,models={'gpu':1}),
                    row(gpus=None, models={'gpu':1}), row(gpus=1, models={'/secret':1})]
        invalid = [dict(rows=[item], other_records=0) for item in bad_rows]
        invalid += [dict(rows=[row(), row()], other_records=0), dict(rows=[], other_records=-1),
                    dict(rows=[row()], other_records=200000), dict(rows=[], other_records=0, jobs=[]),
                    {'jobs':[]}, None]
        for report in invalid:
            with self.subTest(report=report), self.assertRaises(ValueError):
                normalize_cluster_users(json.dumps(report))
