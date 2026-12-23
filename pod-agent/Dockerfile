# Build graft + graftd from source against the exact same Debian bookworm glibc
# as the runtime image (upstream prebuilt binaries target glibc 2.43+).
FROM node:24-slim AS graft-builder
ARG GRAFT_VERSION=v0.3.1
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential cmake git curl ca-certificates pkg-config \
    libsqlite3-dev libyaml-dev \
  && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 --branch "${GRAFT_VERSION}" --recurse-submodules --shallow-submodules \
    https://github.com/AEndrix03/Graft.git /src/graft
WORKDIR /src/graft
RUN cmake -S third_party/llama.cpp -B third_party/llama.cpp/build \
    -DBUILD_SHARED_LIBS=ON -DGGML_NATIVE=OFF \
    -DLLAMA_CURL=OFF -DLLAMA_BUILD_SERVER=OFF \
    -DLLAMA_BUILD_TOOLS=OFF -DLLAMA_BUILD_EXAMPLES=OFF \
    -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_COMMON=OFF -DLLAMA_BUILD_APP=OFF \
    -DCMAKE_BUILD_TYPE=Release \
  && cmake --build third_party/llama.cpp/build -j"$(nproc)"
RUN SV_VERSION="$(cat third_party/sqlite-vec/VERSION)" \
  && SV_MAJOR="$(echo "$SV_VERSION" | cut -d. -f1)" \
  && SV_MINOR="$(echo "$SV_VERSION" | cut -d. -f2)" \
  && SV_PATCH="$(echo "$SV_VERSION" | cut -d. -f3 | sed 's/-.*//')" \
  && SV_DATE="$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  && SV_SOURCE="$(cd third_party/sqlite-vec && git log -n 1 --pretty=format:%H 2>/dev/null || echo unknown)" \
  && sed \
    -e "s/\${VERSION}/$SV_VERSION/g" \
    -e "s/\${DATE}/$SV_DATE/g" \
    -e "s/\${SOURCE}/$SV_SOURCE/g" \
    -e "s/\${VERSION_MAJOR}/$SV_MAJOR/g" \
    -e "s/\${VERSION_MINOR}/$SV_MINOR/g" \
    -e "s/\${VERSION_PATCH}/$SV_PATCH/g" \
    third_party/sqlite-vec/sqlite-vec.h.tmpl > third_party/sqlite-vec/sqlite-vec.h \
  && cmake -B build -DCMAKE_BUILD_TYPE=Release \
  && cmake --build build -j"$(nproc)" \
  && mkdir -p /out/bin /out/lib \
  && cp -f build/graft build/graftd /out/bin/ \
  && find third_party/llama.cpp/build \( -type f -o -type l \) -name '*.so*' -exec cp -a {} /out/lib/ \;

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

# Graft semantic memory CLI + daemon (compiled against bookworm glibc in graft-builder)
RUN apt-get update && apt-get install -y --no-install-recommends \
    libyaml-0-2 libsqlite3-0 libgomp1 \
  && rm -rf /var/lib/apt/lists/*
COPY --from=graft-builder /out/bin/ /usr/local/bin/
COPY --from=graft-builder /out/lib/ /usr/local/lib/
RUN ldconfig \
  && ! ldd /usr/local/bin/graft /usr/local/bin/graftd | grep -q "not found" \
  && (graft --version || graft --help >/dev/null)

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
