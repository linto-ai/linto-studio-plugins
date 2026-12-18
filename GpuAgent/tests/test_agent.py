import asyncio
import json

import httpx
import pytest

from gpu_agent import agent as agent_module
from gpu_agent.agent import PoolAgent
from gpu_agent.config import Engine, Pool, Settings
from tests.fixtures import dcgm_metrics, vllm_metrics

POOL = Pool(
    name="l40s-1",
    node="gpu-node-2",
    gpu="L40S",
    budget=100,
    engines=(Engine("voxtral", "http://voxtral:8000"), Engine("translategemma", "http://gemma:8000")),
)


def make_http(routes: dict) -> httpx.AsyncClient:
    """`routes`: URL -> (status, text), or an exception to raise."""
    def handler(request: httpx.Request) -> httpx.Response:
        answer = routes.get(str(request.url))
        if answer is None:
            return httpx.Response(404)
        if isinstance(answer, Exception):
            raise answer
        status, text = answer
        return httpx.Response(status, text=text)
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def healthy_routes(tokens=1000.0):
    return {
        "http://voxtral:8000/health": (200, ""),
        "http://voxtral:8000/metrics": (200, vllm_metrics(running=0, capacity=0, deferred=2, tokens=tokens)),
        "http://gemma:8000/health": (200, ""),
        "http://gemma:8000/metrics": (200, vllm_metrics(running=3, capacity=1, deferred=0, kv=0.04,
                                                        model='model_name="gemma"')),
        "http://gpu-node-2:9400/metrics": (200, dcgm_metrics(dram=0.83, reasons=4)),
    }


def settings(**kw) -> Settings:
    return Settings(pools=(POOL,), dcgm_endpoint="http://gpu-node-2:9400/metrics", **kw)


async def test_collect_builds_the_health_payload():
    async with make_http(healthy_routes()) as http:
        payload = await PoolAgent(POOL, settings(), http).collect()
    assert payload["pool"] == "l40s-1"
    assert payload["dram_active"] == 0.83 and payload["throttled"] is False
    assert payload["engines"]["voxtral"] == {
        "up": True, "running": 0, "waiting": 0, "deferred": 2, "kv": 0.031,
        "itl_p95_ms": None, "gen_tps": None,
    }
    assert payload["engines"]["translategemma"]["waiting"] == 1


async def test_an_engine_whose_health_fails_is_down_and_restarts_its_window():
    routes = healthy_routes()
    async with make_http(routes) as http:
        pool_agent = PoolAgent(POOL, settings(), http)
        await pool_agent.collect()
        routes["http://voxtral:8000/health"] = (503, "")
        down = await pool_agent.collect()
        assert down["engines"]["voxtral"] == {"up": False}
        assert down["engines"]["translategemma"]["up"] is True
        routes["http://voxtral:8000/health"] = (200, "")
        back = await pool_agent.collect()
        # First scrape after the outage: no interval to measure yet
        assert back["engines"]["voxtral"]["up"] is True
        assert back["engines"]["voxtral"]["gen_tps"] is None


async def test_unreachable_engine_and_dcgm_read_as_down_and_unknown():
    routes = healthy_routes()
    routes["http://gemma:8000/health"] = httpx.ConnectError("refused")
    routes["http://gpu-node-2:9400/metrics"] = httpx.ConnectError("refused")
    async with make_http(routes) as http:
        payload = await PoolAgent(POOL, settings(), http).collect()
    assert payload["engines"]["translategemma"] == {"up": False}
    assert payload["dram_active"] is None and payload["throttled"] is None


async def test_without_dcgm_endpoint_gpu_figures_are_null():
    async with make_http(healthy_routes()) as http:
        payload = await PoolAgent(POOL, Settings(pools=(POOL,)), http).collect()
    assert payload["dram_active"] is None and payload["throttled"] is None


class FakeClient:
    """Stands for aiomqtt.Client: records the Will and the publications."""

    instances: list["FakeClient"] = []

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.published: list[tuple[str, dict, int, bool]] = []
        FakeClient.instances.append(self)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def publish(self, topic, payload, qos=0, retain=False):
        self.published.append((topic, json.loads(payload), qos, retain))


@pytest.fixture
def fake_mqtt(monkeypatch):
    FakeClient.instances = []
    monkeypatch.setattr(agent_module.aiomqtt, "Client", FakeClient)
    return FakeClient


async def test_session_announces_publishes_health_and_says_offline_on_stop(fake_mqtt):
    async with make_http(healthy_routes()) as http:
        pool_agent = PoolAgent(POOL, settings(health_interval_s=1.0, scrape_timeout_s=0.5), http)
        task = asyncio.create_task(pool_agent.run())
        await asyncio.sleep(0.05)
        pool_agent.stop()
        await asyncio.wait_for(task, timeout=2)

    client = fake_mqtt.instances[0]
    assert client.kwargs["identifier"] == "gpu-agent-l40s-1"
    will = client.kwargs["will"]
    assert will.topic == "gpu/out/l40s-1/status" and will.retain and will.qos == 1
    assert json.loads(will.payload) == {"pool": "l40s-1", "online": False}

    topics = [(t, p.get("online"), q, r) for t, p, q, r in client.published]
    assert topics[0] == ("gpu/out/l40s-1/status", True, 1, True)
    assert ("gpu/out/l40s-1/health", None, 0, False) in topics
    assert topics[-1] == ("gpu/out/l40s-1/status", False, 1, True)
