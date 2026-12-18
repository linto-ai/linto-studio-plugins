"""Prometheus texts in the format of vLLM and of the DCGM exporter."""

VOXTRAL_MODEL = 'model_name="mistralai/Voxtral-Mini-4B-Realtime-2602"'


def vllm_metrics(*, running=0, waiting=1, capacity=0, deferred=1, kv=0.031,
                 itl=(0, 0, 0, 0), tokens=1000.0, model=VOXTRAL_MODEL, engine="0",
                 by_reason=True) -> str:
    """One engine core. `itl`: cumulative counts at le 0.025, 0.05, 0.1, +Inf."""
    labels = f'engine="{engine}",{model}'
    lines = [
        "# HELP vllm:num_requests_running Number of requests in model execution batches.",
        "# TYPE vllm:num_requests_running gauge",
        f"vllm:num_requests_running{{{labels}}} {float(running)}",
        "# HELP vllm:num_requests_waiting Number of requests waiting to be processed.",
        "# TYPE vllm:num_requests_waiting gauge",
        f"vllm:num_requests_waiting{{{labels}}} {float(waiting)}",
    ]
    if by_reason:
        lines += [
            "# HELP vllm:num_requests_waiting_by_reason Number of waiting requests by reason.",
            "# TYPE vllm:num_requests_waiting_by_reason gauge",
            f'vllm:num_requests_waiting_by_reason{{{labels},reason="capacity"}} {float(capacity)}',
            f'vllm:num_requests_waiting_by_reason{{{labels},reason="deferred"}} {float(deferred)}',
        ]
    lines += [
        "# HELP vllm:kv_cache_usage_perc KV-cache usage. 1 means 100 percent usage.",
        "# TYPE vllm:kv_cache_usage_perc gauge",
        f"vllm:kv_cache_usage_perc{{{labels}}} {kv}",
        "# HELP vllm:generation_tokens_total Number of generation tokens processed.",
        "# TYPE vllm:generation_tokens_total counter",
        f"vllm:generation_tokens_total{{{labels}}} {float(tokens)}",
        f"vllm:generation_tokens_created{{{labels}}} 1.7961314631414394e+09",
        "# HELP vllm:inter_token_latency_seconds Histogram of inter-token latency in seconds.",
        "# TYPE vllm:inter_token_latency_seconds histogram",
    ]
    for le, count in zip(("0.025", "0.05", "0.1", "+Inf"), itl):
        lines.append(f'vllm:inter_token_latency_seconds_bucket{{{labels},le="{le}"}} {float(count)}')
    lines += [
        f"vllm:inter_token_latency_seconds_count{{{labels}}} {float(itl[-1])}",
        f"vllm:inter_token_latency_seconds_sum{{{labels}}} 0.0",
    ]
    return "\n".join(lines) + "\n"


def _dcgm_labels(gpu: str, host: str, pod: str) -> str:
    return (f'gpu="{gpu}",UUID="GPU-0000",pci_bus_id="00000000:00:06.0",device="nvidia{gpu}",'
            f'modelName="NVIDIA L40S",Hostname="{host}",container="vllm",namespace="linto",'
            f'pod="{pod}",pod_uid=""')


def dcgm_metrics(*, dram=0.83, reasons=None, host="gpu-node-2", gpu="0") -> str:
    """Device series repeated for the two pods sharing the GPU, as DCGM does."""
    lines = [
        "# HELP DCGM_FI_PROF_DRAM_ACTIVE Ratio of cycles the device memory interface is active.",
        "# TYPE DCGM_FI_PROF_DRAM_ACTIVE gauge",
        f"DCGM_FI_PROF_DRAM_ACTIVE{{{_dcgm_labels(gpu, host, 'vllm-voxtral')}}} {dram}",
        f"DCGM_FI_PROF_DRAM_ACTIVE{{{_dcgm_labels(gpu, host, 'vllm-gemma')}}} {dram}",
        "# HELP DCGM_FI_DEV_SM_CLOCK SM clock frequency (in MHz).",
        "# TYPE DCGM_FI_DEV_SM_CLOCK gauge",
        f"DCGM_FI_DEV_SM_CLOCK{{{_dcgm_labels(gpu, host, 'vllm-voxtral')}}} 2520",
    ]
    if reasons is not None:
        lines += [
            "# HELP DCGM_FI_DEV_CLOCKS_EVENT_REASONS Current clock event reasons.",
            "# TYPE DCGM_FI_DEV_CLOCKS_EVENT_REASONS gauge",
            f"DCGM_FI_DEV_CLOCKS_EVENT_REASONS{{{_dcgm_labels(gpu, host, 'vllm-voxtral')}}} {reasons}",
        ]
    return "\n".join(lines) + "\n"
