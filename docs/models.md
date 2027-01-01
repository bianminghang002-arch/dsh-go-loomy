# Loomy model catalog

Live snapshot of `GET /api/v1/models`, read from a real account on 2026-11-11
(catalog version `sha256:7c15cde8…1a8394`, `reasoning_enabled: true`).

This file is a **record**, not a source of truth. The plugin never reads it — it
calls the endpoint and caches the answer (`src/account/models.js`). The list is
per-account: a model an account may not use is simply absent from its response,
so an id missing here means nothing about whether another account gets it.

## Chat models

| id | display name | ctx | max out | reasoning | vision | tools | input modalities |
|---|---|---|---|---|---|---|---|
| `spark-x2.6` | Spark-X2.6 正式版(限时免费)(x0.0) | 1 048 576 | 131 072 | yes | no | yes | text |
| `DeepSeek-V4.1-Flash` | DeepSeek V4.1 Flash(x2.0) | 1 048 576 | 384 000 | yes | yes | yes | text, image |
| `GLM-5.3-Flash` | GLM 5.3 Flash(x0.8) | 1 048 576 | 131 072 | yes | yes | yes | text, image, video |
| `qwen3.8-flash` | qwen 3.8 flash（x0.8） | 1 000 000 | 131 072 | yes | yes | yes | text, image, video |
| `mimo-v2.5` | MiMo V2.5（x3.3） | 1 048 576 | 131 072 | yes | yes | yes | text, audio, image, video |
| `auto` | 自动 · 均衡 | — | — | — | — | — | (undeclared) |

All five metered chat models plus `auto` report `reasoning_efforts` of
`["none","low","medium","high","xhigh"]` with `default_reasoning_effort: "low"`.
`auto` declares no capabilities block at all — the router picks a concrete model
per request and reports the chosen one in the stream's `model` field.

`is_default_model` and `is_default_small_model` are both `true` on
`spark-x2.6` and `false` everywhere else. That is why the plugin's default is
spark-x2.6: it is what a fresh Loomy install would use.

## Image models

| id | display name | ctx | max out | streaming | input | output |
|---|---|---|---|---|---|---|
| `Hy-Image-3.5-preview` | Hy image 3.5 preview | 100 000 | — | no | text, image | image |
| `doubao-seedream-5-lite` | Doubao seedream 5 lite | 128 000 | 131 072 | yes | text, image | image |
| `qwen-image-3.0-pro` | qwen image 3.0 pro | — | — | no | text, image | image |

These carry `type: "image"` and `output_modalities: ["image"]`, and all report
`function_calling: false`, `reasoning: false`. **The plugin does not expose them
as chat routes** — a DSH provider route must answer chat-completions semantics, and
these answer an image-generation payload shape the harness has no surface for. They
are listed here only so the catalog table is complete.

## How the `(xN.N)` suffix maps to cost

The parenthetical in the display name is the **points multiplier**: a turn on
`DeepSeek-V4.1-Flash` costs about twice the token-derived base rate, `GLM-5.3-Flash`
about 0.8×, and `spark-x2.6` is `x0.0` — free while it is labelled 限时免费
(limited-time free). The multiplier is presentation only; nothing in the response
exposes it as a field, so the plugin parses it out of `name` when it wants to warn
about cost. `usage.points_consumed` on the final SSE chunk is the authoritative
number for a given turn.

Observed: a 140-token turn on `spark-x2.6` reported `points_consumed: 0`; routing
the same turn through `auto` (which resolved to `GLM-5.3-Flash`) consumed 1 point.

## Fields the plugin actually uses

```
id                     → the model id DSH sends in a chat request
name                   → picker label
context_length         → DSH context window
max_output_tokens      → DSH output cap
capabilities.reasoning → whether to send reasoning effort
capabilities.function_calling → whether to offer tools
capabilities.input_modalities  → whether to allow image attachments
reasoning_efforts / default_reasoning_effort → effort picker and its default
is_default_model       → which id to preselect
```

`capabilities.vision` is a redundant older field alongside
`input_modalities.includes("image")`; both were consistent in every entry above,
and the plugin prefers `input_modalities` because that is what the harness reads.
