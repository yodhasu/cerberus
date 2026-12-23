# Cerberus RAG + Ontology History & Memory Architecture

## Overview

Cerberus heads (`CERBERUS-1`, `CERBERUS-2`, `CERBERUS-3`) are stateless by design so routine turns never drag bloated chat transcripts across hops. Today, `read_relay_log` only returns the last `N` raw entries (`default 25`, `max 100`) of the current session.

This document specifies the two-tool history rework that replaces flat tail dumps with:

1. **Paginated History & Trace Retrieval (`read_relay_log` v2)** — deterministic cursor/window traversal across turns or raw tool entries, in the current session or any past session.
2. **Hybrid RAG + Ontology Chat Graph (`history_graph_search` / `history_graph_traverse`)** — connects every session and turn into a temporal + entity ontology graph backed by **`gemini-embedding-2`** + BM25 lexical search, returning not just an isolated hit (`user said A at time B`) but its `±10` temporal neighborhood and a local ontology map so the model can traverse accurately without dumping full histories.

---

## 1. Tool 1: Paginated `read_relay_log` (v2)

Replaces the fixed `tail` slice with cursor- and window-based pagination:

- **Parameters**:
  - `sessionId?: string` — defaults to active session; accepts any historical session ID.
  - `level?: 'turns' | 'entries'` — defaults to `'turns'`.
    - Why: a single `tier2` turn averages ~63 tool calls (~126 raw entries). Paginating at `'turns'` gives real conversational range; models drill into `'entries'` with `turnId` only when inspecting raw tool stdout/stderr.
  - `beforeSeq?: number` / `afterSeq?: number` / `aroundSeq?: number`
  - `windowBefore?: number` (default `10`), `windowAfter?: number` (default `10`) — used with `aroundSeq`.
  - `limit?: number` (default `25`, max `100`)
  - Filters: `turnId?`, `kind?`, `tier?`
- **Response envelope**:
  - `sessionId`, `level`, `total`, `returnedRange: [firstSeq, lastSeq]`
  - `hasPrev`, `hasNext`, `prevCursor`, `nextCursor`
  - `items`: compact turn summaries (`turnId`, `seq`, `ts`, `userTask`, `chain`, `outcome`, `reportPath`, `entities`) or raw entries when `level='entries'`.

---

## 2. Tool 2: Hybrid RAG + Ontology Graph

### Graph Schema (Local Index under `/data/harness/history-graph/`)

Stored in a single local SQLite database (`history-graph.db` with `FTS5` + float32 embedding blobs) — zero external graph DB containers, sub-10ms queries.

#### Node Types
- **`Session`**: `id`, `title`, `createdAt`, `updatedAt`, `workspaceRoot`
- **`Turn`**: `id` (`turnId`), `sessionId`, `seq`, `ts`, `userText`, `outcomeSummary`, `chain` (e.g. `tier1 -> tier2`), `reportPath`, `costUsd`, `embedding` (`float32[1536]`), `embeddingModel`, `embeddingDims`
- **`Entity` (Typed Ontology)**:
  - `client` (e.g. `smmotorsport`)
  - `ticket` (e.g. `FDAE-4104`)
  - `repo` / `branch` / `pr` (e.g. `Covena-AI/eden-flow-tools#1982`)
  - `file` (e.g. `src/tools/smmotorsport-*.ts`)
  - `tool` / `skill` / `mcp_server`
  - `decision` / `topic` (semantic tags extracted post-turn)

#### Edge Types
- **Temporal spine**: `PREV_TURN`, `NEXT_TURN` (within a session), `FOLLOWS_SESSION` (cross-session continuity)
- **Relay causality**: `HANDED_OVER_TO`, `WROTE_REPORT`
- **Ontology links**: `MENTIONS`, `MODIFIED_FILE`, `OPENED_PR`, `DECIDED`, `SUPERSEDES`

### Indexing Pipeline (Async Post-Turn, Off the Hot Path)

Triggered asynchronously after `finish` / `output` completes so live turn latency is unaffected:

1. **Stage 1 — Deterministic Extraction (0ms LLM cost, <5ms CPU)**
   - Parses `user_task`, `handover`, `finish`, `tool_call`, `tool_result` for:
     - File paths from `Read`/`Edit`/`Write`
     - Git branches, commit SHAs, and GitHub PR URLs
     - Ticket IDs (regex `[A-Z]{2,10}-\d+`)
     - Skills (`load_skill`) and MCP servers (`mcp_run`)
     - Report paths (`.cerberus/reports/*.md`)
   - Upserts `Turn` + `Entity` nodes and temporal + ontology edges immediately.
2. **Stage 2 — Semantic Embedding (`gemini-embedding-2`)**
   - Uses [`harness/src/embeddings.ts`](../harness/src/embeddings.ts) (`embedDocument`):
     - Model: `gemini-embedding-2` (configurable via Settings -> Memory & RAG Embedding)
     - MRL Dimensions: `1536` (configurable `768 | 1536 | 3072`; API-requested `gemini-embedding-2` vectors are unit-normalized)
     - Document format: `title: <session_or_topic> | text: <user_task + outcome_summary + key_entities>`
     - **Important**: Each turn is embedded individually (never batched into one `contents` list, since `gemini-embedding-2` aggregates multi-part inputs into a single vector).
     - Raw `Bash` stdout blobs are intentionally excluded from embeddings to avoid RAG pollution.
