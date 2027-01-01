# Changelog

## 0.4.0 — dsh-go 适配版

- 新增 `dshGo` 原生清单与 `src/native.js`：输入框上方 Loomy 胶囊、积分状态条、「Loomy 积分」原生面板（session.tab + features）。
- 原生手机号 + 短信验证码登录（支持 NA v1.5 prompt 表单，旧版 App 退回 `/loomy login` 命令）。
- 修复 `/loomy login code` 与原生登录漏调 `upsertAccount` 导致账号未写入 `accounts.json`、路由挂成 `@loomy/dsh-loomy/undefined` 的问题。
- 声明 `engines.dsh`，补充 `dsh-go` / `dsh-go-plugin` 关键字，迁移仓库到 `bianminghang002-arch/dsh-go-loomy`。

## 0.3.9 — 2026-11-14

### Docs — screenshot refreshed

`docs/pill-composer.png` still showed the old bordered pill with the "· 今日已领" suffix. It now
shows the shipped version: flat chip on the composer baseline, "每日剩余 0 / 5,000 · 可用合计 8,733",
green dot because the permanent pool still has points.

## 0.3.8 — 2026-11-14

### Docs — README matches what the pill actually shows

The screenshot caption still promised the "· 今日已领" suffix and called the whole figure
"每日赠送积分", and the install section still claimed the first launch imports a desktop login
silently (0.2.0 made that opt-in). Both corrected, and the 5000-credit section now documents the
two local bookkeeping files: `daily-grant.json` (claim state plus both pools) and `usage.json`
(per-day spend recorded from each turn's usage frame).

## 0.3.7 — 2026-11-14

### Changed — the composer pill reads like the host's own chips

The pill sat beside "完全权限" but looked nothing like it: a bordered rounded badge with its own
background, a "· 今日已领" suffix that changed size every time the day rolled over, and a figure
labelled "每日赠送积分" that had quietly started to mean something else.

It now uses the host's composer chip metrics (28px tall, 13px/500, transparent fill, the same
`--dsw-radius-sm` hover treatment), so it sits on the row's baseline instead of floating above
it. The claim-state suffix is gone — the popover still says when the balance was read.

### Fixed — "可用合计" was under-counting by the permanent pool

The server keeps two separate pots: the daily 5,000 and a permanent balance that chat also
draws on. The pill only read the daily one, so an account with an exhausted daily pot and 8,733
permanent points displayed "可用合计 0" and a red dot while it could still chat.

The grant ledger now carries `permanentBalance` (written on both the claim and the manual
re-anchor paths), the panel's projection reports `availableBalance = daily left + permanent`,
and the pill sums the same two fields. The dot turns red only when the total is zero, because
that is the only state in which the account really cannot answer.

Ledgers written before this version have no `permanentBalance`; boot backfills each account
with one idempotent read, so the first launch after upgrading prints the right number without
waiting for the next claim.

## 0.3.6 — 2026-11-14

### Fixed — the pill no longer disappears after a restart

The composer pill vanished on every DSH restart, and 0.3.5's beacon proved why: no
`module-evaluated` line appeared at all, so the client half never loaded. The plugin is
installed as a `file:` dependency, and pnpm hardlinks the source tree into the profile's
`node_modules` — including `package.json`. Since 0.3.2 the source manifest had been renamed to
the registry name `@kukonce/dsh-loomy`, but the host's client module loader only claims a
package's client half when the manifest name matches the profile row's specifier
(`@loomy/dsh-loomy`). Every profile `pnpm install` copied the registry name into the installed
copy and the pill silently stopped existing.

The source manifest is now permanently the loader name `@loomy/dsh-loomy`; the registry name
lives only in the published tarball, rewritten by `scripts/publish-npm.mjs` in a scratch
directory before packing. `scripts/sync-installed.mjs` no longer pins anything after the fact —
it refuses to run when the source name is wrong, because pinning the installed copy could never
survive the next install.

