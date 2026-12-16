import json
import unittest

from frce_dashboard.efficiency import add_efficiency, new_efficiency


def allocation(**changes):
    record = dict(DBIndex='1234567899876543210', JobIDRaw='7654321', State='COMPLETED',
                  User='sample', WorkDir='/private/folder', StdOut='/private/log',
                  NNodes='1', NTasks='', ElapsedRaw='60', AllocCPUS='4', TotalCPU='00:05.339',
                  AllocTRES='cpu=4,gres/gpu:l40s=1,gres/gpu=1,mem=33554432K,node=1',
                  ReqTRES='cpu=8,gres/gpu=3', MaxRSS='', TRESUsageInAve='', TRESUsageInMax='')
    return dict(record, **changes)


def step(suffix='batch', **changes):
    record = allocation(JobIDRaw='7654321.'+suffix, User='', NTasks='1',
                        TotalCPU='00:03.125', MaxRSS='696848K')
    return dict(record, **changes)


def summary(job, *steps):
    bucket = new_efficiency()
    add_efficiency(bucket, job, steps)
    return bucket


class EfficiencyTests(unittest.TestCase):
    def test_one_job_contributes_once_and_only_totals_survive(self):
        result = summary(allocation(), step(), step('extern', MaxRSS='4000000K', TRESUsageInMax='gres/gpuutil=84'))
        self.assertEqual(result, dict(completed=1, cpu_jobs=1, cpu_seconds=5.339, cpu_allocated_seconds=240,
                                      memory_jobs=1, peak_kib=696848, memory_allocated_kib=33554432,
                                      gpu_jobs=1, gpu_telemetry_jobs=0, gpu_seconds=60))
        for value in ('7654321', 'sample', 'private'):
            self.assertNotIn(value, json.dumps(result))

    def test_cpu_is_weighted_by_allocated_seconds_including_day_and_subsecond_formats(self):
        result = new_efficiency()
        for cpu, elapsed in [('1-01:02:03', '90000'), ('00:01:02.012345','60'), ('00:00.000001','1')]:
            add_efficiency(result, allocation(ElapsedRaw=elapsed, TotalCPU=cpu), [step(), step('0')])
        self.assertEqual(result['completed'], 3)
        self.assertEqual(result['cpu_jobs'], 3)
        self.assertEqual(result['cpu_seconds'], 90185.012346)
        self.assertEqual(result['cpu_allocated_seconds'], 4*(90000+60+1))

    def test_zero_placeholder_bad_duration_and_inconsistent_cpu_capacity_are_unmeasured(self):
        bad = [dict(TotalCPU=s) for s in ('00:00:00','00:00.0','','Unknown','-1:00','00:61','1-28:00:00',
                                          '00:04:00.001','00:00.123456789','x:00:00')]
        bad += [dict(AllocCPUS='2'), dict(AllocCPUS=''), dict(ElapsedRaw='0'), dict(ElapsedRaw='unknown'),
                dict(AllocTRES='cpu=4,cpu=8,mem=33554432K,node=1')]
        for changes in bad:
            with self.subTest(changes=changes):
                result = summary(allocation(**changes), step())
                self.assertEqual(result['completed'], 1)
                self.assertEqual([result[k] for k in ('cpu_jobs','cpu_seconds','cpu_allocated_seconds')], [0,0,0])

    def test_elapsed_cannot_exceed_wall_clock_but_suspensions_are_possible(self):
        result = summary(allocation(Start='100', End='120'))
        self.assertEqual((result['cpu_jobs'], result['gpu_jobs']), (0, 0))
        result = summary(allocation(Start='100', End='300', TRESUsageInAve='gres/gpuutil=0'))
        self.assertEqual((result['cpu_allocated_seconds'], result['gpu_seconds']), (240, 60))
        self.assertEqual(result['gpu_telemetry_jobs'], 1)
        self.assertEqual(summary(allocation(State='FAILED'), step()), new_efficiency())

    def test_memory_requires_matching_single_node_single_task_batch_only(self):
        unsafe = [(), (step('0'),), (step(),step('0')), (step(NTasks='2'),), (step(NNodes='2'),),
                  (step(DBIndex='12'),), (step(JobIDRaw='876.batch'),), (step(State='FAILED'),),
                  (step(MaxRSS='0K'),), (step(MaxRSS='5G'),), (step(MaxRSS='90000000K'),),
                  (step(AllocTRES='mem=10000000K'),), (step(AllocTRES='mem=33554432K,mem=33554432K'),)]
        for steps in unsafe:
            with self.subTest(steps=steps):
                result = summary(allocation(MaxRSS='999999K'), *steps)
                self.assertEqual(result['cpu_jobs'], 1)
                self.assertEqual([result[k] for k in ('memory_jobs','peak_kib','memory_allocated_kib')], [0,0,0])
        self.assertEqual(summary(allocation(NNodes='2'), step())['memory_jobs'], 0)

    def test_gpu_requested_counts_and_memory_are_never_utilization(self):
        result = new_efficiency()
        add_efficiency(result, allocation(TRESUsageInAve='gres/gpumem=123K'), [step(TRESUsageInMax='gres/gpu=1')])
        add_efficiency(result, allocation(AllocTRES='cpu=4,gres/gpu=2,gres/gpu:a100=2'),
                       [step(TRESUsageInAve='cpu=1,gres/gpuutil=30.5'), step('0', TRESUsageInMax='gres/gpuutil=90')])
        add_efficiency(result, allocation(AllocTRES='cpu=4', TRESUsageInMax='gres/gpuutil=42'), [])
        add_efficiency(result, allocation(AllocTRES='cpu=4,gres/gpu=2,gres/gpu:l40s=3'), [])
        add_efficiency(result, allocation(TRESUsageInMax='gres/gpuutil=Unknown'), [])
        self.assertEqual(result['gpu_jobs'], 3)
        self.assertEqual(result['gpu_seconds'], 4*60)
        self.assertEqual(result['gpu_telemetry_jobs'], 1)
        self.assertEqual(result['cpu_jobs'], 5)
