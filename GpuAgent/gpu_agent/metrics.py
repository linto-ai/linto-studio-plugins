"""Parse the Prometheus text of a vLLM engine and of the DCGM exporter."""

import math
from collections import defaultdict
from dataclasses import dataclass, field

from prometheus_client.parser import text_string_to_metric_families

# NVML clocks event reasons that are not the normal behaviour of a loaded card:
# HW slowdown 0x8, SW thermal 0x20, HW thermal 0x40, HW power brake 0x80.
# The software power cap (0x4) is left out: a fully loaded card reaches it.
THROTTLE_MASK = 0x8 | 0x20 | 0x40 | 0x80
# DCGM >= 3.3 name, then the older one
THROTTLE_FIELDS = ("DCGM_FI_DEV_CLOCKS_EVENT_REASONS", "DCGM_FI_DEV_CLOCK_THROTTLE_REASONS")
DRAM_ACTIVE_FIELD = "DCGM_FI_PROF_DRAM_ACTIVE"


@dataclass
class EngineSample:
    """One scrape of a vLLM engine, summed over its engine cores."""

    running: float = 0.0
    # Waiting for scheduling capacity: the queue
    waiting: float = 0.0
    # Waiting on a transient constraint; a realtime session between its audio
    # chunks is counted here. None when vLLM does not split waiting by reason.
    deferred: float | None = None
    kv: float | None = None
    # Upper bound (seconds) -> cumulative count
    itl_buckets: dict[float, float] = field(default_factory=dict)
    generation_tokens: float | None = None


@dataclass
class GpuSample:
    dram_active: float | None = None
    throttled: bool | None = None


def _samples(text: str):
    for family in text_string_to_metric_families(text):
        yield from family.samples


def parse_vllm(text: str) -> EngineSample:
    """Read the gauges and counters the agent publishes from vLLM's /metrics."""
    sample = EngineSample()
    total_waiting = 0.0
    by_reason: dict[str, float] = defaultdict(float)
    kv_values: list[float] = []
    buckets: dict[float, float] = defaultdict(float)
    tokens: float | None = None
    for s in _samples(text):
        if s.name == "vllm:num_requests_running":
            sample.running += s.value
        elif s.name == "vllm:num_requests_waiting":
            total_waiting += s.value
        elif s.name == "vllm:num_requests_waiting_by_reason":
            by_reason[s.labels.get("reason", "")] += s.value
        elif s.name == "vllm:kv_cache_usage_perc":
            kv_values.append(s.value)
        elif s.name == "vllm:inter_token_latency_seconds_bucket":
            buckets[float(s.labels["le"])] += s.value
        elif s.name == "vllm:generation_tokens_total":
            tokens = (tokens or 0.0) + s.value
    if "capacity" in by_reason:
        sample.waiting = by_reason["capacity"]
        sample.deferred = by_reason.get("deferred", 0.0)
    else:
        sample.waiting = total_waiting
    # Several engine cores: the fullest one is the limit
    sample.kv = max(kv_values) if kv_values else None
    sample.itl_buckets = dict(buckets)
    sample.generation_tokens = tokens
    return sample


def parse_dcgm(text: str, gpu_index: int, node: str | None = None) -> GpuSample:
    """Read one GPU's DRAM activity and throttling from the DCGM exporter.

    DCGM repeats a device's series once per pod using the GPU: the values are
    the same, the highest is kept. A series labelled with another host is
    ignored, so a scrape that reached another node's exporter reads as unknown.
    """
    dram: list[float] = []
    reasons: list[int] = []
    for s in _samples(text):
        if s.name != DRAM_ACTIVE_FIELD and s.name not in THROTTLE_FIELDS:
            continue
        if s.labels.get("gpu") != str(gpu_index):
            continue
        host = s.labels.get("Hostname")
        if node and host and host != node:
            continue
        if math.isnan(s.value):
            continue
        if s.name == DRAM_ACTIVE_FIELD:
            dram.append(s.value)
        else:
            reasons.append(int(s.value))
    return GpuSample(
        dram_active=max(dram) if dram else None,
        throttled=any(r & THROTTLE_MASK for r in reasons) if reasons else None,
    )
