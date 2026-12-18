import json

import pytest

from gpu_agent.config import ConfigError, load_settings, parse_pools

POOLS = [
    {
        "name": "l40s-1",
        "node": "gpu-node-2",
        "gpu": "L40S",
        "budget": 100,
        "engines": [
            {"name": "voxtral", "url": "http://vllm-voxtral:8000/"},
            {"name": "translategemma", "url": "http://vllm-gemma:8000"},
        ],
    },
    {
        "name": "a100-1",
        "node": "gpu-node-1",
        "gpu_index": 1,
        "engines": [{"name": "voxtral", "url": "http://vllm-voxtral-2:8000"}],
    },
]


def test_parses_pools_and_strips_trailing_slash():
    pools = parse_pools(json.dumps(POOLS))
    assert [p.name for p in pools] == ["l40s-1", "a100-1"]
    l40s = pools[0]
    assert l40s.budget == 100 and l40s.gpu == "L40S" and l40s.gpu_index == 0
    assert l40s.engines[0].url == "http://vllm-voxtral:8000"
    assert pools[1].budget is None and pools[1].gpu_index == 1


def test_keeps_the_pools_of_the_node():
    pools = parse_pools(json.dumps(POOLS), node_name="gpu-node-1")
    assert [p.name for p in pools] == ["a100-1"]


def test_no_pool_for_the_node_is_an_error():
    with pytest.raises(ConfigError, match="no pool configured for node gpu-node-9"):
        parse_pools(json.dumps(POOLS), node_name="gpu-node-9")


@pytest.mark.parametrize(
    "change, message",
    [
        ({"name": "l40s/1"}, "name must match"),
        ({"engines": []}, "engines must be a non-empty list"),
        ({"engines": [{"name": "voxtral", "url": "ws://x"}]}, "url must be an http"),
        ({"engines": [{"name": "a", "url": "http://x"}, {"name": "a", "url": "http://y"}]},
         "duplicate engine name"),
        ({"budget": 0}, "budget must be an integer >= 1"),
        ({"budget": True}, "budget must be an integer >= 1"),
        ({"gpu_index": -1}, "gpu_index must be an integer >= 0"),
        ({"node": ""}, "node must be a non-empty string"),
    ],
)
def test_rejects_an_invalid_pool(change, message):
    pool = {**POOLS[0], **change}
    with pytest.raises(ConfigError, match=message):
        parse_pools(json.dumps([pool]))


def test_rejects_duplicate_pools_and_bad_json():
    with pytest.raises(ConfigError, match="duplicate pool name"):
        parse_pools(json.dumps([POOLS[0], POOLS[0]]))
    with pytest.raises(ConfigError, match="invalid JSON"):
        parse_pools("[{")
    with pytest.raises(ConfigError, match="must be a JSON list"):
        parse_pools("{}")


def test_settings_from_env_and_file(tmp_path):
    path = tmp_path / "pools.json"
    path.write_text(json.dumps(POOLS))
    settings = load_settings({
        "GPU_AGENT_POOLS_FILE": str(path),
        "NODE_NAME": "gpu-node-2",
        "BROKER_HOST": "broker",
        "BROKER_PORT": "1884",
        "DCGM_ENDPOINT": "http://gpu-node-2:9400/metrics",
        "HEALTH_INTERVAL_S": "10",
    })
    assert [p.name for p in settings.pools] == ["l40s-1"]
    assert settings.broker_host == "broker" and settings.broker_port == 1884
    assert settings.health_interval_s == 10 and settings.scrape_timeout_s == 2
    assert settings.dcgm_endpoint == "http://gpu-node-2:9400/metrics"
    assert settings.broker_username is None


def test_settings_errors(tmp_path):
    with pytest.raises(ConfigError, match="is required"):
        load_settings({})
    with pytest.raises(ConfigError, match="not both"):
        load_settings({"GPU_AGENT_POOLS": "[]", "GPU_AGENT_POOLS_FILE": "x"})
    with pytest.raises(ConfigError, match="GPU_AGENT_POOLS_FILE"):
        load_settings({"GPU_AGENT_POOLS_FILE": str(tmp_path / "missing.json")})
    with pytest.raises(ConfigError, match="lower than HEALTH_INTERVAL_S"):
        load_settings({"GPU_AGENT_POOLS": json.dumps(POOLS), "HEALTH_INTERVAL_S": "2"})
    with pytest.raises(ConfigError, match="BROKER_PORT must be a number"):
        load_settings({"GPU_AGENT_POOLS": json.dumps(POOLS), "BROKER_PORT": "x"})