Also: the profile lockfile is regenerated so it records `file:../../local-plugins/dsh-loomy`
instead of the stale renamed entry.

## 0.3.5 — 2026-11-14

### Added — a self-diagnosis beacon for the composer pill

The pill's client half loads through a host contract that silently drops the bundle when the
installed manifest's name doesn't match the profile's dependency row (that mismatch hid the pill
for a local install today, with zero errors anywhere). So the client now reports its load stages
to the panel, which appends them to \`client-log.txt\` in the plugin data directory: module
evaluation, apply success, and every gate decision change (mount/hide plus the provider it saw).
Three lines per boot in practice — quiet enough to keep forever, and when the pill ever vanishes
again the file says which side failed.

Also ships \`scripts/sync-installed.mjs\` (source installs: sync files into the profile copy and
pin its manifest name back — the mismatch above is documented in docs/PUBLISHING.md).

## 0.3.4 — 2026-11-14

### Fixed — the pill survives the default-model boot

A fresh conversation shows the session's default model without writing a selection: the host's
modelSelection projection carries `next: null` (the Agent's initial options supply the route)
and `lastUsed: null` (no request yet). A projection-only gate read that as "no provider" and hid
the pill although a Loomy model was on screen — Loomy's own catalog default (Spark-X2.6) made
this the common case.

The gate now also reads the composer's model trigger from the DOM (`span[data-provider-id]`,
rendered by the model-selection package): if the visible trigger is a Loomy route, the pill
mounts even with a null projection. A 2-second watcher notices trigger changes and wakes the
gate; the projection stays authoritative while it has data (an in-flight switch beats the DOM).

Code paths otherwise unchanged.

## 0.3.3 — 2026-11-14

README 的效果图改走 npm CDN（jsdelivr），不再依赖 GitHub 仓库可达——账号暂停期间 npm 网页上图片也能打开。代码与 0.3.2 一致。

## 0.3.2 — 2026-11-14

版本号发布：README 加了积分胶囊的效果图（docs/pill-composer.png），代码与 0.3.1 完全一致。

## 0.3.1 — 2026-11-13

> 发布：npm `@kukonce/dsh-loomy@0.3.1`（`dsh plugin add @kukonce/dsh-loomy`）。

### Fixed — the pill now tracks what chat actually spends

The pill read the grant ledger, which freezes the daily pot at claim time (5000 at
the 00:00-style boot claim) and never moves while the user chats — so after a
morning of conversations it still said 5000 when the real remaining was, say, 4521.
The settings card was never wrong because its 刷新积分 button reads the server live.

- The gateway's final accounting frame carries `points_consumed`; the adapter now
  books it into a per-day, per-account spend file (`usage.json`, 0600) the moment
  the frame arrives — including a mid-stream abort, since the gateway bills what
  it already sent. `/state` projects the claim's balance minus today's recorded
  spend, clamped so a stale spend file can never show a negative pot.
- Every live server read is now a sync point, not just a display: the panel's
  刷新积分 button, `/loomy status` and `/loomy credits` re-anchor the ledger to what
  the server answered and forget the recorded spend (which that answer already
  includes). Each claim — boot, midnight, manual — does the same, so any drift
  (points spent outside this process) self-corrects within a day.
- The anchor records the local day key, matching `grantedToday` and the projection's
  day match; the server's `dailyCycleDate` can roll minutes off local midnight.

### Changed — the pill now says 每日赠送积分

The pill's label (and the popover title) used the generic 「积分」; it now uses the
official client's copy, 「每日赠送积分」 ("Daily gift points" in English), which is
what the number actually is.

## 0.3.0 — 2026-11-13

### Added — a points pill beside the model picker

When the conversation is pointed at a Loomy model, a small pill now sits to the right
of the composer (the same spot `dsh-connect-modelscope-token-plan` uses): a traffic-light
dot, the daily balance left over all signed-in accounts, and whether today's 5000 has
been claimed. Clicking it opens a per-account breakdown — daily / quota and available
balance for each account — plus the read time.

- The pill mounts only while the selected model's provider is `@loomy/dsh-loomy/*`;
  switching to any other provider unmounts it, and an unmounted pill makes no requests.
- It polls the panel's `/state` every 30 seconds. That endpoint reads local ledgers only
  — no upstream call — so the pill is free; a live balance refresh still lives on the
  settings card's 刷新积分 button. After three silent cycles the pill marks its numbers
  stale instead of silently keeping them.
- Read failures keep the last reading on screen (marked stale) rather than blanking the
  pill; "—" means nothing has been read yet, which is a different fact from 0.
- The pill carries its own stylesheet and `--lo-*` custom properties: the settings card's
  `<style>` does not reach the conversation screen.

## 0.2.0 — 2026-11-13

### Fixed — the desktop import no longer reaches across local users

On Windows the Loomy desktop client keeps its session in
`C:\Users\Public\Loomy\<sha256(username)[:12]>\userData\auth-session.json`. That is
inside `C:\Users\Public`, a directory every local account shares, and 0.1.0 walked all
of `C:\Users\Public\Loomy\*` and adopted the most recently updated session. On a machine
with more than one user, that can be somebody else's account.

- Only this user's own directory is read: the hash derived from the current username, plus
  the per-user Electron default under `%APPDATA%`. Nothing enumerates the shared root.
- A directory may still be named explicitly (`/loomy import <directory>`); that is a
  decision the user makes, not a guess the plugin makes.
- The import no longer runs by itself on first start. `/loomy import` and the panel
  button do the same work on request; a fresh install with no account just says how to
  sign in. (Silent adoption of a desktop login was the other half of the same problem.)
- `docs/verify/live-check.mjs` probes the same narrowed locations, so a verification run
  cannot quietly depend on a session the plugin itself would refuse to read.

The daily credit claim is unchanged: it still runs at startup and at local midnight, and
only ever for accounts the user signed in.

## 0.1.0 — 2026-11-11

First release.

### Accounts

- SMS login through iFlytek CAccount (HMAC-SHA1 signed requests).
- Adopt the login the Loomy desktop app already has, by reading its `auth-session.json`
  (Windows relocates it to `C:\Users\Public\Loomy\<sha256(username)[:12]>\userData\`, so
  the directory is discovered rather than guessed).
- Multiple accounts; each becomes its own provider route `@loomy/dsh-loomy/<id>`.
- A dead session is recorded and surfaced as "登录已失效" instead of failing silently.

### Credits

- Reads the two pots separately: 每日赠送 (daily, 5000/day) and 长期 (permanent).
- Renews the daily pot through `POST /api/v1/points/first-login` — the call the official
  client makes on login, which resets the per-`dailyCycleDate` quota idempotently. Runs at
  startup and at local midnight.
- Onboarding tasks (a separate one-time 10,000-point pool) are listed but **never** claimed
  automatically, because that is a resource the user may want to spend deliberately.

### Models

- Live per-account catalog from `GET /api/v1/models`.
- Generation models (`type: image`) are listed but excluded from the chat picker: they share
  the chat URL and answer 404 to it.
- Reasoning levels come from the catalog, falling back to the standard five when a model
  declares none (`auto` does) — an incomplete set makes the harness reject the model
  outright with `UNSUPPORTED_REASONING_EFFORT`.

### Streaming

- OpenAI-compatible SSE with `content`, `reasoning_content` and `tool_calls`.
- Usage accounting from `stream_options.include_usage`.
- Tool-call arguments are buffered and only announced once a tool name has arrived, so a
  truncated call never reaches the transcript as a parse error.

### Known behaviour

- History reasoning is **not** replayed except for the newest assistant turn. Replaying it
  made long sessions slow rather than coherent: a 100-turn conversation carried a 245 kB
  body and took 61 s per turn, against 8 s with the current rule.
- Intermittent `502 Bad Gateway` from `loomyad.xunfei.cn` under load is upstream and is
  reported as a retryable `SERVER` failure.
