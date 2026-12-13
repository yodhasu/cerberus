FROM node:24-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash git curl ca-certificates ripgrep python3 python3-pip \
  && rm -rf /var/lib/apt/lists/*

# Non-root workspace user
RUN useradd -m -s /bin/bash workspace && mkdir -p /workspace && chown -R workspace:workspace /workspace

WORKDIR /opt/pod-agent
COPY package.json ./
RUN npm install --omit=dev
COPY src ./src

ENV POD_HOST=0.0.0.0
ENV POD_PORT=4101
ENV WORKSPACE_ROOT=/workspace
ENV ISOLATION_MODE=container

USER workspace
WORKDIR /workspace
EXPOSE 4101

CMD ["node", "/opt/pod-agent/src/server.ts"]
