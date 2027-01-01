/**
 * The live model catalog.
 *
 * `GET /api/v1/models` answers a **bare list**, not an envelope:
 *
 *   { object: "list", reasoning_catalog_version, data: [ { id, name, protocol,
 *     context_length, max_output_tokens, capabilities: { reasoning, vision,
 *     function_calling, streaming, system_message, input_modalities }, reasoning_efforts,
 *     default_reasoning_effort, is_default_model, is_default_small_model } ] }
 *
 * Two things about it are easy to get wrong, so they are handled once here:
 *
 *   1. It authenticates with the `token` header, like the rest of the points API —
 *      *not* with `Authorization: Bearer`. The gateway is the opposite.
 *   2. The list is scoped to the account: a model this account may not use is simply
 *      absent, so it is the only honest source of "what can I pick".
 *
 * The list is cached on disk for a day. A live failure then serves the last good copy
 * instead of an empty picker, which is the difference between "your account is broken"
 * and "the catalog endpoint had a bad minute".
 */

import { API_BASE_URL, CLIENT_VERSION } from '../core/endpoints.js'
import { requestJson } from '../core/http.js'
import { readJson, writeJson } from '../core/paths.js'

const CATALOG_FILE = 'catalog.json'
const CATALOG_TTL_MS = 20 * 60_000

const finiteInt = (value) => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined)

/** The levels every Loomy chat model answers, used when the catalog declares none. */
const STANDARD_EFFORTS = Object.freeze(['none', 'low', 'medium', 'high', 'xhigh'])

/**
 * Normalize one raw catalog entry.
 *
 * `inputModalities` is read from `capabilities.input_modalities` because that is the
 * field the harness's model picker actually consults; `capabilities.vision` is the
 * older duplicate and is used only as a fallback.
 */
function normalizeEntry(raw) {
  if (typeof raw !== 'object' || raw === null) return undefined
  const id = String(raw.id ?? '').trim()
  if (id.length === 0) return undefined
  const capabilities = typeof raw.capabilities === 'object' && raw.capabilities !== null ? raw.capabilities : {}
  const declared = Array.isArray(capabilities.input_modalities)
    ? capabilities.input_modalities.filter((value) => typeof value === 'string')
    : []
  const input = declared.length > 0
    ? declared
    : (capabilities.vision === true ? ['text', 'image'] : ['text'])
  /**
   * The reasoning levels this model accepts.
   *
   * The harness validates a request's effort against exactly this set and rejects the
   * whole call with `UNSUPPORTED_REASONING_EFFORT` when the requested level is absent —
   * so an incomplete set does not degrade gracefully, it breaks the model outright.
   *
   * The catalog is not reliable here. `auto` (the router model) ships with no
   * `reasoning_efforts` at all, yet the gateway accepts every level on it: measured
   * 2026-11-11, all five of none/low/medium/high/xhigh answered 200 on `auto`, with the
   * reasoning length changing between them, which is what proves the field is honoured
   * rather than ignored. Reporting the declared empty set would have made the harness
   * reject every attempt to use `auto`, so the standard five are used as the fallback.
   * That is safe in both directions: a level a model truly does not support is ignored
   * upstream (the gateway treats the field as advisory), while omitting it costs the
   * user the ability to choose.
   */
  const declaredEfforts = Array.isArray(raw.reasoning_efforts)
    ? raw.reasoning_efforts.filter((value) => typeof value === 'string' && value.length > 0)
    : []
  const efforts = declaredEfforts.length > 0 ? declaredEfforts : [...STANDARD_EFFORTS]
  return {
    id,
    name: String(raw.name ?? id),
    // The catalog's own classification. `image` entries are generation models that share
    // the chat URL but answer 404 to it (measured 2026-11-11: all three image models
    // returned "该模型暂未开放" on /chat/completions), so offering them in a chat picker
    // is offering a model that cannot answer. Kept on the entry so the panel can list
    // them separately rather than pretending they do not exist.
    type: String(raw.type ?? 'chat'),
    protocol: String(raw.protocol ?? 'openai_chat'),
    contextLength: finiteInt(raw.context_length),
    maxOutputTokens: finiteInt(raw.max_output_tokens),
    input,
    vision: input.includes('image'),
    toolCalls: capabilities.function_calling === true,
    reasoning: capabilities.reasoning === true,
    efforts,
    defaultEffort: typeof raw.default_reasoning_effort === 'string' ? raw.default_reasoning_effort : undefined,
    isDefault: raw.is_default_model === true,
    isDefaultSmall: raw.is_default_small_model === true
  }
}

