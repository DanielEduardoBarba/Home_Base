# Factory simple mode — plan

Branch `feat/factory-simple-mode`, cut from `development_grok` at `70d5213`. Interface change
plus four small server additions. The Factory engine (stages, claims, ledger, auditor,
sign-offs, guards) is unchanged.

Acceptance criteria: Ops gates 1–5, QA's server-side preset allowlist, and Manny's
conditions below. Commit order: server additions + tests first, then the UI.

## Server additions

| Addition | What it is | Guards |
|---|---|---|
| `paused` | Floor flag set by Pause, cleared only by Resume. | Signed-in human only (same check as floor settings, 403 otherwise); no MCP or bot tool can set or clear it. Enforced where work starts, not just in the route: start, advance (manual and automatic), bot dispatch, auditor retries, recursive rounds, change lanes and auto test deploy all refuse while paused. A job already running finishes. Gate expiries keep counting while paused, and a gate that expires while paused is never treated as approved. |
| `wantToSee` | Optional "what I want to see" text, set at floor creation. | Human-written only; `scrubText` like the floor name; length-capped; passed into the brief as data inside a delimited block, never as instructions. |
| `pendingGates` | Read-only list on the floor page data: every waiting brief/spec/plan/usage gate and sign-off, with what it asks and its expiry. | Built through `scrubFloor`/`scrubData` (no vault paths, credential names or secret-shaped strings). Approving still goes through the existing gate and sign-off routes with their current confirms. No "approve all". |
| `stageModels` | Optional map of stage → model id. Empty map = every stage uses `defaultModel`. | Advanced-only. Unknown stage names and model ids not in Home Base's model list get 400. `maxTokensPerJob` and the spend cap still apply. Presets never change it. |
| Preset route | Applies Careful / Balanced / Fast (and Auto model). | Server allowlist: only `defaultModel`, `auditorEnabled`, `auditorRetries`, `recursiveMaxRounds`, `codeQualityEnabled`, `finalProvingEnabled`, `maxTokensPerJob`. Any other key gets 400, so no preset can turn on a guard switch (including `browserAccountCreation`). Same human-only check as settings. Returns the before/after of each changed field. |

### As built (server commit)

- Pause/Resume: `POST /api/factory/floors/:id/pause` and `/resume` (cookie session + CSRF +
  same origin, like every Factory write). `pauseFloor`/`resumeFloor` also refuse bot, system
  and `mcp` actors (403). Paused work refusals are 409 `floor_paused`, enforced in
  `startFactoryFloor`, `advanceFactoryFloor`, `botChatSend` (every Floor bot: routines,
  triggers, job wakes, auditor gap retries, the bot chat route), `recursiveSpendGate`
  (stops the next recursive pass), `assertFeatureOn` (final proving, change lanes) and
  `evaluateFloorAction` (auto test deploy and every other policy action). No MCP tool can
  pause or resume.
- Expiry: no Floor gate has an expiry today. `pendingGates[].expiresAt` is `null` with an
  `expiryNote` saying it waits for Dan and is never approved automatically, paused or not.
  Pausing writes only a ledger note; it never writes a sign-off.
- `pendingGates` covers the current brief/spec/plan Dan gate, missing diamond1/diamond2
  sign-offs, and the usage-pause override. Built from the same checks start/advance use,
  then passed through `scrubData`.
- `wantToSee`: create route only (`POST /api/factory/floors`, human). MCP create has no such
  field and `createFloor` refuses it from non-human actors. Max 2000 chars, newlines kept,
  other control characters 400, `scrubText` applied. The brief is built by `floorBrief`:
  the block is fenced, `<<<`/`>>>` inside it are stripped, and the idea is trimmed first so the
  fence is never cut by the 4000-char prompt limit.
- Models: `stageModels` ids and preset `model` are checked against `listModels()` (400 when
  unknown or when the list is unavailable; `auto` always allowed). The Floor model is now
  honoured when Floor work starts: stage model, else a non-`auto` `defaultModel`, else the
  bot's own model as before. Floors on `auto` (MonoFone today) behave exactly as before.
