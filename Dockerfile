FROM docker.io/oven/bun:1.3.13-alpine

# su-exec drops root after the entrypoint has fixed volume ownership.
RUN apk add --no-cache su-exec

WORKDIR /app

# Install dependencies (only devDeps needed — Bun runs TS directly)
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile

# Copy application source
COPY *.ts *.html README.md ./
COPY docker-entrypoint.sh /usr/local/bin/

# Data directory — mount a volume here in production
RUN mkdir -p /data && chown bun:bun /data
VOLUME ["/data"]

ENV PORT=8080 \
    DB_PATH=/data/data.db

EXPOSE 8080

# The first start after an upgrade may backfill summary tables; give it time.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/health" || exit 1

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["bun", "run", "/app/index.ts"]
