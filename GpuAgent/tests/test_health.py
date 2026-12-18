import pytest

from gpu_agent.config import Engine, Pool
from gpu_agent.health import (
    EngineWindow,
    engine_health,
    histogram_quantile,
    offline_payload,
    status_payload,
)
from gpu_agent.metrics import EngineSample, parse_vllm
from tests.fixtures import vllm_metrics

INF = float("inf")


def test_quantile_interpolates_inside_the_bucket():
    # 95th of 100: 5 observations into the 0.025-0.05 bucket of 10
    assert histogram_quantile(0.95, {0.025: 90, 0.05: 100, 0.1: 100, INF: 100}) == pytest.approx(0.0375)


def test_quantile_edges():
    assert histogram_quantile(0.95, {}) is None
    assert histogram_quantile(0.95, {0.025: 0, INF: 0}) is None
    # Everything above the last finite bound: that bound
    assert histogram_quantile(0.95, {0.025: 0, 0.1: 0, INF: 10}) == 0.1
    # First bucket starts at 0
    assert histogram_quantile(0.5, {0.01: 10, INF: 10}) == 0.005


def test_window_needs_two_scrapes_then_measures_the_interval():
    window = EngineWindow()
    first = parse_vllm(vllm_metrics(tokens=1000, itl=(10, 10, 10, 10)))
    assert window.update(first, t=100.0) == (None, None)
    # 5 s later: 62.5 tokens/s, and 100 new inter-token gaps, 90 under 25 ms
    second = parse_vllm(vllm_metrics(tokens=1312.5, itl=(100, 110, 110, 110)))
    itl_p95_ms, gen_tps = window.update(second, t=105.0)
    assert gen_tps == 62.5
    assert itl_p95_ms == 37.5


def test_window_without_new_tokens_has_no_latency():
    # Voxtral realtime: vLLM records no inter-token latency, the histogram stays at 0
    window = EngineWindow()
    window.update(parse_vllm(vllm_metrics(tokens=0)), t=0.0)
    itl_p95_ms, gen_tps = window.update(parse_vllm(vllm_metrics(tokens=125)), t=10.0)
    assert itl_p95_ms is None
    assert gen_tps == 12.5


def test_window_after_an_engine_restart():
    window = EngineWindow()
    window.update(parse_vllm(vllm_metrics(tokens=5000, itl=(50, 50, 50, 50))), t=0.0)
    # Counters started again from 0
    assert window.update(parse_vllm(vllm_metrics(tokens=10, itl=(1, 1, 1, 1))), t=5.0) == (None, None)
    assert window.update(parse_vllm(vllm_metrics(tokens=20, itl=(1, 1, 1, 1))), t=10.0) == (None, 2.0)


def test_engine_health_entries():
    assert engine_health(None, None, None) == {"up": False}
    sample = EngineSample(running=12, waiting=0, deferred=1, kv=0.61234)
    assert engine_health(sample, 48.0, 150.0) == {
        "up": True, "running": 12, "waiting": 0, "deferred": 1, "kv": 0.612,
        "itl_p95_ms": 48.0, "gen_tps": 150.0,
    }


def test_status_payloads():
    engines = (Engine("voxtral", "http://a:8000"), Engine("translategemma", "http://b:8000"))
    pool = Pool(name="l40s-1", engines=engines, node="gpu-node-2", gpu="L40S", budget=100)
    assert status_payload(pool) == {
        "pool": "l40s-1", "node": "gpu-node-2", "gpu": "L40S", "budget": 100,
        "engines": ["voxtral", "translategemma"], "online": True,
    }
    bare = Pool(name="l40s-1", engines=engines[:1])
    assert status_payload(bare) == {"pool": "l40s-1", "engines": ["voxtral"], "online": True}
    assert offline_payload(pool) == {"pool": "l40s-1", "online": False}
