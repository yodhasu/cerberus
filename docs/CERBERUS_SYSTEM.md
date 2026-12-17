# Cerberus System

**Cerberus System** is an isolated AI workstation and **3-head stateless tiered-relay harness** built to handle everyday engineering, diagnostics, and deep analysis without burning flagship SOTA quota on routine work or dragging stale chat history across turns.

The name comes from its **three thinking heads** — each a distinct model tier with clear workflow boundaries — backed by a dedicated **Output Unit** voice and an **isolated Workspace Pod**.

---

## Core Idea

Instead of keeping one persistent, expensive agent loop running over a growing chat transcript (or paying 3x–10x tokens for an "agent council" debating itself), Cerberus separates:

1. **Thinking from Presentation**: Thinking units never talk directly to the user. They execute tools and hand a compact payload (`what_to_say`, `bubble_count`, optional `report_path`) to a dedicated **Output Unit** that renders short, readable chat bubbles and links to full reports on disk.
2. **State from Context**: Thinking units are **stateless and ephemeral**. They do not receive raw multi-turn chat history; they receive only the current task, a compact brief, and a pointer to an external append-only JSONL trace log (`read_relay_log`) if they ever need raw earlier tool output.
3. **Harness from Workspace**: The AI harness (API keys, Claude subscription, relay state, session logs) is strictly separated from the user's filesystem/shell daemon (`pod-agent`), communicating only over an authenticated HTTP boundary (`X-Pod-Token`) with zero secret leakage into shell or script executions.

---

## Architecture

```mermaid
flowchart TD
    User["User Input"] --> T1

    subgraph Relay["Cerberus System (3-Head Stateless Relay)"]
        T1["Head 1 · Tier 1<br/>Haiku 5.5 (Claude SDK, medium)<br/>Frontline, git/bash, quick triage"]
        T2["Head 2 · Tier 2<br/>DeepSeek Flash (API, medium)<br/>Engineering workhorse: diagnostics, prompt & tool edits"]
        T3["Head 3 · Tier 3<br/>Opus 5.5 (Claude SDK, high)<br/>Deep analytics, RCA, heavy reports"]

        T1 <-->|"handoverTask()"| T2
        T2 <-->|"handoverTask()"| T3
        T1 <-->|"handoverTask()"| T3
    end

    T1 & T2 & T3 -->|"finishTask(what_to_say, bubble_count, report_path?)"| Out["Output Unit<br/>GPT-6 Luna (API, low)<br/>Persona renderer (output-persona.md)"]
    Out --> Reply["Short Chat Bubbles + Report Pointer"]

    Relay <-->|"Authenticated HTTP (X-Pod-Token)"| Pod["pod-agent (Isolated Workspace)<br/>Read / Write / Edit / Glob / Grep / Bash / sandbox_run"]
    Relay -.->|"append / on-demand read_relay_log()"| Log["External Trace Log<br/>data/harness/relay-logs/<sessionId>.jsonl"]
```

---

## The Three Heads + Output Unit

- **Head 1 — Tier 1 (`tier1`, default: `haiku` / Haiku 5.5 via Claude SDK, `medium` effort)**
  - **Role**: Frontline filter and simple ops.
  - **Handles directly**: Quick answers, workspace inspection (`Read`/`Glob`/`Grep`), git status/diff/commit, basic bash checks, and tiny single-spot edits.
  - **Policy**: Hands off immediately to `tier2` for real coding/tool/prompt work, or directly to `tier3` for deep analytics/RCA.

- **Head 2 — Tier 2 (`tier2`, default: `deepseek-flash` via `api.deepseek.com`, `medium` effort)**
  - **Role**: Default engineering workhorse.
  - **Handles directly**: AI agent diagnostics, prompt engineering changes, tool code/schema edits, multi-file debugging, triage fixes, test runs, and scripts via `sandbox_run`.
  - **Policy**: Hands off to `tier3` for deep analytics, full RCA, or heavy analytical synthesis. Pure HTTP streaming (0ms subprocess boot).

