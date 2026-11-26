# syntax=docker/dockerfile:1
ARG BUN_VERSION=1.3.2

FROM oven/bun:${BUN_VERSION}-slim AS build
WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile && bun run build

FROM oven/bun:${BUN_VERSION}-slim AS runtime
WORKDIR /app
# Set by the release workflow; shown with the version in the dashboard.
ARG INSTATICKIT_COMMIT=""
ENV INSTATICKIT_COMMIT=${INSTATICKIT_COMMIT} \
    NODE_ENV=production \
    PORT=8080 \
    WEB_DIST_DIR=apps/web/dist

COPY --chown=bun:bun package.json bun.lock tsconfig.base.json ./
COPY --chown=bun:bun apps/api ./apps/api
COPY --chown=bun:bun apps/worker ./apps/worker
COPY --chown=bun:bun apps/agent/package.json ./apps/agent/package.json
COPY --chown=bun:bun apps/web/package.json ./apps/web/package.json
COPY --chown=bun:bun packages ./packages
RUN bun install --frozen-lockfile --production && rm -rf apps/*/test packages/*/test
COPY --from=build --chown=bun:bun /app/apps/web/dist ./apps/web/dist

USER bun
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT ?? 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# The API process. It applies database migrations before it starts listening.
# The same image runs the worker: CMD ["bun", "run", "apps/worker/src/index.ts"].
CMD ["bun", "run", "apps/api/src/index.ts"]
