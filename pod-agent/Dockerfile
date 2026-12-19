FROM node:24-slim

# System tools + Playwright/Chromium runtime (supports both amd64 and arm64/OCI Ampere)
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
ENV PLAYWRIGHT_MCP_CONFIG=/opt/pod-agent/playwright-cli.config.json
ENV PLAYWRIGHT_MCP_HEADLESS=true
ENV PLAYWRIGHT_MCP_SANDBOX=false
ENV PLAYWRIGHT_MCP_BROWSER=chromium
ENV NODE_PATH=/usr/local/lib/node_modules

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash git curl ca-certificates ripgrep python3 python3-pip procps file \
  && npm install -g @playwright/cli@latest playwright \
  && npx playwright install --with-deps chromium \
  && chmod -R a+rX /ms-playwright \
  && rm -rf /var/lib/apt/lists/* /root/.npm

# Separate layer after Playwright so OCI rebuilds reuse the cached Chromium layer
RUN apt-get update && apt-get install -y --no-install-recommends \
    gnupg openssh-client \
  && mkdir -p -m 755 /etc/apt/keyrings \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update && apt-get install -y --no-install-recommends gh \
  && rm -rf /var/lib/apt/lists/*

# Non-root workspace user
RUN useradd -m -s /bin/bash workspace && mkdir -p /workspace && chown -R workspace:workspace /workspace

WORKDIR /opt/pod-agent
COPY package.json ./
RUN npm install --omit=dev
COPY playwright-cli.config.json ./
COPY builtin-skills ./builtin-skills
COPY src ./src

ENV POD_HOST=0.0.0.0
ENV POD_PORT=4101
ENV WORKSPACE_ROOT=/workspace
ENV ISOLATION_MODE=container

USER workspace
WORKDIR /workspace
EXPOSE 4101

CMD ["node", "/opt/pod-agent/src/server.ts"]
