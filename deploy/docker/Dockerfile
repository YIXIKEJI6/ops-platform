FROM node:24.22.3-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530

# 在系统 CA 包安装前，用官方 Node 镜像内置的根证书校验 Debian HTTPS 源。
RUN install -d /etc/ssl/certs \
    && node -e 'require("node:fs").writeFileSync("/etc/ssl/certs/ca-certificates.crt", require("node:tls").rootCertificates.join("\\n")+"\\n")' \
    && sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates openssh-client python3 \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 0700 -o node -g node /data

WORKDIR /app
COPY package.json integrations.example.json ./
COPY out ./out
COPY server ./server
COPY scripts/sample_docker_host.py scripts/sample_nginx_domains.py ./scripts/
COPY src/domain ./src/domain
COPY deploy/docker/health.mjs ./deploy/docker/health.mjs

ENV NODE_ENV=production OPS_STATE_DIR=/data
USER node
CMD ["node", "server/team-server.ts"]
