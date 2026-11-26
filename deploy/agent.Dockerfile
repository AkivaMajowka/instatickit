# syntax=docker/dockerfile:1
# The InstaticKit host agent: one compiled executable in a slim image. It is the
# only InstaticKit component with Docker access, so it carries nothing else: no
# source tree, no package manager.
ARG BUN_VERSION=1.3.2

FROM oven/bun:${BUN_VERSION}-slim AS build
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile \
  && bun build apps/agent/src/index.ts --compile --minify --outfile /out/instatickit-agent

FROM debian:bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /out/instatickit-agent /usr/local/bin/instatickit-agent
ENV AGENT_STATE_DIR=/var/lib/instatickit-agent
VOLUME /var/lib/instatickit-agent
# Runs as root: access to the Docker socket is root-equivalent anyway, and
# the agent's own policy, not its Unix user, is what limits what it does.
ENTRYPOINT ["instatickit-agent"]
CMD ["run"]