3. **Stage 3 — Optional Decision / Ontology Enrichment Hook (Future)**
   - Reserved async hook for a lightweight decision/classifier model (e.g., deciding whether a turn introduces a durable `DECIDED` / `SUPERSEDES` edge, clustering recurring topics, or routing retrieval depth dynamically).

### Query & Traversal Flow (`history_graph_search` + `history_graph_traverse`)

When a head calls `history_graph_search({ query, sessionId?, before = 10, after = 10, hops = 1, topK = 5 })`:

1. **Hybrid Candidate Retrieval**:
   - **Vector leg**: embeds query via `embedQuery(cfg, query, 'search result')` (`task: search result | query: <query>`) and scores cosine similarity against stored `Turn` vectors (filtering by matching `embeddingModel` + `embeddingDims` to never mix embedding spaces).
   - **Lexical leg**: SQLite `FTS5` BM25 search over `Turn` text + `Entity` names (also catches exact identifiers like `FDAE-4104` or file paths where pure semantic search is weaker).
   - **Graph boost**: Reciprocal Rank Fusion (RRF) + recency decay + entity overlap boost.
   - **Graceful fallback**: if the embedding API key is unset or temporarily unavailable, falls back seamlessly to BM25 + Ontology Graph.
2. **Temporal Neighborhood (`±10` turns)**:
   - For the top hit (or caller-selected `turnId`), fetches `before` (default `10`) and `after` (default `10`) turns along `PREV_TURN` / `NEXT_TURN` edges in compact form.
3. **Local Ontology Map**:
   - Expands `hops` (`1` or `2`) out from the matched turn's connected `Entity` nodes and returns a compact adjacency map of related turns across all sessions, e.g.:
     ```text
     [Hit] sess=85ded939 turn=#4 (2026-12-19 03:22) score=0.91
       User: "Fix FDAE-4104 smmotorsport visit DP..."
       Outcome: Opened PR #1982, edited src/tools/smmotorsport-00cd7dddefca6a95c78d4595.ts

     [Window: -10 .. +10 turns around #4]
       #1 ... #3 ... [#4 HIT] ... #5 ... #14

     [Ontology Map (1-hop)]
       ticket:FDAE-4104 -> turns [85ded939#4, 4ab7f817#19]
       file:src/tools/smmotorsport-00cd7dddefca6a95c78d4595.ts -> turns [85ded939#4, 85ded939#6]
       pr:Covena-AI/eden-flow-tools#1982 -> turns [85ded939#6]
     ```
4. **Follow-up Traversal (`history_graph_traverse`)**:
   - The model can jump to any `entityId` or `turnId` from the map, or drill into raw tool logs via `read_relay_log({ sessionId, turnId, level: 'entries' })`.

---

## 3. Implemented Code & Endpoints

- **Config persistence**: `embedding` section in [`harness/src/relay-config.ts`](../harness/src/relay-config.ts) (`enabled`, `provider`, `model`, `dimensions`, `baseUrl`, `apiKey` with `GEMINI_API_KEY` env fallback).
- **Rate-limited embedding wrapper**: [`harness/src/embeddings.ts`](../harness/src/embeddings.ts) (`embedText`, `embedQuery`, `embedDocument`, `cosineSimilarity`, `l2Normalize`, `testEmbeddingConnection`) with concurrency limit (`MAX_CONCURRENT_EMBEDS=2`), backfill interval gating, and 429/5xx exponential backoff.
- **Paginated trace reader (v2)**: [`harness/src/relay-log.ts`](../harness/src/relay-log.ts) (`queryPaginated`, `listSessions`).
- **Hybrid RAG + Ontology Graph**: [`harness/src/history-graph.ts`](../harness/src/history-graph.ts) (`HistoryGraphStore` using `node:sqlite` + `FTS5` + float32 `gemini-embedding-2` vectors).
- **Trajectory Scorer & Bounded A\***: [`harness/src/trajectory-scorer.ts`](../harness/src/trajectory-scorer.ts) (`scoreCerberusTurn`, `buildWorkspaceGraph`, `analyzeOptimalPath`, `TrajectoryScorerStore`).
- **API endpoints** in [`harness/src/server.ts`](../harness/src/server.ts):
  - `POST /api/models/detect` & `POST /api/embedding/test`
  - `GET /api/history-graph/stats`, `POST /api/history-graph/search`, `POST /api/history-graph/traverse`, `POST /api/history-graph/backfill`
  - `POST /api/score-action`, `GET /api/score-reports`, `GET /api/skill-candidates`, `POST /api/skill-candidates/validate|promote|deprecate`
- **Settings UI**: [`web/src/components/SettingsView.tsx`](../web/src/components/SettingsView.tsx) — auto-detecting model pickers across all 4 heads + Embedding card with live **Test Connection**.

---

## 4. Rate Limits & Operational Notes

- **Trajectory Scorer (`/score-action`)**: runs 100% deterministically in Node with **0 LLM calls** (`0 RPM / 0 TPM / \$0`).
- **`gemini-embedding-2`**: priced at `\$0.20 / 1M` input tokens (`\$0` output), 8,192-token window. With 1 `embedDocument` per completed turn + 1–2 `embedQuery` calls per search, typical volume is `~40–60 RPD` (`<6%` of even a 1,000 RPD free cap). Backfills throttle at `minIntervalMs=120` + concurrency `2`, and retrieval falls back seamlessly to `FTS5 + Ontology Graph` if the key is missing or rate-limited.
