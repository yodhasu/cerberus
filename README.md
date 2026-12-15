# Project Cerberus (v1 Prototype)

Persistent cloud workstation separating the **shared AI harness** (work-mode engine adapted from `waifufy-code`) from the **isolated user workspace pod**.

## Architecture

- `harness/` (Control Plane + AI Harness, port `4100`)
  - Multi-provider streaming engine (`anthropic`, `openai-responses`, `openai-chat`, `gemini`)
  - Minimal tool set: `Read`, `Write`, `Edit`, `Glob`, `Grep`, `Bash`
  - Holds LLM API keys and session state (`HARNESS_DATA_DIR`), never mounts user workspaces
  - Serves the Web UI (Chat, File Browser, Upload `.zip`/File, Export `.zip`, Direct Pod Shell)
- `pod-agent/` (Isolated User Workspace Daemon, internal port `4101`)
  - Runs inside the user's container/pod with only `/workspace` mounted
  - Confines all file & archive operations strictly inside `/workspace`
  - Strips `POD_TOKEN` and LLM keys from child shell environments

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

1. Copy this folder to your OCI VM.
2. Run `bash deploy/oci-setup.sh` (installs Docker + gVisor `runsc` for both `arm64` Ampere A1 and `amd64`).
3. Create `.env` from `.env.example` with a strong `POD_TOKEN` and your LLM API key.
4. Start with gVisor isolation:
   ```bash
   docker compose -f docker-compose.yml -f docker-compose.gvisor.yml up -d --build
   ```
