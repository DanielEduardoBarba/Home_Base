# Bots assistant parity check (1.29.24)

Live runs against a throwaway Home Base server from this working tree (`Bun.serve` on an ephemeral `127.0.0.1` port — not production `:8080`). Model resolution: **auto**. Suite: `server/test/unit/bots_parity_local.test.ts` (+ `bot_fresh_session_history.test.ts`). Marker from the recorded run: `parity-mxl6iojh`. Test server base: `http://127.0.0.1:42863`.

| Capability | Code | Test | Result | Evidence |
| --- | --- | --- | --- | --- |
| Persistent memory across sessions | `server/src/bots.ts:1195` `addBotMemory`, `:1277` `rememberForBot`, `:1500` `buildBotPromptContext`; inject via `wrapPrompt` `server/src/homebase_tools.ts:484`; new session via `clearChatHistory` `server/src/cursor.ts:1245` | `bots parity live > memory saved then recalled in a NEW session (auto)` | **PASS** | runId `3b13333c78e683e7:68a8c99f41a5`; input remember `Codename parity-mxl6iojh` then clear chat; output `memoryId=68a8c99f41a5; model=auto; prompt hit=true` — wrapPrompt after clear still contains marker |
| Tool / MCP use | `server/src/bot_connectors.ts:353` `resolveBotMcpServers`; `server/src/bot_mcp_wiring.ts`; `server/src/connector_gate.ts` | `bots parity live > tool/MCP call that really executes (auto path)` | **PASS** | runId `gate:738e18b9f1c93030:mail:parity-mxl6iojh`; MCP `read_item` via connector-gate on port `40901`; output `read_item ok {"id":"parity-mxl6iojh"}` |
| Multi-step tasks | `server/src/bot_tasks.ts` (`addBotTask` / `botTasksPromptBlock`); seat tools `homebase_tools.ts:4320`; context `bots.ts:1601` | `bots parity live > multi-step task list survives across sessions` | **PASS** | runId `1406477141`; input `Ship parity-mxl6iojh` → `in_progress` → `done`; output `result=shipped parity-mxl6iojh`; open tasks still in prompt after `clearChatHistory` |
| File read/write in workspace | Workspace note `bots.ts:1517`; share `server/src/bot_share.ts:185` `stageShareFile` | `bots parity live > file created in workspace and read back` | **PASS** | runId `38867be7`; wrote `parity-parity-mxl6iojh.txt`; share `shares/2026-12-13/…`; output `hello parity-mxl6iojh` |
| Follow-ups keep context | Appendix `server/src/bot_chat_wire.ts:100` `botFreshSessionHistoryAppendix`; wired in `cursor.ts:4409` `buildWrapped` / `:4485` fresh-session detect; schedule `bot_team.ts:2142` `scheduleFollowUp`, `:2194` `tickFollowUps` | `bots parity live > follow-up keeps context across a fresh agent session (auto)` | **PASS** | runId `run-parity-follow-1:cc1aebb8996b`; fresh session prompt included `Earlier in this chat` + marker; follow-up fired once (`captures=2`); second tick = 0 |
| Routines / webhook triggers | Webhook `bot_triggers.ts:410` + route `app.ts:3936`; routines `bot_routines.ts:769` `runBotRoutineNow` | `bots parity live > webhook fires exactly once over live HTTP` | **PASS** | runId `9b95a4e269eef29d70917995`; `POST …/hooks/bots/…` woke once; replay `reason=duplicate`; wakes=1; routine also woke (`routineWoke=true`); log `bot trigger … (webhook) woke` |
| Blocked action refused | Secret gate `bots.ts:1257` `looksLikeSecret` / `:1277` `rememberForBot`; unsigned webhook 401 | `bots parity live > blocked action is refused` | **PASS** | runId `block:5f5bee4cb77dc9be2690cf5b`; remember returned secret refusal; unsigned webhook HTTP `401`; log `bot webhook …: bad signature` |

## Gap fixed this pass

Fresh SDK sessions (restart, resume miss, stuck-agent drop) previously kept chat history only in the UI — the new agent did not see prior turns. `botFreshSessionHistoryAppendix` restores up to 12 conversational turns into the prompt when `buildWrapped(freshSession=true)`.

## How to re-run

```bash
cd server && bun test test/unit/bots_parity_local.test.ts test/unit/bot_fresh_session_history.test.ts
```
