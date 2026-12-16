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
    def test_reported_free_memory_is_separate_from_scheduler_reservations(self):
        for raw, expected in [(dict(set=True, infinite=False, number=98100), '102865305600'),
                              (dict(set=False, number=0), None), (0, '0'), (-1, None)]:
            with self.subTest(raw=raw):
                n = normalize_nodes({'nodes': [node(free_mem=raw)]})['nodes'][0]
                self.assertEqual(n['memory_free_bytes'], expected)
                self.assertEqual(n['memory_allocated_bytes'], str(1000*1024**2))
                self.assertEqual(n['gpu']['candidate'], 2)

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

    def test_pending_queue_times_and_requested_hardware_use_verified_slurm_fields(self):
        stamp = lambda value: dict(set=True, number=value, infinite=False)
        job = dict(job_id=91, job_state='PENDING', state_reason='Resources',
                   submit_time=stamp(1797440000), eligible_time=stamp(1797445000), start_time=stamp(1797540000),
                   tres_req_str='cpu=48,mem=480G,node=1,gres/gpu=4,gres/gpu:l40s=4',
                   tres_alloc_str='cpu=8,mem=8G,node=2,gres/gpu=1', node_count=2)
        report = normalize_jobs({'jobs': [job]})
        row, = report['rows']
        self.assertEqual((row['submit_time'], row['eligible_time']), (1797440000, 1797445000))
        self.assertIsNone(row['start_time'], 'A pending start is a prediction, not elapsed queue time')
        self.assertEqual((row['cpus'], row['gpus'], row['gpu_types']), (48, 4, {'l40s': 4}))
        self.assertEqual(row['requested_memory_bytes'], str(480 * 1024**3))
        self.assertEqual(row['requested_nodes'], 1)
        self.assertEqual((row['requested_cpus'], row['requested_gpus']), (48, 4))
        self.assertEqual(row['requested_gpu_types'], {'l40s':4})
        self.assertIsNone(row['allocated_memory_bytes'])
        self.assertEqual((report['cpus'], report['gpus'], report['pending_records']), (0, 0, 1))
        self.assertIsNone(row['nodes'])

    def test_queue_timestamp_unknowns_and_sentinels_do_not_become_epoch_times(self):
        for value in [None, 0, -1, True, '1797445363', {}, dict(set=False, number=1797445363),
                      dict(set=True, infinite=True, number=1797445363), 2**32-2, 2**32-1, 2**64-1, 2**54]:
            with self.subTest(value=value):
                row, = normalize_jobs({'jobs': [dict(job_id=1, job_state='PENDING',
                    submit_time=value, eligible_time=value)]})['rows']
                self.assertIsNone(row['submit_time'])
                self.assertIsNone(row['eligible_time'])
        row, = normalize_jobs({'jobs': [dict(job_id=1, job_state='PENDING', state_reason='Dependency',
            submit_time=1797440000, eligible_time=1797445000)]})['rows']
        self.assertEqual(row['eligible_time'], 1797445000, 'Preserve raw timing evidence for the presentation eligibility guard')

    def test_requested_memory_uses_exact_binary_tres_units(self):
        for text, expected in [('480G', 480*1024**3), ('491520M', 480*1024**3), ('1.5G', 3*1024**3//2),
                               ('64', 64*1024**2), ('1K', 1024), ('1T', 1024**4), ('16P', 16*1024**5)]:
            with self.subTest(memory=text):
                row, = normalize_jobs({'jobs': [dict(job_id=1, job_state='PENDING',
                    tres_req_str='cpu=1,mem='+text+',node=3') ]})['rows']
                self.assertEqual(row['requested_memory_bytes'], str(expected))
                self.assertEqual(row['requested_nodes'], 3)
        for text in ['0', 'Unlimited', '-8G', '2Gc', '2Gn', '0.1K', '1e3G', '9'*5000+'G']:
            with self.subTest(memory=text[:40]):
                row, = normalize_jobs({'jobs': [dict(job_id=1, job_state='PENDING',
                    tres_req_str='cpu=1,mem='+text+',node=2')]})['rows']
                self.assertIsNone(row['requested_memory_bytes'])
                self.assertEqual(row['requested_nodes'], 2)

    def test_request_fields_have_no_allocation_fallback_or_ambiguous_node_guess(self):
        for request in [None, {}, 'cpu=2,mem=8G,mem=16G,node=1', 'mem=8G,node=1,node=2', 'mem=8G,broken']:
            with self.subTest(request=request):
                row, = normalize_jobs({'jobs': [dict(job_id=1, job_state='PENDING', tres_req_str=request,
                    tres_alloc_str='cpu=8,mem=64G,node=4', node_count=4, memory_per_node=64000)]})['rows']
                self.assertIsNone(row['requested_memory_bytes'])
                self.assertIsNone(row['requested_nodes'])
        for count in ['0', '-1', '1-2', '4294967295']:
            row, = normalize_jobs({'jobs': [dict(job_id=1, job_state='PENDING', tres_req_str='mem=8G,node='+count)]})['rows']
            self.assertIsNone(row['requested_nodes'])
            self.assertEqual(row['requested_memory_bytes'], str(8*1024**3))
        row, = normalize_jobs({'jobs': [dict(job_id=1, job_state='RUNNING',
            tres_alloc_str='cpu=8,gres/gpu=1', tres_req_str='cpu=48,mem=480G,node=2,gres/gpu=4')]})['rows']
        self.assertEqual((row['cpus'], row['gpus'], row['requested_nodes']), (8, 1, 2))

    def test_live_request_and_allocation_resources_are_independent(self):
        job = dict(job_state='RUNNING', tres_req_str='cpu=2,mem=1.5G,node=1,gres/gpu=1',
                   tres_alloc_str='cpu=4,mem=2097152K,node=1,gres/gpu=2,gres/gpu:l40s=2')
        row, = normalize_jobs({'jobs':[job]})['rows']
        self.assertEqual((row['requested_cpus'], row['requested_gpus'], row['requested_memory_bytes']),
                         (2,1,str(1536*1024**2)))
        self.assertEqual((row['cpus'], row['gpus'], row['allocated_memory_bytes']), (4,2,str(2*1024**3)))
        self.assertEqual(row['requested_gpu_types'], {'gpu':1})
        self.assertEqual(row['gpu_types'], {'l40s':2})
        for field in ('tres_req_str','tres_alloc_str'):
            for value in (None,'','cpu=2,mem=1024K,mem=2048K'):
                row, = normalize_jobs({'jobs':[dict(job, **{field:value})]})['rows']
                if field == 'tres_req_str':
                    self.assertEqual((row['requested_cpus'],row['requested_gpus'],row['requested_memory_bytes']),
                                     (None,None,None))
                    self.assertEqual(row['requested_gpu_types'], {})
                    self.assertEqual(row['allocated_memory_bytes'],str(2*1024**3))
                else:
                    self.assertIsNone(row['allocated_memory_bytes'])
                    self.assertEqual((row['requested_cpus'],row['requested_gpus']), (2,1))

    def test_personal_jobs_use_exact_users_and_show_requests_separately_from_allocations(self):
        active = dict(job_id=2, user_name='alice', name='process', partition='gpu', job_state='RUNNING',
                      tres_alloc_str='cpu=12,gres/gpu=1,gres/gpu:l40s=1', tres_req_str='cpu=32,gres/gpu=2',
                      nodes='gpu4', current_working_directory='/scratch/alice/work', state_reason='None',
                      start_time=dict(set=True, number=1920000000), command='private', environment=['private'])
        pending = dict(active, job_id=3, job_state=['PENDING'], state_reason='Resources',
                       gres_detail=['gpu:l40s:1(IDX:3)'])
        report = normalize_jobs({'jobs': [active, pending, dict(active, job_id=4, user_name='alice2'),
            dict(active, job_id=5, user_name=None), dict(active, job_id=6, job_state='COMPLETED')]}, 'alice')
        self.assertEqual((report['account'], report['excluded_records']), ('alice', 0))
        self.assertEqual((report['cpus'], report['gpus'], report['gpu_types']), (12, 1, {'l40s': 1}))
        self.assertEqual((report['running_records'], report['pending_records']), (1, 1))
        current, waiting = report['rows']
        self.assertEqual((current['name'], current['id'], current['partition'], current['nodes']),
                         ('process', 2, 'gpu', 'gpu4'))
        self.assertEqual((current['state'], current['pending'], current['start_time']),
                         ('RUNNING', False, 1920000000))
        self.assertEqual((current['folder'], current['workdir'], current['folder_source']),
                         ('/scratch/alice/work', '/scratch/alice/work', 'workdir'))
        self.assertEqual((waiting['cpus'], waiting['gpus'], waiting['reason']), (32, 2, 'Resources'))
        self.assertEqual((waiting['state'], waiting['pending'], waiting['start_time']), ('PENDING', True, None))
        self.assertEqual((waiting['devices'], waiting['nodes']), ([], None))
        self.assertNotIn('private', repr(report))

    def test_service_jobs_prefer_lab_output_and_exclude_lookalikes_traversal_and_missing_paths(self):
        root = '/mnt/beegfs/example'
        job = dict(user_name='service', job_state=['RUNNING'], tres_alloc_str='cpu=4',
                   current_working_directory='/home/service/cryosparc_master')
        project = root+'/projects/trial/run1'
        records = [dict(job, job_id=1, standard_output=project+'/output.txt', standard_error=root+'/log'),
                   dict(job, job_id=2, standard_error=project+'/error.txt'),
                   dict(job, job_id=3, current_working_directory=project),
                   dict(job, job_id=4, standard_output=root+'-other/output.txt'),
                   dict(job, job_id=5, standard_error=root+'/../other/log'),
                   dict(job, job_id=6, job_state='PENDING', standard_output='relative/output.txt'),
                   dict(job, job_id=7, user_name='someone-else', standard_output=project+'/log'),
                   dict(job, job_id=8, job_state='COMPLETED'),
                   dict(job, job_id=9, current_working_directory=root+'/x/../other'),
                   dict(job, job_id=10)]
        data = normalize_jobs({'jobs': records}, 'service', root)
        self.assertEqual(data['excluded_records'], 5)
        self.assertEqual(data['cpus'], 12)
        self.assertEqual([row['folder_source'] for row in data['rows']], ['output', 'error', 'workdir'])
        self.assertEqual({row['folder'] for row in data['rows']}, {project})
        self.assertEqual(data['rows'][0]['workdir'], job['current_working_directory'])
        with self.assertRaises(ValueError):
            normalize_jobs({'jobs': records}, 'service', 'relative')

    def test_array_tasks_are_distinct_and_repeated_rows_count_once(self):
        first = dict(job_id=99, array_job_id=88, array_task_id=dict(set=True, number=0),
                     job_state=['COMPLETING'], tres_alloc_str='cpu=3')
        last = dict(first, array_task_id=4)
        waiting = dict(first, job_id=88, array_task_id=dict(set=False, number=0),
                       array_task_string='5-12%2', job_state=['PENDING'])
        data = normalize_jobs({'jobs': [first, deepcopy(first), last, waiting]})
        self.assertEqual((data['running_records'], data['pending_records'], data['cpus']), (2, 1, 6))
        self.assertEqual([r['array_task_id'] for r in data['rows']], [0, 4, None])
        self.assertEqual(data['rows'][0]['array_job_id'], 88)
        self.assertEqual(data['rows'][2]['array_task_string'], '5-12%2')
        self.assertIsNone(data['rows'][2]['cpus'], 'Pending jobs with no request cannot use allocated fields')

    def test_missing_and_invalid_job_fields_keep_rows_without_inventing_counts(self):
        for value in [None, {}, 'cpu=12,gres/gpu=-1', 'cpu=-1,gres/gpu=4',
                      'cpu=12,gres/gpu=2,gres/gpu:l40s=3', 'cpu=4,gres/gpu='+'9'*5000]:
            with self.subTest(tres=repr(value)[:40]):
                data = normalize_jobs({'jobs': [dict(job_id=1, job_state=['RUNNING'], tres_alloc_str=value)]})
                self.assertTrue(data['diagnostics'])
                row, = data['rows']
                self.assertTrue(row['cpus'] is None or row['gpus'] is None)
                self.assertEqual((row['folder'], row['folder_source'], row['start_time']), (None, None, None))
                self.assertEqual(row['devices'], [])

    def test_malformed_or_duplicate_gpu_fields_are_not_treated_as_reliable_counts(self):
        for value in ['invalid', 'cpu=8,gres/gpu', 'cpu=8,gres/gpu=1,gres/gpu=2']:
            with self.subTest(tres=value):
                job = dict(job_id=1, job_state='RUNNING', tres_alloc_str=value)
                self.assertIsNone(normalize_jobs({'jobs': [job]})['rows'][0]['gpus'])

    def test_job_devices_preserve_model_indices_and_infer_typed_totals_from_complete_detail(self):
        jobs = [dict(job_id=11, job_state='RUNNING', nodes='gpu4', tres_alloc_str='cpu=8,gres/gpu=1',
                     gres_detail=['gpu:l40s:1(IDX:3)']),
                dict(job_id=12, job_state='RUNNING', node_count=1, tres_alloc_str='cpu=24,gres/gpu=4',
                     gres_detail=['gpu:a100-80gb:3(IDX:0-1,3),gpu:h200:1(IDX:4)']),
                dict(job_id=13, job_state='RUNNING', nodes='gpu6',
                     tres_alloc_str='cpu=4,gres/gpu=2,gres/gpu:l40s=2', gres_detail=['gpu:2(IDX:2-3)'])]
        data = normalize_jobs({'jobs': jobs})
        a, b, c = data['rows']
        self.assertEqual(a['devices'], [dict(node='gpu4', model='l40s', indices=[3])])
        self.assertEqual(b['devices'], [dict(node=None, model='a100-80gb', indices=[0,1,3]),
                                        dict(node=None, model='h200', indices=[4])])
        self.assertEqual(c['devices'], [dict(node='gpu6', model='l40s', indices=[2,3])])
        self.assertEqual(data['gpu_types'], {'l40s': 3, 'a100-80gb': 3, 'h200': 1})

    def test_job_devices_require_unambiguous_multi_node_assignments(self):
        job = dict(job_state=['RUNNING'], nodes='gpu[02-03]', node_count=2,
                   tres_alloc_str='cpu=24,node=2,gres/gpu:l40s=4,gres/gpu=4',
                   gres_detail=['gpu:l40s:2(IDX:1,3)', 'gpu:l40s:2(IDX:0-1)'])
        def resources(*names):
            return {'nodes': {'allocation': [{'name': name} for name in names]}}
        a, b, c, d, e = normalize_jobs({'jobs': [
            dict(job, job_id=1, job_resources=resources('gpu02', 'gpu03')),
            dict(job, job_id=2), dict(job, job_id=3, job_resources=resources('gpu02')),
            dict(job, job_id=4, job_resources=resources('gpu02', 'gpu02')),
            dict(job, job_id=5, job_resources=resources('gpu02', 'gpu08'))]})['rows']
        self.assertEqual(a['devices'], [dict(node='gpu02', model='l40s', indices=[1,3]),
                                        dict(node='gpu03', model='l40s', indices=[0,1])])
        for row in [b, c, d, e]:
            self.assertEqual(row['devices'], [])
            self.assertEqual((row['nodes'], row['gpus']), ('gpu[02-03]', 4))

    def test_invalid_gpu_details_never_guess_device_indices_or_override_tres(self):
        for detail in [None, [], [{}], ['gpu:l40s:2(IDX:N/A)'], ['gpu:l40s:2(IDX:0-99999999999)'],
                       ['gpu:l40s:2(IDX:2-1)'], ['gpu:l40s:2(IDX:1,1)'], ['gpu:l40s:2(IDX:3)'],
                       ['gpu:l40s:1(IDX:1),gpu:l40s:1(IDX:1)'], ['gpu:h100:2(IDX:0-1)']]:
            with self.subTest(detail=detail):
                job = dict(job_id=1, job_state='RUNNING', nodes='gpu4', gres_detail=detail,
                           tres_alloc_str='cpu=8,gres/gpu=2,gres/gpu:l40s=2')
                row, = normalize_jobs({'jobs': [job]})['rows']
                self.assertEqual((row['devices'], row['gpu_types'], row['gpus']), ([], {'l40s': 2}, 2))

    def test_policy_preserves_typed_and_overall_caps_and_restrictions(self):
        partitions = {'partitions': [dict(name='gpu', accounts={'allowed': '', 'deny': ''},
                       groups={'allowed': ''}, qos={'assigned': 'gpu'}, partition={'state':['UP']}),
                      dict(name='private', accounts={'allowed': 'another', 'deny': ''}, groups={'allowed':''},
                           qos={'assigned':'private'}, partition={'state':['UP']})]}
        policy = normalize_policy(partitions, 'gpu|cpu=1200,gres/gpu:l40s=26,gres/gpu=22||\n',
                                  'fnlcr|example_owner||normal|||\n', 'example_owner')
        self.assertEqual(policy['qos']['gpu']['gpu_limit'], 22)
        self.assertEqual(policy['qos']['gpu']['gpu_types']['l40s'], 26)
        self.assertEqual(policy['partitions'][1]['access'], 'restricted')

    def test_all_account_acl_does_not_mark_a_partition_restricted(self):
        partitions = {'partitions':[dict(name='gpu', accounts={'allowed':'ALL','deny':''}, groups={'allowed':''}, qos={'assigned':'gpu'})]}
        policy = normalize_policy(partitions, 'gpu|gres/gpu=22||\n', 'cluster|alice||normal|||\n', 'alice')
        self.assertEqual(policy['partitions'][0]['access'], 'visible ACL permits')

    def test_policy_rejects_malformed_cpu_and_gpu_limits(self):
        values = ['cpu=garbage', 'cpu=-1', 'cpu=1.5', 'cpu=1e3', 'cpu=8=9', 'cpu',
                  'cpu=9007199254740992', 'cpu=' + '1'*5000, 'cpu=\u0661',
                  'gres/gpu=bad', 'gres/gpu=-1', 'gres/gpu=1.5', 'gres/gpu',
                  'gres/gpu:a100=bad', 'gres/gpu:a100=-1', 'gres/gpu:a100',
                  'gres/gpu:=4', 'gres/gpu:a100:extra=4', 'cpu =8']
        for limits in values:
            with self.subTest(limits=limits[:100]):
                with self.assertRaises(ValueError):
                    normalize_policy({'partitions': []}, f'gpu|{limits}||\n', '', 'alice')

    def test_policy_rejects_repeated_relevant_tres_and_conflicting_qos_rows(self):
        for limits in ['cpu=8,cpu=16', 'cpu=8,cpu=8', 'gres/gpu=2,gres/gpu=4',
                       'gres/gpu=2,gres/gpu=', 'gres/gpu:a100=2,gres/gpu:a100=3']:
            with self.subTest(limits=limits):
                with self.assertRaises(ValueError):
                    normalize_policy({'partitions': []}, f'gpu|{limits}||\n', '', 'alice')
        for second in ['cpu=16,gres/gpu=2', 'cpu=8,gres/gpu=3', 'cpu=8,gres/gpu=2,gres/gpu:a100=1']:
            with self.subTest(second=second):
                with self.assertRaises(ValueError):
                    normalize_policy({'partitions': []}, f'gpu|cpu=8,gres/gpu=2||\ngpu|{second}||\n', '', 'alice')

    def test_policy_preserves_zero_unset_and_independent_typed_caps(self):
        cases = [('', None, None, {}), ('mem=bad,license/foo=anything', None, None, {}),
                 ('cpu=,gres/gpu=,gres/gpu:a100=', None, None, {}),
                 ('cpu=0,gres/gpu=0,gres/gpu:a100=0', 0, 0, {'a100': 0}),
                 ('cpu=16,gres/gpu=2', 16, 2, {'gpu': 2}),
                 ('cpu=16,gres/gpu:a100=4', 16, None, {'a100': 4}),
                 ('gres/gpu=2,gres/gpu:a100=4,gres/gpu:l40s=8', None, 2, {'a100': 4, 'l40s': 8}),
                 ('cpu=16,mem=bad,mem=other,gres/gpu=2,gres/gpu:a100=', 16, 2, {'gpu': 2})]
        for limits, cpu, gpu, types in cases:
            with self.subTest(limits=limits):
                record = normalize_policy({'partitions': []}, f'gpu|{limits}|12|Flags\n', '', 'alice')['qos']['gpu']
                self.assertEqual(record, dict(cpu_limit=cpu, gpu_limit=gpu, gpu_types=types,
                                              flags='Flags', raw_limits=limits))
        text = 'gpu|cpu=8,gres/gpu=2||\ngpu|cpu=8,gres/gpu=2||\n'
        self.assertEqual(normalize_policy({'partitions': []}, text, '', 'alice')['qos']['gpu']['gpu_limit'], 2)


if __name__ == '__main__':
    unittest.main()