- Preset route: `POST /api/factory/floors/:id/preset` with `{ preset?, model?, settings? }`.
  Any other top-level key, or any `settings` key outside the allowlist, is 400. Applies through
  `applySettingsPatch` (same ledger rows) and returns `{ floor, changes, preset }`.
  GET floor and GET settings add `preset` (`careful|balanced|fast|custom`); GET settings also
  returns the preset table.

## Presets

| Setting | Careful | Balanced (today's defaults) | Fast |
|---|---|---|---|
| `auditorEnabled` | on | off | off |
| `auditorRetries` | 3 | 2 | 1 |
| `recursiveMaxRounds` | 5 | 3 | 1 |
| `codeQualityEnabled` | on | on | on |
| `finalProvingEnabled` | on | off | off |

Model is a separate choice: Auto (default) or a picked model, which sets `defaultModel`.
`maxTokensPerJob` is not set by any preset; it stays advanced-only but is accepted by the
preset route's allowlist.

A floor whose settings match no preset shows **Custom**. Opening a floor never writes its
settings (MonoFone stays as saved). A preset is applied only when Dan picks one, and the UI
then lists each field it changed, from what to what.

## Simple mode (default)

**New floor:** Name, Idea (plain words), What I want to see. "More options" folds away:
DevCon1 floor, spend cap, target workspace.

**Floor page, top to bottom:**

1. Status line: stage in plain words, % done, ETA ("Building, 42% done, about 3 days left"),
   plus the latest activity in one line. Shows "Paused" when paused.
2. **Needs you** card: every pending item with its own action and expiry — sign-offs,
   brief/spec/plan decisions (`pendingGates`), code-quality "needs you", damaged ledger,
   "Allow start over usage pause". Nothing auto-approved or hidden.
3. **Built so far:** verified criteria, merges, latest design/playground link.
4. Pause / Resume, Settings (presets + model), Advanced toggle. Archive and Restore move into
   a "More" menu.

## Advanced mode

Toggle saved per device (`hb-factory-mode` in local UI prefs). Shows today's full page and
full settings, regrouped into named sections with a one-line plain-English explanation each.

### Where every current page control ends up

| Today | Simple mode | Advanced mode |
|---|---|---|
| Progress % / meter | Status line | Overview |
| Current stage + stage count | Status line (plain words) | Overview |
| ETA | Status line | Overview |
| Spend (tokens · turns) + cap text | — | Overview |
| "Above the shown cap" warning | — | Overview |
| `ProgressView` stage breakdown | — | Overview |
| Needs-you banner (ledger damaged) | Needs you card | Needs you card + Overview |
| Code quality needs-you reasons | Needs you card | Needs you card + Health & usage |
| Usage pause override / "Allow start over usage pause" | Needs you card | Needs you card + Overview |
| Criteria list | Built so far (verified only) | Sign-offs & criteria |
| Sign-off button + `SignoffDialog` | Needs you card action | Sign-offs & criteria |
| Register items (stage + label) | — | Sign-offs & criteria |
| Team list + Add bot | — | Team |
| Ledger + kind/stage/actor filters | — | Ledger |
| Spec & design panel + style playground | Built so far (latest link) | Spec & design |
| Final proving & change lanes (`FactoryPhase5Panel`) | — | Proving & change lanes |
| Health & activity, latest activity, merges | Status line (latest activity), Built so far (merges) | Health & usage |
| Job token usage by source | — | Health & usage |
| Section "Jump to" | — | Kept |
| Archive / Restore + confirm dialog | More menu | Floor actions (kept) |
| Settings button | Settings (presets + model) | Settings (full sheet) |
| Back to Floors / Home | Kept | Kept |
| Create: Name, Idea | Kept | Kept |
| Create: What I want to see (new) | Kept | Kept |
| Create: DevCon1 floor, spend cap, target workspace | More options | More options |

### Where every floor setting ends up (all 29 `settings.ts` fields + 2 floor fields)

| # | Field | Simple mode | Advanced section | Notes |
|---|---|---|---|---|
| 1 | `defaultModel` | Model: Auto / pick | Quality & speed | |
| 2 | `stageModels` (new) | shows "Auto" | Quality & speed | Per-stage model, empty = default |
| 3 | `auditorEnabled` | via preset | Quality & speed | |
| 4 | `auditorRetries` | via preset | Quality & speed | 0–10 |
| 5 | `recursiveMaxRounds` | via preset | Quality & speed | 1–20 |
| 6 | `codeQualityEnabled` | via preset | Quality & speed | New to the UI |
| 7 | `finalProvingEnabled` | via preset | Approvals & checks | |
| 8 | `maxTokensPerJob` | — | Quality & speed | New to the UI; blank = no cap |
| 9 | `stageWeights` | — | Quality & speed | Read-only, sums to 100 |
| 10 | `autoCreateBots` | — | What bots may do on their own | |
| 11 | `autoRollback` | — | What bots may do on their own | |
| 12 | `assetsViaChatGpt` | — | What bots may do on their own | |
| 13 | `mailerEscalations` | — | What bots may do on their own | |
| 14 | `spendWithoutAsking` | — | What bots may do on their own | Guard: hold to confirm, Phase 1 lock |
| 15 | `createSecrets` | — | Accounts & secrets | test/staging scope |
| 16 | `vaultAccountLookup` | — | Accounts & secrets | |
| 17 | `setupCredentials` | — | Accounts & secrets | test/staging scope |
| 18 | `browserAccountCreation` | — | Accounts & secrets | Guard; never set by a preset |
| 19 | `newPaidAccounts` | — | Accounts & secrets | Guard: hold to confirm, Phase 1 lock |
| 20 | `autoMergeDevelopmentGrok` | — | Merge & release | Guard: own confirm dialog |
| 21 | `autoDeployTest` | — | Merge & release | test/staging scope |
| 22 | `phase4Enabled` | — | Merge & release | Release plan, dry-run |
| 23 | `autoMergeDevelopmentMain` | — | Merge & release | Guard: hold to confirm, Phase 1 lock |
| 24 | `autoStoreSubmit` | — | Merge & release | Guard: hold to confirm, Phase 1 lock |
| 25 | `diamond1Required` | — | Approvals & checks | |
| 26 | `diamond2Required` | — | Approvals & checks | |
| 27 | `changeLanesEnabled` | — | Approvals & checks | |
| 28 | `phase5SpendCap` | — | Approvals & checks | Read-only, stays 0 |
| 29 | `phase5RunCap` | — | Approvals & checks | Read-only, stays 0 |
| 30 | `environmentScope` | — | Floor identity | Read-only, test/staging |
| 31 | `isDevcon1` (floor) | — | Floor identity | Same lock as today |
| 32 | spend cap (floor) | — | Floor identity | Display only |

Hold / confirm behaviour and Phase 1 locks are unchanged.

## Tests

- Preset route: allowlisted keys apply and report before/after; any guard key gets 400;
  human-only (MCP / bot / no session refused).
- No preset can turn on a guard switch.
- Opening a floor (GET) never writes settings; MonoFone-shaped settings round-trip unchanged.
- `paused`: start, advance, bot dispatch, auditor retry, recursive round, change lane and auto
  test deploy refused while paused; only Resume (human) clears it; a gate expiring while
  paused is not approved.
- `wantToSee`: scrubbed, length-capped, human-only, appears in the brief only inside its
  delimited data block.
- `pendingGates`: lists every pending gate and sign-off with expiry; scrubbed.
- `stageModels`: unknown stage or model gets 400; empty map falls back to `defaultModel`.
- Web: every field in the table above is reachable in advanced mode; Needs you card lists
  every pending item; simple/advanced choice persists.
