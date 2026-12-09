from copy import deepcopy
import unittest

from frce_dashboard.slurm import normalize_nodes, normalize_jobs, normalize_policy, parse_gres


def node(**overrides):
    value = dict(name='cn-test', partitions=['gpu'], state=['MIXED'], reason='',
                 cpus=32, effective_cpus=32, alloc_cpus=8, real_memory=100000, alloc_memory=1000,
                 tres='cpu=32,gres/gpu=4,gres/gpu:l40s=4',
                 tres_used='cpu=8,gres/gpu=2,gres/gpu:l40s=2',
                 gres='gpu:l40s:4(S:0-1)', gres_used='gpu:l40s:2(IDX:0,2)', gres_drained='N/A')
    value.update(overrides)
    return value


class SlurmTests(unittest.TestCase):
    def test_maintenance_preserves_running_allocations_but_excludes_unused(self):
        data = normalize_nodes({'nodes': [node(state=['MIXED', 'DRAIN'], reason='maint')]})
        n = data['nodes'][0]
        self.assertEqual(n['category'], 'maintenance')
        self.assertEqual(n['cpu']['allocated'], 8)
        self.assertEqual(n['cpu']['candidate'], 0)
        self.assertEqual(n['gpu'], dict(total=4, allocated=2, candidate=0, unavailable=2, unknown=0))

    def test_other_drains_are_not_called_maintenance(self):
        n = normalize_nodes({'nodes': [node(state=['MIXED', 'DRAIN'], reason='ECC errors') ]})['nodes'][0]
        self.assertEqual(n['category'], 'drained')
        self.assertEqual(n['gpu']['candidate'], 0)

    def test_partition_membership_does_not_duplicate_node(self):
        n = node(partitions=['norm', 'short', 'gpu'])
        data = normalize_nodes({'nodes': [n, deepcopy(n)]})
        self.assertEqual(len(data['nodes']), 1)
        self.assertEqual(data['nodes'][0]['gpu']['total'], 4)

    def test_reserved_planned_or_cpu_saturated_gpus_are_not_candidates(self):
        for changes in [dict(state=['IDLE', 'RESERVED']), dict(state=['MIXED', 'PLANNED']),
                        dict(alloc_cpus=32), dict(alloc_memory=100000)]:
            with self.subTest(changes=changes):
                n = normalize_nodes({'nodes': [node(**changes)]})['nodes'][0]
                self.assertEqual(n['gpu']['candidate'], 0)
                self.assertEqual(n['gpu']['unavailable'], 2)

    def test_unknown_memory_does_not_become_unconditional_gpu_availability(self):
        n = node()
        del n['alloc_memory']
        parsed = normalize_nodes({'nodes': [n]})['nodes'][0]
        self.assertEqual(parsed['gpu']['candidate'], 0)
        self.assertEqual(parsed['gpu']['unknown'], 2)
        self.assertEqual(parsed['cpu']['candidate'], 0)
        self.assertEqual(parsed['cpu']['unknown'], 24)

    def test_effective_cpu_capacity_and_memory_must_reconcile(self):
        for changes in [dict(effective_cpus=1000), dict(alloc_memory=100001)]:
            with self.subTest(changes=changes):
                parsed = normalize_nodes({'nodes':[node(**changes)]})['nodes'][0]
                self.assertEqual(parsed['cpu']['candidate'], 0)
                self.assertEqual(parsed['gpu']['candidate'], 0)
                self.assertTrue(parsed['diagnostics'])

    def test_inconsistent_typed_gpu_allocations_cannot_inflate_model_candidates(self):
        for used in ('cpu=8,gres/gpu=4,gres/gpu:l40s=1', 'cpu=8,gres/gpu=2,gres/gpu:l40s=3'):
            parsed = normalize_nodes({'nodes':[node(tres_used=used)]})['nodes'][0]
            self.assertEqual(parsed['gpu']['candidate'], 0)
            self.assertEqual(parsed['gpus'][0]['candidate'], 0)
            self.assertIsNone(parsed['gpu']['allocated'])
            self.assertTrue(parsed['diagnostics'])

    def test_generic_and_typed_gres_are_not_counted_twice(self):
        parsed = normalize_nodes({'nodes':[node(tres='cpu=32', gres='gpu:4,gpu:l40s:4') ]})['nodes'][0]
        self.assertEqual(parsed['gpu']['total'], 4)

    def test_gres_index_commas_and_hyphenated_models(self):
        self.assertEqual(parse_gres('gpu:l40s-ada:2(IDX:0,2),gpu:a100:1(IDX:1)'), {'l40s-ada': 2, 'a100': 1})
        self.assertEqual(parse_gres('gpu:0'), {})

    def test_untyped_allocation_is_assigned_only_when_model_is_unambiguous(self):
        parsed = normalize_nodes({'nodes': [node(tres_used='cpu=8,gres/gpu=2', gres_used='gpu:2(IDX:0,1)')]})['nodes'][0]
        self.assertEqual(parsed['gpus'][0]['allocated'], 2)
        self.assertEqual(parsed['gpu']['total'], 4)

    def test_inconsistent_allocation_is_flagged_not_clamped_into_free_capacity(self):
        parsed = normalize_nodes({'nodes': [node(alloc_cpus=100)]})['nodes'][0]
        self.assertTrue(parsed['diagnostics'])
        self.assertEqual(parsed['cpu']['candidate'], 0)
        self.assertEqual(parsed['gpu']['candidate'], 0)

    def test_multinode_multigpu_jobs_use_total_allocated_tres(self):
        jobs = [dict(job_id=42, job_state=['RUNNING'], partition='gpu', qos='normal', node_count=2,
                     tres_alloc_str='cpu=48,gres/gpu=8,gres/gpu:l40s=8'),
                dict(job_id=43, job_state=['PENDING'], partition='gpu', tres_req_str='gres/gpu=100')]
        usage = normalize_jobs({'jobs': jobs})
        self.assertEqual(usage['gpus'], 8)
        self.assertEqual(usage['cpus'], 48)
        self.assertEqual(usage['pending_records'], 1)

    def test_running_job_without_allocated_tres_is_unknown_not_zero(self):
        usage = normalize_jobs({'jobs': [dict(job_id=2, job_state=['RUNNING'])]})
        self.assertIsNone(usage['gpus'])
        self.assertIsNone(usage['cpus'])

    def test_policy_preserves_typed_and_overall_caps_and_restrictions(self):
        partitions = {'partitions': [dict(name='gpu', accounts={'allowed': '', 'deny': ''},
                       groups={'allowed': ''}, qos={'assigned': 'gpu'}, partition={'state':['UP']}),
                      dict(name='private', accounts={'allowed': 'another', 'deny': ''}, groups={'allowed':''},
                           qos={'assigned':'private'}, partition={'state':['UP']})]}
        policy = normalize_policy(partitions, 'gpu|cpu=1200,gres/gpu:l40s=26,gres/gpu=22||\n',
                                  'fnlcr|valkove2||normal|||\n', 'valkove2')
        self.assertEqual(policy['qos']['gpu']['gpu_limit'], 22)
        self.assertEqual(policy['qos']['gpu']['gpu_types']['l40s'], 26)
        self.assertEqual(policy['partitions'][1]['access'], 'restricted')

    def test_all_account_acl_does_not_mark_a_partition_restricted(self):
        partitions = {'partitions':[dict(name='gpu', accounts={'allowed':'ALL','deny':''}, groups={'allowed':''}, qos={'assigned':'gpu'})]}
        policy = normalize_policy(partitions, 'gpu|gres/gpu=22||\n', 'cluster|alice||normal|||\n', 'alice')
        self.assertEqual(policy['partitions'][0]['access'], 'visible ACL permits')


if __name__ == '__main__':
    unittest.main()
