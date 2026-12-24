# syntax=docker/dockerfile:1
# ConclaveHub Cloud Worker / Member Node image (`conclavehub-worker:latest`).
# Lightweight runtime that joins a self-hosted or Managed Cloud ConclaveHub server as a compute member.

FROM node:22-bookworm-slim AS build

RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/conclavehub
COPY . .

RUN npm ci \
 && npm run build \
 && npm cache clean --force

FROM node:22-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      git \
      openssh-client \
      procps \
      python3 \
      ripgrep \
      tmux \
 && rm -rf /var/lib/apt/lists/*

ARG CONCLAVEHUB_RUNTIME_USER=conclavehub
ARG PUID=1000
ARG PGID=1000
RUN groupadd -g "${PGID}" "${CONCLAVEHUB_RUNTIME_USER}" \
 && useradd -m -u "${PUID}" -g "${PGID}" -s /bin/bash "${CONCLAVEHUB_RUNTIME_USER}"

WORKDIR /opt/conclavehub
COPY --from=build --chown=${PUID}:${PGID} /opt/conclavehub/package.json /opt/conclavehub/package-lock.json ./
COPY --from=build --chown=${PUID}:${PGID} /opt/conclavehub/node_modules ./node_modules
COPY --from=build --chown=${PUID}:${PGID} /opt/conclavehub/dist ./dist
COPY --from=build --chown=${PUID}:${PGID} /opt/conclavehub/config ./config

USER ${CONCLAVEHUB_RUNTIME_USER}

ENV NODE_ENV=production \
    CONCLAVEHUB_HOST=127.0.0.1 \
    CONCLAVEHUB_PORT=3155 \
    CONCLAVEHUB_MEMBER_MODE=1

EXPOSE 3155

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS http://127.0.0.1:3155/api/status || exit 1

# A worker dials out to its host and has no login of its own, so nothing outside the container may reach it.
# To publish the port anyway, set CONCLAVEHUB_PASSWORD and CONCLAVEHUB_HOST=0.0.0.0.
CMD ["node", "dist/index.js", "web", "--port", "3155"]
