FROM node:24-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash git curl ca-certificates tar \
  && rm -rf /var/lib/apt/lists/* \
  && useradd -m -s /bin/bash harness

WORKDIR /opt/harness
COPY package.json ./
RUN npm install --omit=dev
COPY src ./src
COPY bin ./bin
COPY public ./public

RUN mkdir -p /data/harness/.claude && chown -R harness:harness /opt/harness /data/harness

ENV HARNESS_HOST=0.0.0.0
ENV HARNESS_PORT=4100
ENV HARNESS_DATA_DIR=/data/harness
ENV CLAUDE_CONFIG_DIR=/data/harness/.claude
ENV HOME=/home/harness
ENV IS_SANDBOX=1
ENV DISABLE_AUTOUPDATER=1
ENV CLAUDE_AUTO_UPDATE=1

EXPOSE 4100

# Ensure mounted /data/harness volume is owned by non-root harness user (Claude Code blocks bypassPermissions as root)
CMD ["sh", "-c", "chown -R harness:harness /data/harness && exec setpriv --reuid=harness --regid=harness --init-groups node /opt/harness/src/server.ts"]