- **Head 3 — Tier 3 (`tier3`, default: `opus` / Opus 5.5 via Claude SDK, `high` effort)**
  - **Role**: Heavy analytical reasoning and root-cause analysis.
  - **Handles directly**: Deep analytics, complex multi-system RCA, architectural diagnosis, and compiling full markdown reports to `/workspace/.cerberus/reports/<slug>.md`.
  - **Policy**: Writes long reports to disk and passes `report_path` to `finishTask` (or hands a concrete fix plan back to `tier2`).

- **Output Unit (`output`, default: `gpt-6-luna` via OpenAI Responses API, `low` effort, no tools)**
  - **Role**: Dedicated stylistic/persona renderer.
  - **Behavior**: Reads `data/harness/output-persona.md` live on every turn and renders `finishTask`'s payload into `1–4` short, casual bubbles (`---BUBBLE---`) pointing to any full report written on disk.

---

## Key Mechanisms

### 1. Ephemeral Units + Pre-Warmed Standby Pool
- Claude SDK tiers (`tier1`, `tier3`) run with `persistSession: false` so no Claude session `.jsonl` files are written to disk.
- To eliminate CLI subprocess cold-start latency (~1.5–2.5s), `ClaudeStandbyPool` keeps **1 pre-warmed standby process** parked per Claude tier on startup (~200–300MB RAM total, 0 idle tokens).
- When a tier is invoked, the harness pops its ready standby (~0ms wait), immediately spawns a fresh replacement in the background, and kills the used process the moment `handoverTask()` or `finishTask()` captures its payload (zero wasted post-tool LLM turns).
- Because Anthropic's prompt cache is keyed server-side by `(model, systemPrompt, tool schemas)` rather than local process ID, static tier prefixes still hit the 5-minute prompt cache across ephemeral spawns.

### 2. Progress-Gated Bounce Guard
Bidirectional handovers (`1 ↔ 2 ↔ 3`) are enabled by default, guarded deterministically in code (`RelayProgressGuard`):
- **Self-handover blocked**: A tier cannot hand over to itself.
- **Blind ping-pong blocked**: `A -> B -> A` is rejected unless `B` executed concrete workspace/tool work in between (`A -> B [Edit/Bash/etc.] -> A` is allowed).
- **Hard hop cap**: Configurable `maxHandoversPerTurn` (default `5`) forces wrap-up via `finishTask()`.
- **Verified brief delta**: On every accepted handover, the harness deterministically appends actual tool activity and touched file paths alongside the unit's brief so the next head never relies solely on lossy prose.

### 3. External Append-Only Trace Log
- Every user task, unit start (`spawnMs`, model, effort), tool call, tool result, handover brief, `finishTask` payload, and Output Unit response is appended to `data/harness/relay-logs/<sessionId>.jsonl`.
- Thinking units start clean and only pull raw trace entries via `read_relay_log()` if the brief isn't enough.
- Tier 1 receives a compact 1-line-per-turn digest of recent session turns for lightweight continuity.

### 4. Workspace Isolation & Local Folder Mode
- `harness/` (port `4100`) never accesses `/workspace` directly; all file, shell, archive, and `sandbox_run` operations go through `pod-agent/` (port `4101`) with `X-Pod-Token` authentication.
- `pod-agent/` strips `POD_TOKEN` and all LLM API keys from child shell and script environments and confines every path strictly inside the active workspace root.
- **Cloud / Container Mode**: Mounted `/workspace` inside Docker + gVisor (`runsc`), with dynamic folder switching locked (`403`).
- **Local Mode**: In `local-process` mode, you can pick any existing local repository/folder directly from the **⚙ Settings** tab (with an inline directory browser and recent-folder pills) to test Cerberus on real local work.

---

## Engine Modes & Configuration

Cerberus supports three switchable engines from the Web UI (all persisted to `data/harness/relay-settings.json`, no `.env` edits required):

- **`relay` (Cerberus System)**: The 3-head stateless relay + Output Unit.
- **`claude-code`**: Single persistent Claude Agent SDK session (for baseline comparison).
- **`custom`**: Single-agent multi-provider API loop (`anthropic`, `openai-responses`, `openai-chat`, `gemini`).

### Running Locally

```powershell
npm.cmd run setup
npm.cmd run dev
```

Open `http://127.0.0.1:4100` -> **⚙ Settings** to select a local workspace folder, enter your DeepSeek/OpenAI API keys, customize tier models/efforts/policies, and edit `output-persona.md`.
