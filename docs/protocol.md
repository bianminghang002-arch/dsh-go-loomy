# Loomy upstream protocol reference

Everything here was read off the wire against a real account on 2026-11-11, not
guessed from documentation (Loomy publishes none). Where a claim is unverified it
says so and is repeated in [Unknowns](#unknowns).

This is an **unofficial** integration. No API key exists: auth is a session string
issued to the desktop client after an SMS login. See [README](../README.md) for the
risk statement.

---

## 1. Hosts

| host | purpose | auth style |
|---|---|---|
| `https://account.xfinfr.com` | iFlytek CAccount: SMS send/verify, userinfo | HMAC-SHA1 request signing |
| `https://loomyad.xunfei.cn` | points, models, onboarding, pet-work | envelope APIs, `token` header |
| `https://loomyad.xunfei.cn/api/v1` | chat gateway (OpenAI-compatible) | `Authorization: Bearer` |
| `https://loomy.xunfei.cn` | web pages (share, docs) | none |

`account` and `loomyad` are separate services that happen to share a vendor. A
session minted by CAccount is accepted by `loomyad` — that is the whole link.

---

## 2. Auth header matrix

**This is the single most error-prone part of the protocol.** The two API families
on the *same host* accept *different* headers, and the failure is a 200 OK carrying
an error envelope, not a 401.

| endpoint | `token: <session>` | `Authorization: Bearer <session>` | needs both? |
|---|---|---|---|
| `GET /api/v1/models` | **required** | ignored | no |
| `POST /api/v1/points/first-login` | **required** | ignored | no |
| `GET /api/v1/points/records` | **required** | ignored | no |
| `GET /api/v2/points/records` | **required** | ignored | no |
| `GET /api/v1/user/identity` | **required** | ignored | no |
| `GET /api/v1/onboarding/tasks` | **required** | ignored | no |
| `GET /api/v1/pet-work` | **required** | ignored | no |
| `GET /api/v1/points/activation` | **required** | ignored | no |
| `POST /api/v1/chat/completions` | **rejected** | **required** | no |

Measured behaviour for `GET /api/v1/models`:

```
token only            -> 200, bare model list
Authorization only    -> 200, {"code":"100002","desc":"缺少 token", ...}
both                  -> 200, bare model list
neither               -> 200, {"code":"100002","desc":"缺少 token", ...}
```

Measured behaviour for `POST /api/v1/chat/completions`:

```
token only            -> 200, application/json, {"code":"100002","desc":"缺少 token"}
Authorization Bearer  -> 200, text/event-stream, real SSE stream
both                  -> 200, text/event-stream, real SSE stream
lowercase "bearer"    -> 200, {"code":"100002","desc":"缺少 token"}
```

Note the last row: the scheme name is matched **case-sensitively**. `bearer` fails
where `Bearer` works. Sending `token` to the gateway is not a substitute for
`Authorization`, and reproduces a misleading `缺少 token` ("missing token") message
while a token is plainly present — the message means "missing *Authorization*".

Headers that are **optional** in practice (dropped one at a time, request still
streamed normally): `Accept`, `Content-Type`, `loomy-version`,
`X-Loomy-Request-Purpose`, `traceparent`. They are sent anyway because the real
client sends them and they carry points-attribution and tracing meaning.

`traceparent` when sent follows W3C trace-context at version `00`:
`00-<32 hex>-<16 hex>-01`. No observed validation of its contents.

---

## 3. Envelope shapes

Two families, distinguishable by which key is present:

```jsonc
// family A — business envelope (nearly all /api/v1/* and /api/v2/*)
{ "code": "000000", "desc": "成功", "trace_id": "<32 hex>", "data": { } }

// family B — bare OpenAI-style list (GET /api/v1/models ONLY)
{ "object": "list", "reasoning_enabled": true,
  "reasoning_catalog_version": "sha256:<64 hex>", "data": [ ] }
```

**`code` is a string**, not a number. `"000000"` is success. An adapter that
checks `code === 0` fails on every response.

Family B has **no `code` field at all** — a parser that requires an envelope
rejects the model list as malformed. That is the bug this note exists to prevent.

### Envelope codes seen

| code | meaning | recovery |
|---|---|---|
| `"000000"` | success | — |
| `"100002"` | session dead / missing token | re-login |
| `"020002"` | session invalid (seen in client source) | re-login |
| others | business error, `desc` is user-facing Chinese | surface `desc` |

`data` is sometimes `{}` on error rather than absent.

---

## 4. SSE event shapes (chat gateway)

Request: `POST https://loomyad.xunfei.cn/api/v1/chat/completions`.

Response is `text/event-stream`; each event is one `data: <json>` line followed by
a blank line. The stream ends with the literal sentinel `data: [DONE]`.

### Event sequence observed (tool-calling turn)

```
1. data: {"id":"cht000d5341@dx1a1c...","object":"chat.completion.chunk",
          "created":1794362374,"model":"spark-x2.6",
          "choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}

2..n data: {...,"choices":[{"index":0,"delta":{"reasoning_content":"The"},"finish_reason":null}]}
      ...  {"delta":{"reasoning_content":" user is"}} ...

k. data: {...,"choices":[{"index":0,"delta":{"content":"..."},"finish_reason":null}]}

m. data: {...,"choices":[{"index":0,"delta":{"tool_calls":[
          {"index":0,"id":"call_3eb7ceb997564af380b3d52f","type":"function",
           "function":{"name":"get_weather","arguments":""}}]},"finish_reason":null}]}

m+1.. data: {...,"delta":{"tool_calls":[{"index":0,"id":"","type":"function",
            "function":{"name":"","arguments":"{\"city\":\"Bei"}}]}}

last. data: {...,"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}

final. data: {...,"choices":[],
              "usage":{"prompt_tokens":92,"completion_tokens":48,
                       "total_tokens":140,"points_consumed":0}}

data: [DONE]
```

Rules an adapter must follow:

- **`id` and `name` on `tool_calls` deltas are sent once, on the first fragment.**
  Follow-up fragments carry `"id":""` and `"name":""` and must be treated as
  continuations of the same `index`, not as new calls. This differs from some
  OpenAI-compatible servers that repeat the id on every fragment.
- **`arguments` arrives as a stream of string fragments** that must be
  concatenated in order; it is not valid JSON until the stream ends.
- The **usage chunk has `"choices": []`** — an adapter that indexes `choices[0]`
  unguarded throws here, on the last event of every stream.
- `usage.points_consumed` is Loomy's own meter and has no OpenAI equivalent.
  It is the only per-turn cost signal.
- `reasoning_content` is a separate delta key from `content`, and both appear on
  the same model. It maps to the harness's reasoning/thinking channel.
- No `event:` field, no `retry:` field, no SSE comments observed.

---

## 5. Non-streaming and empty-input behaviour

| probe | result |
|---|---|
| `stream: false` | **works** — answers one `application/json` `chat.completion` object with `choices[0].message.{content,reasoning_content}` and a `usage` block |
| `messages: []` | **400** `{"error":{"message":"messages 不能为空","type":"invalid_request_error","param":"messages","code":400,"metadata":{"provider_name":"loomy"}}}` |
| no `messages` key | same 400 as above |
| no `model` key | **200**, silently defaults to `spark-x2.6` |
| `model: "gpt-4o"` (unknown) | **200**, silently falls back to `spark-x2.6` |
| `model: ""` | **200**, silently falls back to `spark-x2.6` |
| `model: "auto"` | **200**, router picks a concrete model (`GLM-5.3-Flash` here) and reports it in `model` |
| malformed JSON body | 400 `{"error":{"message":"请求参数错误","param":null,...}}` |
| wrong `Content-Type` (`text/plain`) | still accepted, streams normally |

**There is no free probe via an empty `messages` array** — unlike WorkBuddy, which
accepts one. Loomy rejects it with a 400 before doing any work. The equivalent
free probe is a one-token turn on a `x0.0` model: `spark-x2.6` is currently
限时免费 and reports `points_consumed: 0`.

> **Trap:** an unknown model id does *not* error. It silently answers as
> `spark-x2.6`. A typo'd or removed model therefore looks like a working call
> returning a different model than requested — check the `model` field of the
> stream's first chunk, not the status code. The plugin validates the id against
> the live catalog rather than trusting the gateway to reject it.

---

## 6. The daily 5000 mechanism — what actually refreshes it

### What the numbers are

`POST /api/v1/points/first-login` returns the full balance picture:

```json
{ "alreadyProcessed": true,
  "currentBalance": 10500,
  "permanentBalance": 5500,
  "dailyBalance": 5000,
  "dailyQuota": 5000,
  "dailyConsumed": 0,
  "dailyCycleDate": "2026-11-11",
  "registerReward": 0, "inviteeReward": 0, "inviterReward": 0,
  "invitationCodes": [ { "inviteCode": "6W9AD9", "usedCount": 0,
                         "maxUses": 20, "status": "active" } ] }
```

`currentBalance === permanentBalance + dailyBalance` is the arithmetic identity
(5500 + 5000 = 10500). The metering has two pots: **每日赠送 (daily)**, capped at
`dailyQuota` = 5000 and consumed first, and **长期/永久 (permanent)**, which is
registration reward + onboarding points + redemption codes and does not expire daily.

### What does *not* refresh it

`GET /api/v1/points/records` and `GET /api/v2/points/records` are pure reads. The
daily balance did not change across repeated calls, and no ledger entry was
appended. **Reading the records does not renew the daily pot.**

### What does

`POST /api/v1/points/first-login` with body `{}`:

- is **idempotent per `dailyCycleDate`** — two consecutive calls both answered
  `alreadyProcessed: true` with an unchanged `currentBalance`, and appended
  nothing to the ledger;
- is **the call the official client makes exactly on login**, not on a timer.
  In the shipped renderer bundle (`dist/assets/main-*.js`) the wrapper
  `completeFirstLogin` has exactly four call sites: two in the SMS-login success
  handler, one in the WeChat-login success handler, and one fallback when the
  invitation-code list comes back empty. There is no startup timer, no midnight
  timer, no interval;
- is documented by the client's own UI copy, verbatim:
  > 每日赠送积分会在你每日登录后自动刷新为 5000。

  ("Daily gift points are automatically refreshed to 5000 after your daily login.")

So the mechanism is: **the daily pot is reset by a server-side per-day ledger keyed
on `dailyCycleDate`, and `POST /points/first-login` is the client's idempotent
"begin today's cycle" signal.** Repeated calls within the same day are free and
harmless; that is precisely what makes it safe to call on every startup.

### What this plugin does

- **On startup**, for each account: `POST /api/v1/points/first-login` (reason `启动`).
- **At local midnight**, for each account: the same call (reason `午夜`), scheduled
  by `msUntilNextMidnight()`.
- **On panel refresh**, the same call — it doubles as the balance read because it
  is the only endpoint returning all four numbers plus `dailyConsumed` at once.
- A per-account ledger (`daily-grant.json`) records the last attempt's day and
  outcome so a restart inside the same day does not re-ask; the panel's manual
  button forces it.

Whether the pot would eventually refresh *without* the call is **not something I
could observe** — the test account was created on the observation day, so no
rollover ever occurred. See [Unknowns](#unknowns). Calling it is correct either
way: it is the client's own mechanism and it is free.

---

## 7. Endpoint inventory

| method | path | envelope | notes |
|---|---|---|---|
| GET | `/api/v1/models` | **bare list** | per-account catalog; see models.md |
| POST | `/api/v1/points/first-login` | yes | daily claim + full balance |
| GET | `/api/v1/points/records` | yes | `?pageNo&pageSize&recordType=all`; returns `balance`(=permanent), `dailyBalance`, `availableBalance`(=total), `total`, `list` |
| GET | `/api/v2/points/records` | yes | `?pageNo&pageSize&direction=credit|debit&granularity`; `list[].points` + `source` instead of `pointsActual` |
| GET | `/api/v1/user/identity` | yes | `{isInternal, currentTeamId, teams}` |
| GET | `/api/v1/onboarding/tasks` | yes | `{tasks:{key:bool}, earned, total:10000}` |
| POST | `/api/v1/onboarding/tasks/complete` | yes | `{key}`; idempotent, returns `alreadyCompleted` + `balance` |
| GET | `/api/v1/pet-work` | yes | daily pet-work snapshot |
| GET | `/api/v1/points/activation` | yes | `{activated: bool}` — redemption-code state |
| GET | `/api/v1/invitation-codes` | yes | referrer codes |
| POST | `/api/v1/chat/completions` | **SSE / plain JSON** | the gateway |

### `v1` vs `v2` records — a real shape difference

```jsonc
// v1 record     {ledgerId, description, direction, createdAt, pointsActual,
//                balanceBefore, balanceAfter, dailyCycleDate, modelName, consumeSource}
// v2 record     {ledgerId, description, direction, createdAt, points, source}
```

The **point value lives at a different key** (`pointsActual` vs `points`), and
`balanceBefore`/`balanceAfter`/`dailyCycleDate` exist only in v1. v2 additionally
filters by `direction`. The plugin's `queryRecords` uses v2 and reads `points`.

Also note the top-level `balance` means different things: in **v1 records** it is
the permanent pot (5500); in **first-login** the comparable field is
`permanentBalance` (5500) while `currentBalance` is the total (10500). Mixing those
two up double-counts the daily pot.

### Onboarding keys (one-time pool, 10 000 total)

`first_message` 500 · `pick_skill` 1000 · `generate_ppt` 1500 ·
`set_schedule` 1000 · `install_skill` 1500 · `configure_remote` 1000 ·
`create_soul` 1500 · `share_soul` 2000

Claiming these is **not** automatic in this plugin: they are a one-time resource
the user may want to spend deliberately, and auto-claiming on someone's behalf
would burn them without consent.

---

## 8. Error table

Every error below was produced by a live request.

| trigger | HTTP | Content-Type | body |
|---|---|---|---|
| bad/expired token, envelope endpoint | **200** | `application/json` | `{"code":"100002","desc":"登录已失效，请重新登录","trace_id":"…","data":{}}` |
| no `token` header, envelope endpoint | **200** | `application/json` | `{"code":"100002","desc":"缺少 token",…}` |
| no `Authorization`, chat endpoint | **200** | `application/json` | `{"code":"100002","desc":"缺少 token",…}` — *not* an SSE error event |
| chat with `messages: []` | **400** | `application/json` | `{"error":{"message":"messages 不能为空","type":"invalid_request_error","param":"messages","code":400,"metadata":{"provider_name":"loomy"}}}` |
| chat with malformed JSON | **400** | `application/json` | `{"error":{"message":"请求参数错误","type":"invalid_request_error","param":null,"code":400,"metadata":{"provider_name":"loomy"}}}` |
| unknown model id | **200** | `text/event-stream` | **no error** — silently answers as `spark-x2.6` |
| rate limited | — | — | **never observed** |

### What this means for retry logic

- **HTTP status is not a reliable failure signal.** Auth failures arrive as
  `200 OK`. Every response must be inspected: a model-list answer is valid only if
  it has a `data` array; an envelope answer is valid only if `code === "000000"`;
  a chat answer is valid only if `Content-Type` starts with `text/event-stream`
  (or is a well-formed `chat.completion` when non-streaming).
- **There is no SSE error event.** Auth and validation failures are answered as
  plain JSON with a non-SSE `Content-Type` before the stream opens. An adapter
  that only parses `data:` lines will see an empty stream and hang or return
  nothing. Check the content type first.
- No `Retry-After` was ever sent, and no error was retryable in the observed set —
  all are terminal (bad credentials / bad request). The plugin does not retry auth
  or validation errors; it surfaces them.

---

## 9. Rate limiting and cost signals

**No rate-limit headers exist on this API.** Responses carried only:
`server: xunfei`, `date`, `content-type`, `connection`, and either
`content-length` or `transfer-encoding: chunked` (plus `cache-control: no-cache`
on SSE). No `x-ratelimit-*`, no `retry-after`, no points headers — across every
endpoint and both auth states.

The only cost signal is therefore **in-band**:

- `usage.points_consumed` on the final SSE chunk (streaming) or the `usage` block
  (non-streaming) — the authoritative per-turn cost;
- `dailyConsumed` / `dailyBalance` on `first-login` — the running daily total;
- the `(xN.N)` multiplier in the model's display `name` — advisory, from the
  catalog, not from the response.

Because there is no rate-limit header to react to, the plugin meters itself:
it tracks `points_consumed` per turn and refuses to spend when
`dailyBalance + permanentBalance` is exhausted rather than discovering it via 4xx.

---

## 10. Session lifetime

The desktop session is a 32-character opaque string with no expiry encoded in it
and no refresh token in the observed flows. The desktop client is re-authenticated
by the user logging in again. `auth-session.json` on disk carries
`{session, userid, phone, updatedAt}` and is what the plugin's "import desktop
login" button adopts.

A dead session is detected by envelope `code` `100002`/`020002`, never by HTTP
status. There is **no documented TTL** — see Unknowns.

---

## Unknowns

Honest list of what this survey could not establish, with why:

1. **Whether the daily pot refreshes without any call.** The test account was
   created on the observation day (`dailyCycleDate` = 2026-11-11, first ledger
   entry same day), so no date rollover ever occurred during testing. I cannot
   distinguish "the `first-login` call performs the reset" from "the server resets
   lazily at rollover and `first-login` merely reports it". The plugin calls it
   anyway: the official client does it on login, it is idempotent, and it is free.
2. **Session TTL / absolute expiry.** No expiry field in the session or any
   response. Only the failure mode (`100002`) is known.
3. **Rate limits.** None observed and no headers advertise them. Whether limits
   exist at higher request rates is untested — I deliberately did not hammer the
   API with the user's credentials.
4. **Exact points formula.** How `prompt_tokens`/`completion_tokens` translate to
   `points_consumed` under a given `(xN.N)` multiplier is not derivable from the
   responses. Observed samples: 140 tokens on `spark-x2.6` → 0 points; one short
   turn on `GLM-5.3-Flash` → 1 point. Too few points to model.
5. **Behaviour of image models via the chat gateway.** `Hy-Image-3.5-preview` and
   friends declare `type: "image"` and `output_modalities: ["image"]`. Whether
   `/chat/completions` services them at all, or they require a separate
   images endpoint I did not find, is untested — testing would have spent the
   user's points on image generation.
6. **Multi-account rate interaction.** Whether several sessions on one machine or
   IP share a limit is untested.
7. **`reasoning_effort` semantics.** Every effort value was accepted in the request
   shape, but whether `none` truly disables reasoning (vs. still emitting
   `reasoning_content`) was not verified per-value on every model.
8. **Server-side model retirement.** Because an unknown id silently falls back
   instead of erroring, there is no way to detect that a model was retired except
   by comparing the live catalog — which is exactly why the plugin does.
