"""Entry point: one PoolAgent per pool of the node, stopped on SIGTERM/SIGINT."""

import asyncio
import logging
import signal
import sys

import httpx

from gpu_agent.agent import PoolAgent
from gpu_agent.config import ConfigError, load_settings


async def run(settings) -> None:
    logger = logging.getLogger("gpu_agent")
    async with httpx.AsyncClient(timeout=settings.scrape_timeout_s) as http:
        agents = [PoolAgent(pool, settings, http) for pool in settings.pools]
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(sig, lambda: [a.stop() for a in agents])
        for pool in settings.pools:
            logger.info(
                "Pool %s: engines %s, GPU %d%s",
                pool.name,
                ", ".join(f"{e.name} ({e.url})" for e in pool.engines),
                pool.gpu_index,
                f", budget {pool.budget}" if pool.budget is not None else "",
            )
        if not settings.dcgm_endpoint:
            logger.warning("DCGM_ENDPOINT not set: dram_active and throttled are published as null")
        await asyncio.gather(*(a.run() for a in agents))


def main() -> None:
    try:
        settings = load_settings()
    except ConfigError as exc:
        print(f"Configuration error: {exc}", file=sys.stderr)
        sys.exit(1)
    logging.basicConfig(
        level=getattr(logging, settings.log_level.upper(), logging.INFO),
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
        datefmt="%Y-%m-%dT%H:%M:%S",
    )
    logging.getLogger("httpx").setLevel(logging.WARNING)
    asyncio.run(run(settings))
    logging.getLogger("gpu_agent").info("GPU agent stopped")


if __name__ == "__main__":
    main()
