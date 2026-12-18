"""Per-interval figures of an engine, and the payloads the agent publishes."""

import math

from gpu_agent.config import Pool
from gpu_agent.metrics import EngineSample, GpuSample


def histogram_quantile(q: float, buckets: dict[float, float]) -> float | None:
    """Quantile of cumulative `buckets` (upper bound -> count), as Prometheus does.

    Linear interpolation inside the bucket; the highest finite bound when the
    quantile falls in the +Inf bucket; None with no observation.
    """
    bounds = sorted(buckets)
    if not bounds:
        return None
    total = buckets[bounds[-1]]
    if total <= 0:
        return None
    rank = q * total
    lower, below = 0.0, 0.0
    for bound in bounds:
        count = buckets[bound]
        if count >= rank:
            if math.isinf(bound):
                return lower
            in_bucket = count - below
            if in_bucket <= 0:
                return bound
            return lower + (bound - lower) * (rank - below) / in_bucket
        lower, below = bound, count
    return lower


class EngineWindow:
    """Figures over the interval since the previous scrape of one engine.

    A counter that went down means the engine restarted: that interval reads
    as unknown and the next one starts from the new values.
    """

    def __init__(self) -> None:
        self._prev: EngineSample | None = None
        self._prev_t: float | None = None

    def reset(self) -> None:
        self._prev = None
        self._prev_t = None

    def update(self, sample: EngineSample, t: float) -> tuple[float | None, float | None]:
        """(inter-token latency p95 in ms, generated tokens per second)."""
        prev, prev_t = self._prev, self._prev_t
        self._prev, self._prev_t = sample, t
        if prev is None or prev_t is None or t <= prev_t:
            return None, None

        itl_p95_ms = None
        if sample.itl_buckets and set(sample.itl_buckets) == set(prev.itl_buckets):
            delta = {b: sample.itl_buckets[b] - prev.itl_buckets[b] for b in sample.itl_buckets}
            if all(v >= 0 for v in delta.values()):
                p95 = histogram_quantile(0.95, delta)
                itl_p95_ms = None if p95 is None else round(p95 * 1000, 1)

        gen_tps = None
        if sample.generation_tokens is not None and prev.generation_tokens is not None:
            tokens = sample.generation_tokens - prev.generation_tokens
            if tokens >= 0:
                gen_tps = round(tokens / (t - prev_t), 1)
        return itl_p95_ms, gen_tps


def engine_health(sample: EngineSample | None, itl_p95_ms: float | None,
                  gen_tps: float | None) -> dict:
    """An engine's entry in the health payload; `sample` None = engine down."""
    if sample is None:
        return {"up": False}
    return {
        "up": True,
        "running": int(sample.running),
        "waiting": int(sample.waiting),
        "deferred": None if sample.deferred is None else int(sample.deferred),
        "kv": None if sample.kv is None else round(sample.kv, 3),
        "itl_p95_ms": itl_p95_ms,
        "gen_tps": gen_tps,
    }


def health_payload(pool: Pool, engines: dict[str, dict], gpu: GpuSample) -> dict:
    return {
        "pool": pool.name,
        "engines": engines,
        "dram_active": None if gpu.dram_active is None else round(gpu.dram_active, 3),
        "throttled": gpu.throttled,
    }


def status_payload(pool: Pool) -> dict:
    status: dict = {"pool": pool.name}
    if pool.node:
        status["node"] = pool.node
    if pool.gpu:
        status["gpu"] = pool.gpu
    if pool.budget is not None:
        status["budget"] = pool.budget
    status["engines"] = [e.name for e in pool.engines]
    status["online"] = True
    return status


def offline_payload(pool: Pool) -> dict:
    return {"pool": pool.name, "online": False}
