"""One pool: its MQTT connection, its retained status and its periodic health."""

import asyncio
import json
import logging
import time

import aiomqtt
import httpx

from gpu_agent.config import Pool, Settings
from gpu_agent.health import (
    EngineWindow,
    engine_health,
    health_payload,
    offline_payload,
    status_payload,
)
from gpu_agent.metrics import EngineSample, GpuSample, parse_dcgm, parse_vllm

logger = logging.getLogger(__name__)

RECONNECT_DELAY_S = 3.0


class PoolAgent:
    """Announces one pool and publishes its health.

    One MQTT connection per pool, so that each pool has its own Last Will.
    """

    def __init__(self, pool: Pool, settings: Settings, http: httpx.AsyncClient) -> None:
        self.pool = pool
        self.settings = settings
        self.http = http
        self.status_topic = f"gpu/out/{pool.name}/status"
        self.health_topic = f"gpu/out/{pool.name}/health"
        self._windows = {e.name: EngineWindow() for e in pool.engines}
        self._engine_up: dict[str, bool | None] = {e.name: None for e in pool.engines}
        self._dcgm_ok: bool | None = None
        self._client: aiomqtt.Client | None = None
        self._stop = asyncio.Event()

    # ---- collection ----

    async def _scrape_engine(self, engine) -> EngineSample | None:
        try:
            health = await self.http.get(f"{engine.url}/health")
            if health.status_code != 200:
                raise RuntimeError(f"/health answered {health.status_code}")
            metrics = await self.http.get(f"{engine.url}/metrics")
            metrics.raise_for_status()
            sample = parse_vllm(metrics.text)
        except Exception as exc:  # noqa: BLE001 - any failure means the engine is down
            if self._engine_up[engine.name] is not False:
                logger.warning("Pool %s: engine %s down (%s)", self.pool.name, engine.name, exc)
            self._engine_up[engine.name] = False
            return None
        if self._engine_up[engine.name] is False:
            logger.info("Pool %s: engine %s up again", self.pool.name, engine.name)
        self._engine_up[engine.name] = True
        return sample

    async def _scrape_gpu(self) -> GpuSample:
        if not self.settings.dcgm_endpoint:
            return GpuSample()
        try:
            response = await self.http.get(self.settings.dcgm_endpoint)
            response.raise_for_status()
            sample = parse_dcgm(response.text, self.pool.gpu_index, self.pool.node)
        except Exception as exc:  # noqa: BLE001
            if self._dcgm_ok is not False:
                logger.warning("Pool %s: DCGM exporter unreachable (%s)", self.pool.name, exc)
            self._dcgm_ok = False
            return GpuSample()
        if self._dcgm_ok is False:
            logger.info("Pool %s: DCGM exporter reachable again", self.pool.name)
        self._dcgm_ok = True
        return sample

    async def collect(self) -> dict:
        """Scrape every engine of the pool and the GPU, return the health payload."""
        results = await asyncio.gather(
            *(self._scrape_engine(e) for e in self.pool.engines), self._scrape_gpu()
        )
        t = time.monotonic()
        engines = {}
        for engine, sample in zip(self.pool.engines, results[:-1]):
            window = self._windows[engine.name]
            if sample is None:
                window.reset()
                engines[engine.name] = engine_health(None, None, None)
            else:
                itl_p95_ms, gen_tps = window.update(sample, t)
                engines[engine.name] = engine_health(sample, itl_p95_ms, gen_tps)
        return health_payload(self.pool, engines, results[-1])

    # ---- MQTT ----

    async def _publish(self, topic: str, payload: dict, qos: int, retain: bool) -> None:
        await self._client.publish(topic, json.dumps(payload), qos=qos, retain=retain)

    async def _health_loop(self) -> None:
        interval = self.settings.health_interval_s
        next_at = time.monotonic()
        while True:
            payload = await self.collect()
            await self._publish(self.health_topic, payload, qos=0, retain=False)
            logger.debug("Pool %s health: %s", self.pool.name, payload)
            # A slow round shifts the next ones rather than running them back to back
            next_at = max(next_at + interval, time.monotonic())
            await asyncio.sleep(next_at - time.monotonic())

    async def _status_loop(self) -> None:
        # Published again periodically so that a broker restarted without
        # persistence gets the retained status back.
        while True:
            await self._publish(self.status_topic, status_payload(self.pool), qos=1, retain=True)
            await asyncio.sleep(self.settings.status_heartbeat_s)

    async def _session(self) -> None:
        s = self.settings
        will = aiomqtt.Will(
            topic=self.status_topic,
            payload=json.dumps(offline_payload(self.pool)),
            qos=1,
            retain=True,
        )
        async with aiomqtt.Client(
            hostname=s.broker_host,
            port=s.broker_port,
            username=s.broker_username,
            password=s.broker_password,
            identifier=f"gpu-agent-{self.pool.name}",
            keepalive=s.broker_keepalive,
            clean_session=True,
            will=will,
        ) as client:
            self._client = client
            logger.info("Pool %s: connected to %s:%d", self.pool.name, s.broker_host, s.broker_port)
            try:
                tasks = [asyncio.create_task(self._status_loop()),
                         asyncio.create_task(self._health_loop())]
                stop = asyncio.create_task(self._stop.wait())
                done, _ = await asyncio.wait([*tasks, stop], return_when=asyncio.FIRST_COMPLETED)
                for task in [*tasks, stop]:
                    task.cancel()
                await asyncio.gather(*tasks, stop, return_exceptions=True)
                for task in done:
                    if task is not stop and task.exception():
                        raise task.exception()
                if self._stop.is_set():
                    # A clean disconnect sends no Last Will: say offline ourselves
                    await self._publish(self.status_topic, offline_payload(self.pool), qos=1, retain=True)
                    logger.info("Pool %s: published offline", self.pool.name)
            finally:
                self._client = None

    async def run(self) -> None:
        while not self._stop.is_set():
            try:
                await self._session()
            except aiomqtt.MqttError as exc:
                if self._stop.is_set():
                    break
                logger.warning("Pool %s: MQTT connection lost (%s), reconnecting in %.0f s",
                               self.pool.name, exc, RECONNECT_DELAY_S)
                try:
                    await asyncio.wait_for(self._stop.wait(), timeout=RECONNECT_DELAY_S)
                except asyncio.TimeoutError:
                    pass

    def stop(self) -> None:
        self._stop.set()
