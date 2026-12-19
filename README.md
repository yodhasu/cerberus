# Project Cerberus

Persistent cloud workstation separating the **shared AI harness** (multi-tier relay + Claude Agent SDK + direct provider APIs) from the **isolated user workspace pod** (Docker + gVisor `runsc`).

## Architecture

- **`harness/`** (Control Plane + AI Harness, port `4100`)
  - Multi-tier Relay (`CERBERUS-1`, `CERBERUS-2`, `CERBERUS-3`, `OUTPUT`) plus Claude Code SDK and Custom provider modes (`anthropic`, `openai-responses`, `openai-chat`, `gemini`) with surrogate-safe JSON serialization
  - Shared `McpHub` (`http`, `sse`, `stdio`) + Claude Code plugin/MCP discovery respecting `CLAUDE_CONFIG_DIR` (`/data/harness/.claude` in Docker)
  - Holds LLM API keys, sessions, stats, and relay logs (`HARNESS_DATA_DIR`), never mounts user workspaces directly
  - Serves the gzip-compressed, code-split Web UI + WebSocket event stream (`/ws`) with live visual state hydration on refresh + interactive PTY terminal proxy (`/ws/terminal`)
- **`pod-agent/`** (Isolated User Workspace Daemon, internal port `4101`)
  - Runs as non-root `workspace` inside gVisor (`runsc`) with `cap_drop: ALL` and `no-new-privileges:true` — `sudo` and host escape are blocked at the sandbox level
  - Confines all file, archive, and shell operations strictly inside `/workspace` and strips `POD_TOKEN` from child environments
  - Lazy directory tree (`/fs/tree?depth=2&path=...`) with `mtimeMs`, dedicated `/fs/reports` index, full raw file reads for the viewer, and interactive Linux PTY WebSocket endpoint (`/ws/terminal`)
- **`web/`** (Copland OS / NAVI Console)
  - Full-screen BIOS startup diagnostics & live frontend preloader (pod, workspace, skills, auth, Claude pool, MCP, files, reports, plugins, sessions)
  - Draggable, persisted `<SplitPane>` section sliders across File Viewer, Reports, Skills/MCP, and Protocols
  - Collapsible & lazy-loaded folder tree with expand/collapse-all and sorting (name, modified date, size) for both Workspace Files and RCA Reports
  - Interactive `xterm.js` Linux terminal contained inside the user pod (`no-sudo · pod-contained`)
  - Session switching & deletion (`DELETE /api/sessions?id=...`) with active-turn guard

## Local Development (No Docker Required)

```powershell
npm.cmd run setup
copy .env.example .env
# Add your API key (ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY) to .env
npm.cmd run dev
```

Open http://127.0.0.1:4100

## Verification

```powershell
npm.cmd run check
npm.cmd test
```

## Deploy on Oracle Cloud (OCI Ubuntu 24.04 + gVisor)

1. Clone this repo onto your OCI VM.
2. Run `bash deploy/oci-setup.sh` (installs Docker + gVisor `runsc` for both `arm64` Ampere A1 and `amd64`).
3. Create `.env` from `.env.example` with a strong `POD_TOKEN` and your LLM API keys. Optionally tune `POD_MEM_LIMIT` (default `6g`).
4. Start with gVisor isolation:
   ```bash
   docker compose -f docker-compose.yml -f docker-compose.gvisor.yml up -d --build
   ```
5. To update an existing deployment after pushing to GitHub:
   ```bash
   git pull && docker compose -f docker-compose.yml -f docker-compose.gvisor.yml up -d --build
   ```
