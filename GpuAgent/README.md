# GPU agent

Announces the GPU pools of a node on MQTT and publishes their health. A pool is one GPU and the vLLM engines sharing it (Voxtral and TranslateGemma on one L40S, for instance). The agent measures and publishes: it takes no decision. The Scheduler is meant to use the status to know the pools and their budget, and the health as a circuit breaker when it admits a stream.

Run one agent per GPU node. It only reads HTTP endpoints (vLLM, DCGM exporter): it needs no access to the GPU.

## MQTT

| Topic | QoS | Retained | Published |
|---|---|---|---|
| `gpu/out/<pool>/status` | 1 | yes | On connection, then every `STATUS_HEARTBEAT_S`. Last Will and clean stop: `{"pool", "online": false}` |
| `gpu/out/<pool>/health` | 0 | no | Every `HEALTH_INTERVAL_S` |

Status:

```json
{ "pool": "l40s-1", "node": "linto-gpu-2", "gpu": "L40S", "budget": 100,
  "engines": ["voxtral", "translategemma"], "online": true }
```

`node`, `gpu` and `budget` are only sent when configured.

Health:

```json
{ "pool": "l40s-1",
  "engines": {
    "voxtral": { "up": true, "running": 0, "waiting": 0, "deferred": 12, "kv": 0.61,
                 "itl_p95_ms": null, "gen_tps": 150.2 },
    "translategemma": { "up": true, "running": 5, "waiting": 0, "deferred": 0, "kv": 0.04,
                        "itl_p95_ms": 21.3, "gen_tps": 412.0 }
  },
  "dram_active": 0.83, "throttled": false }
```

| Field | Source | Meaning |
|---|---|---|
| `up` | `GET /health` and `GET /metrics` of the engine | `false` when either fails; the entry then carries nothing else |
| `running` | `vllm:num_requests_running` | Requests in the batch |
| `waiting` | `vllm:num_requests_waiting_by_reason{reason="capacity"}` | Requests waiting for scheduling capacity: the queue. Falls back to `vllm:num_requests_waiting` on a vLLM that does not split it by reason |
| `deferred` | `vllm:num_requests_waiting_by_reason{reason="deferred"}` | Requests held by a transient constraint. A healthy Voxtral realtime session sits here between its audio chunks: this is not a queue. `null` without the split |
| `kv` | `vllm:kv_cache_usage_perc` | KV cache used, 0 to 1 |
| `itl_p95_ms` | `vllm:inter_token_latency_seconds` | 95th percentile of the inter-token latency over the last interval, from the histogram buckets. `null` with no token timed in the interval |
| `gen_tps` | `vllm:generation_tokens_total` | Tokens generated per second over the last interval |
| `dram_active` | `DCGM_FI_PROF_DRAM_ACTIVE` | Device memory activity, 0 to 1 |
| `throttled` | `DCGM_FI_DEV_CLOCKS_EVENT_REASONS` | `true` on hardware slowdown, thermal slowdown or power brake. The software power cap is left out: a fully loaded card reaches it. `null` when the field is not exported |

The figures over an interval (`itl_p95_ms`, `gen_tps`) are `null` on the first scrape, after an engine came back and after a counter went down (engine restarted). An engine with several cores is summed; `kv` is the fullest core.

vLLM does not time the tokens of a realtime session: each of its steps counts as a prefill. `itl_p95_ms` therefore stays `null` for Voxtral realtime; `gen_tps` and `kv` are the figures to watch there.

## Configuration

The pools are a JSON list, given inline (`GPU_AGENT_POOLS`) or as a file (`GPU_AGENT_POOLS_FILE`):

```json
[
  {
    "name": "l40s-1",
    "node": "linto-gpu-2",
    "gpu": "L40S",
    "gpu_index": 0,
    "budget": 100,
    "engines": [
      { "name": "voxtral", "url": "http://linto-vllm-hc-voxtral:8000" },
      { "name": "translategemma", "url": "http://linto-vllm-hc-translategemma:8000" }
    ]
  }
]
```

| Key | Required | Role |
|---|---|---|
| `name` | yes | Pool name, `[A-Za-z0-9._-]`, at most 64 characters. Unique |
| `engines` | yes | Engines sharing the GPU: `name` (same characters, unique in the pool) and `url`, the base URL of the vLLM server |
| `node` | no | Node of the GPU. With `NODE_NAME` set, the agent keeps the pools of its node only. With DCGM, it must be the node name DCGM reports as `Hostname` (the Kubernetes node name) |
| `gpu` | no | GPU model, announced as is |
| `gpu_index` | no | Index of the GPU in DCGM (`gpu` label), 0 by default |
| `budget` | no | Positive integer announced in the status. Without it, the pool is announced for its health only |

| ENV | Default | Role |
|---|---|---|
| `GPU_AGENT_POOLS` / `GPU_AGENT_POOLS_FILE` | | The pools, inline or as a file. One of the two |
| `NODE_NAME` | | Node of the agent (Kubernetes: `spec.nodeName` through the downward API). Empty: every pool of the list |
| `DCGM_ENDPOINT` | | `/metrics` URL of the DCGM exporter **of the same node**. Empty: `dram_active` and `throttled` are `null` |
| `HEALTH_INTERVAL_S` | 5 | Period of the health |
| `SCRAPE_TIMEOUT_S` | 2 | Timeout of each HTTP request, lower than `HEALTH_INTERVAL_S` |
| `STATUS_HEARTBEAT_S` | 60 | Period at which the retained status is published again, for a broker restarted without persistence |
| `BROKER_HOST`, `BROKER_PORT`, `BROKER_USERNAME`, `BROKER_PASSWORD`, `BROKER_KEEPALIVE` | localhost, 1883, , , 60 | MQTT broker |
| `LOG_LEVEL` | INFO | `DEBUG` logs every health payload |

The agent exits with an error when the configuration is invalid or when no pool is left for `NODE_NAME`.

## Deployment notes

- **One agent per pool.** Each pool has its own MQTT connection, so its own Last Will, under the client id `gpu-agent-<pool>`. A second agent announcing the same pool takes the connection over, and both then reconnect in turn.
- **DCGM exporter of the node.** DCGM series are filtered on `gpu_index` and on `node`. Behind a Service that balances over the exporters of several nodes, half of the scrapes land on another node and read as unknown: use a node-local address (pod or host IP, or a Service with `internalTrafficPolicy: Local`).
- **Throttling.** The default counters of dcgm-exporter do not include `DCGM_FI_DEV_CLOCKS_EVENT_REASONS`: add it to its counters CSV for `throttled` to be published.

## Tests

```bash
make test-unit-gpuagent   # or: cd GpuAgent && uv run --extra dev pytest -q
```

## Image

Built by Jenkins as `lintoai/studio-plugins-gpu-agent`, with the other plugins (`latest-unstable` from `next`, the release version from `main`). Build context: this folder.
