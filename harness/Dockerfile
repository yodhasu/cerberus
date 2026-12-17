FROM node:24-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash git curl ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/harness
COPY package.json ./
RUN npm install --omit=dev
COPY src ./src
COPY public ./public

RUN mkdir -p /data/harness/.claude

ENV HARNESS_HOST=0.0.0.0
ENV HARNESS_PORT=4100
ENV HARNESS_DATA_DIR=/data/harness
ENV CLAUDE_CONFIG_DIR=/data/harness/.claude

EXPOSE 4100

CMD ["node", "/opt/harness/src/server.ts"]
