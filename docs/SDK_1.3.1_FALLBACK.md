# Fallback note — do not apply unless SDK 1.4.2 still stalls live

Status: **prepared, not applied.** Home Base 1.27.2 pins `@cursor/sdk` to exactly **1.4.2**.
That pin is the fix for the 1.27.1 stall (`ipc bad size` after a caret range floated the runtime SDK to 1.5.5).

Apply the steps below only if a live bot chat on **1.4.2** still produces no tokens and the journal still shows `ipc bad size`. Do not apply them on a hunch, and do not combine them with the 1.4.2 pin.

## What is already in the tree (inert on 1.4.2)

`server/src/cursor_sdk_version.ts` reads the SDK version that is actually loaded.

- **MCP sign-in fails closed** when the loaded SDK is below 1.4.2 (no `onMcpAuthRequest`). Any inline MCP server with an `auth` block refuses the run and the chat shows a sign-in error. On 1.4.2 the callback exists, so this check does nothing.
- **Token spend is `unknown`**, never `0` and never `$0`, when the loaded SDK is below 1.4.0 (no `model-call-completed`). On 1.4.2 usage is reported as a number.

Tests in `server/test/unit/sdk_version_guard.test.ts` simulate the 1.3.x surface by passing `"1.3.1"` into those functions. They do not change the pin.

## If 1.4.2 still stalls — pin 1.3.1 (manual)

1. Set `server/package.json` `"@cursor/sdk"` to exactly `"1.3.1"` (no caret, no tilde).
2. From `server/`, regenerate `bun.lock` with Bun and commit it. Confirm the lock resolves `@cursor/sdk@1.3.1` and no `@cursor/sdk@1.4` or `@cursor/sdk@1.5` entry remains.
3. Leave `bun install --frozen-lockfile` as the only install path in `build.sh`.
4. Update `server/test/unit/sdk_pin.test.ts` so the expected pin and lock version are `1.3.1`.
5. Bump `VERSION`.
6. Do not delete the version guards. On 1.3.1 they become active:
   - connectors that need sign-in fail closed with the visible sign-in error
   - bot token spend displays as unknown, not $0
7. Re-check a live bot reply. 1.3.1 predates `model-call-completed` and `onMcpAuthRequest`, which is why the guards exist.

Do not add write serialization to `ipc_framing.ts` as part of this fallback. A 0/40 QA pass did not reproduce an IPC write race, and 1.26.6 used the same framing with SDK 1.3.1.
