"""Settings from the environment, and the pools of the node."""

import json
import os
import re
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

# MQTT topic levels: no '/', '+' or '#'
NAME_PATTERN = re.compile(r"^[A-Za-z0-9._-]{1,64}$")


class ConfigError(ValueError):
    """Invalid agent configuration."""


@dataclass(frozen=True)
class Engine:
    name: str
    url: str


@dataclass(frozen=True)
class Pool:
    name: str
    engines: tuple[Engine, ...]
    node: str | None = None
    gpu: str | None = None
    gpu_index: int = 0
    budget: int | None = None


@dataclass(frozen=True)
class Settings:
    pools: tuple[Pool, ...]
    broker_host: str = "localhost"
    broker_port: int = 1883
    broker_username: str | None = None
    broker_password: str | None = None
    broker_keepalive: int = 60
    node_name: str | None = None
    dcgm_endpoint: str | None = None
    health_interval_s: float = 5.0
    status_heartbeat_s: float = 60.0
    scrape_timeout_s: float = 2.0
    log_level: str = "INFO"


def _name(value, label: str) -> str:
    if not isinstance(value, str) or not NAME_PATTERN.match(value):
        raise ConfigError(f"{label} must match {NAME_PATTERN.pattern}")
    return value


def _optional_str(value, label: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str) or not value.strip():
        raise ConfigError(f"{label} must be a non-empty string")
    return value


def _engine(raw, label: str) -> Engine:
    if not isinstance(raw, dict):
        raise ConfigError(f"{label} must be an object")
    name = _name(raw.get("name"), f"{label}.name")
    url = raw.get("url")
    if not isinstance(url, str) or not url.startswith(("http://", "https://")):
        raise ConfigError(f"{label}.url must be an http(s) URL")
    return Engine(name=name, url=url.rstrip("/"))


def _pool(raw, label: str) -> Pool:
    if not isinstance(raw, dict):
        raise ConfigError(f"{label} must be an object")
    name = _name(raw.get("name"), f"{label}.name")
    label = f'{label} "{name}"'
    engines_raw = raw.get("engines")
    if not isinstance(engines_raw, list) or not engines_raw:
        raise ConfigError(f"{label}: engines must be a non-empty list")
    engines = tuple(_engine(e, f"{label}.engines[{i}]") for i, e in enumerate(engines_raw))
    names = [e.name for e in engines]
    if len(set(names)) != len(names):
        raise ConfigError(f"{label}: duplicate engine name")
    gpu_index = raw.get("gpu_index", 0)
    if not isinstance(gpu_index, int) or isinstance(gpu_index, bool) or gpu_index < 0:
        raise ConfigError(f"{label}: gpu_index must be an integer >= 0")
    budget = raw.get("budget")
    if budget is not None and (not isinstance(budget, int) or isinstance(budget, bool) or budget < 1):
        raise ConfigError(f"{label}: budget must be an integer >= 1")
    return Pool(
        name=name,
        engines=engines,
        node=_optional_str(raw.get("node"), f"{label}.node"),
        gpu=_optional_str(raw.get("gpu"), f"{label}.gpu"),
        gpu_index=gpu_index,
        budget=budget,
    )


def parse_pools(text: str, node_name: str | None = None) -> tuple[Pool, ...]:
    """Pools of the JSON list `text`, restricted to `node_name` when given."""
    try:
        raw = json.loads(text)
    except json.JSONDecodeError as exc:
        raise ConfigError(f"pools: invalid JSON ({exc})") from exc
    if not isinstance(raw, list):
        raise ConfigError("pools must be a JSON list")
    pools = tuple(_pool(p, f"pools[{i}]") for i, p in enumerate(raw))
    names = [p.name for p in pools]
    if len(set(names)) != len(names):
        raise ConfigError("pools: duplicate pool name")
    if node_name:
        pools = tuple(p for p in pools if p.node == node_name)
    if not pools:
        where = f" for node {node_name}" if node_name else ""
        raise ConfigError(f"no pool configured{where}")
    return pools


def _number(env: dict, key: str, default: float, minimum: float) -> float:
    raw = env.get(key, "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError as exc:
        raise ConfigError(f"{key} must be a number") from exc
    if value < minimum:
        raise ConfigError(f"{key} must be >= {minimum}")
    return value


def load_settings(env: dict | None = None) -> Settings:
    """Settings from `env` (default: os.environ after .envdefault and .env)."""
    if env is None:
        base_dir = Path(__file__).resolve().parent.parent
        load_dotenv(base_dir / ".envdefault")
        load_dotenv(base_dir / ".env", override=True)
        env = dict(os.environ)

    node_name = env.get("NODE_NAME", "").strip() or None
    pools_text = env.get("GPU_AGENT_POOLS", "").strip()
    pools_file = env.get("GPU_AGENT_POOLS_FILE", "").strip()
    if pools_text and pools_file:
        raise ConfigError("set GPU_AGENT_POOLS or GPU_AGENT_POOLS_FILE, not both")
    if pools_file:
        try:
            pools_text = Path(pools_file).read_text(encoding="utf-8")
        except OSError as exc:
            raise ConfigError(f"GPU_AGENT_POOLS_FILE: {exc}") from exc
    if not pools_text:
        raise ConfigError("GPU_AGENT_POOLS or GPU_AGENT_POOLS_FILE is required")

    interval = _number(env, "HEALTH_INTERVAL_S", 5.0, 1.0)
    timeout = _number(env, "SCRAPE_TIMEOUT_S", 2.0, 0.1)
    if timeout >= interval:
        raise ConfigError("SCRAPE_TIMEOUT_S must be lower than HEALTH_INTERVAL_S")

    return Settings(
        pools=parse_pools(pools_text, node_name),
        broker_host=env.get("BROKER_HOST", "").strip() or "localhost",
        broker_port=int(_number(env, "BROKER_PORT", 1883, 1)),
        broker_username=env.get("BROKER_USERNAME", "").strip() or None,
        broker_password=env.get("BROKER_PASSWORD", "") or None,
        broker_keepalive=int(_number(env, "BROKER_KEEPALIVE", 60, 5)),
        node_name=node_name,
        dcgm_endpoint=env.get("DCGM_ENDPOINT", "").strip() or None,
        health_interval_s=interval,
        status_heartbeat_s=_number(env, "STATUS_HEARTBEAT_S", 60.0, 5.0),
        scrape_timeout_s=timeout,
        log_level=env.get("LOG_LEVEL", "").strip() or "INFO",
    )
