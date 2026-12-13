FROM docker.io/oven/bun:1.3.13-alpine

# su-exec drops root after the entrypoint has fixed volume ownership. The proxy
# runs as its own uid/gid 10001, not the image's bun user (1000), which on a host
# without user namespaces is usually a real login account.
RUN apk add --no-cache su-exec \
 && addgroup -S -g 10001 proxy \
 && adduser -S -D -H -u 10001 -G proxy -s /sbin/nologin proxy

WORKDIR /app

# Install dependencies (only devDeps needed — Bun runs TS directly)
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile

# Copy application source
COPY README.md ./
COPY src ./src
COPY docker-entrypoint.sh /usr/local/bin/

# Data directory — mount a volume here in production
RUN mkdir -p /data && chown proxy:proxy /data
VOLUME ["/data"]

ENV PORT=8080 \
    DB_PATH=/data/data.db

EXPOSE 8080

# The first start after an upgrade may backfill summary tables; give it time.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/health" || exit 1

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["bun", "run", "/app/src/index.ts"]
