# Build context = this folder: docker build -f GpuAgent/Dockerfile GpuAgent
FROM python:3.12-slim AS builder

WORKDIR /build
COPY pyproject.toml .
COPY gpu_agent/ gpu_agent/
RUN pip install --no-cache-dir --prefix=/install .

FROM python:3.12-slim

# Broker and HTTP client only: no GPU access, no writable mount
RUN groupadd -r gpuagent && useradd -r -g gpuagent -s /sbin/nologin gpuagent

COPY --from=builder /install /usr/local
COPY gpu_agent/ /app/gpu_agent/
COPY .envdefault /app/

WORKDIR /app

USER gpuagent

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
    CMD python -c "import os; os.kill(1, 0)" || exit 1

CMD ["python", "-m", "gpu_agent.main"]