/**
 * Whether an entry can serve a chat request.
 *
 * The gateway lists generation models in the same catalog; they are not chat models and
 * must not reach the picker. `auto` declares no capabilities at all yet answers
 * normally, so the test is "declared as image" rather than "declared as chat" — the
 * negative form excludes only what is proven unusable.
 */
export function isChatModel(entry) {
  return entry?.type !== 'image'
}

/** One entry for a model the catalog has never listed, so a known id stays callable. */
export function placeholderEntry(model) {
  return {
    id: String(model ?? ''),
    name: String(model ?? ''),
    type: 'chat',
    protocol: 'openai_chat',
    input: ['text'],
    vision: false,
    toolCalls: true,
    reasoning: false,
    efforts: [],
    isDefault: false,
    isDefaultSmall: false
  }
}

/** Fetch the live catalog for one account session. Throws on any failure. */
export async function fetchCatalog(session) {
  const { status, json } = await requestJson('GET', `${API_BASE_URL}/api/v1/models`, {
    token: session,
    Accept: 'application/json',
    'loomy-version': CLIENT_VERSION
  }, { timeoutMs: 30_000 })
  if (status !== 200) {
    const error = new Error(`取模型列表失败：HTTP ${status}`)
    error.status = status
    error.isAuthError = status === 401 || status === 403
    throw error
  }
  const list = Array.isArray(json?.data) ? json.data : undefined
  if (list === undefined) throw new Error('取模型列表失败：响应没有 data 数组')
  const entries = list.map(normalizeEntry).filter((entry) => entry !== undefined)
  return {
    entries,
    catalogVersion: typeof json?.reasoning_catalog_version === 'string' ? json.reasoning_catalog_version : '',
    reasoningEnabled: json?.reasoning_enabled === true
  }
}

/* ── the on-disk cache ─────────────────────────────────────────────────────── */

/** `{ [accountId]: { savedAt, catalogVersion, entries } }`. */
function readCache() {
  const parsed = readJson(CATALOG_FILE)
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {}
}

/** The last good catalog for one account, or `undefined`. */
export function readCachedCatalog(accountId) {
  const key = String(accountId ?? '').trim().toLowerCase()
  return readCache()[key]
}

/** Replace one account's cached catalog. Best effort: a cache write may never break a call. */
export function writeCachedCatalog(accountId, catalog) {
  const key = String(accountId ?? '').trim().toLowerCase()
  try {
    const cache = readCache()
    cache[key] = {
      savedAt: Date.now(),
      catalogVersion: catalog.catalogVersion,
      entries: catalog.entries
    }
    writeJson(CATALOG_FILE, cache, { mode: 0o600 })
  } catch {
    // the live answer is already in hand; the cache is only a fallback
  }
}

/**
 * The catalog for one account, live first and cached second.
 *
 * The live read always wins when it succeeds — a stale list that hides a newly granted
 * model is worse than a slow picker. `source` reports which one answered, so the panel
 * can say "本地缓存" rather than implying the list is current.
 */
export async function loadCatalog(accountId, session, { force = false } = {}) {
  const key = String(accountId ?? '').trim().toLowerCase()
  const cached = readCachedCatalog(key)
  if (!force && cached !== undefined && Date.now() - cached.savedAt < CATALOG_TTL_MS) {
    return { entries: cached.entries, source: 'cache-fresh', savedAt: cached.savedAt, catalogVersion: cached.catalogVersion }
  }
  try {
    const live = await fetchCatalog(session)
    writeCachedCatalog(key, live)
    return { entries: live.entries, source: 'live', savedAt: Date.now(), catalogVersion: live.catalogVersion }
  } catch (error) {
    if (cached !== undefined) {
      return {
        entries: cached.entries,
        source: 'cache-stale',
        savedAt: cached.savedAt,
        catalogVersion: cached.catalogVersion,
        reason: error instanceof Error ? error.message : String(error),
        isAuthError: error?.isAuthError === true
      }
    }
    throw error
  }
}

/** The best display name for an id, from the catalog, without doing any I/O. */
export function nameFromCache(accountId, model) {
  const cached = readCachedCatalog(accountId)
  const entry = cached?.entries?.find((candidate) => candidate.id === model)
  return entry?.name ?? model
}
