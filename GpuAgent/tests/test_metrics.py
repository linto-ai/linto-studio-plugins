from gpu_agent.metrics import parse_dcgm, parse_vllm
from tests.fixtures import dcgm_metrics, vllm_metrics


def test_vllm_waiting_is_the_capacity_queue_not_the_deferred_sessions():
    # A realtime session between two audio chunks is waiting, deferred
    sample = parse_vllm(vllm_metrics(running=0, waiting=3, capacity=1, deferred=2))
    assert sample.running == 0
    assert sample.waiting == 1
    assert sample.deferred == 2


def test_vllm_without_waiting_reasons_falls_back_to_the_total():
    sample = parse_vllm(vllm_metrics(waiting=3, by_reason=False))
    assert sample.waiting == 3
    assert sample.deferred is None


def test_vllm_reads_kv_tokens_and_itl_buckets():
    sample = parse_vllm(vllm_metrics(kv=0.61, tokens=12345.0, itl=(10, 90, 100, 100)))
    assert sample.kv == 0.61
    assert sample.generation_tokens == 12345.0
    assert sample.itl_buckets == {0.025: 10, 0.05: 90, 0.1: 100, float("inf"): 100}


def test_vllm_sums_the_engine_cores_and_keeps_the_fullest_kv():
    text = (vllm_metrics(running=2, capacity=0, deferred=1, kv=0.2, tokens=100, itl=(1, 2, 3, 3))
            + vllm_metrics(running=3, capacity=1, deferred=0, kv=0.7, tokens=50, itl=(1, 1, 1, 1),
                           engine="1"))
    # Two texts glued together repeat the HELP/TYPE lines: parse each family once
    text = "\n".join(line for line in text.splitlines()
                     if not line.startswith("#")) + "\n"
    sample = parse_vllm(text)
    assert sample.running == 5
    assert sample.waiting == 1 and sample.deferred == 1
    assert sample.kv == 0.7
    assert sample.generation_tokens == 150
    assert sample.itl_buckets[0.1] == 4


def test_dcgm_reads_the_gpu_once_despite_one_series_per_pod():
    sample = parse_dcgm(dcgm_metrics(dram=0.83), gpu_index=0, node="gpu-node-2")
    assert sample.dram_active == 0.83
    assert sample.throttled is None  # the field is not exported


def test_dcgm_ignores_another_gpu_and_another_host():
    assert parse_dcgm(dcgm_metrics(gpu="1"), gpu_index=0).dram_active is None
    assert parse_dcgm(dcgm_metrics(host="gpu-node-1"), gpu_index=0, node="gpu-node-2").dram_active is None


def test_dcgm_throttle_reasons():
    # Software power cap alone (0x4): a loaded card, not throttled
    assert parse_dcgm(dcgm_metrics(reasons=4), gpu_index=0).throttled is False
    # Idle (0x1)
    assert parse_dcgm(dcgm_metrics(reasons=1), gpu_index=0).throttled is False
    # Hardware thermal slowdown (0x40), with the power cap
    assert parse_dcgm(dcgm_metrics(reasons=0x44), gpu_index=0).throttled is True
    # Hardware slowdown (0x8)
    assert parse_dcgm(dcgm_metrics(reasons=8), gpu_index=0).throttled is True
