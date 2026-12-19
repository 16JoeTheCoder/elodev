# Elodev verification sandbox — pytest runner for reference/claimed solutions.
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PORT=8080

# Bytecode is precompiled because submissions cannot write it; setuid bits are dropped as defence in depth.
RUN pip install "pytest==8.3.4" \
 && (python -m compileall -q /usr/local/lib/python3.12 || true) \
 && find / -xdev -perm /6000 -type f -exec chmod a-s {} +

RUN mkdir -p /slots/0 /slots/1
WORKDIR /app
COPY --chown=root:root --chmod=0444 runner.py /app/runner.py

# The runner stays root only to give each submission its own unprivileged uid (10001+).
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=3 \
  CMD ["python", "-I", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=3)"]
CMD ["python", "-u", "/app/runner.py"]
