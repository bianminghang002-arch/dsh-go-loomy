/**
 * Transport and envelope helpers shared by every Loomy call.
 *
 * Two different envelope families answer from the same host, and the difference matters:
 *
 *   `https://loomyad.xunfei.cn/api/v1/*`  → `{ code: "000000", desc, data, trace_id }`
 *                                          (string code; "000000" is success)
 *   `https://account.xfinfr.com/*`        → `{ code: "000000", desc, data }`  (iFlytek CAccount)
 *   `https://loomyad.xunfei.cn/api/v1/models` → a bare `{ object: "list", data: [ ... ] }`
 *
 * Nothing here knows about accounts; it only normalizes the shapes so callers never
 * have to guess between `desc` and `message`, or between `data` and `data.data`.
 */

export const REQUEST_TIMEOUT_MS = 60_000
export const STATE_TIMEOUT_MS = 15_000

/**
 * JSON request that never throws for a non-JSON body: a proxy or a captcha page can
 * still answer with HTML, and the caller's status handling is what decides the outcome.
 */
export async function requestJson(method, url, headers, options = {}) {
  const signal = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS)
  let response
  try {
    response = await fetch(url, {
      method,
      headers,
      signal,
      ...(options.body === undefined ? {} : { body: options.body })
    })
  } catch (error) {
    throw new Error(`${method} ${url} failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  let json = null
  try {
    json = await response.json()
  } catch {
    json = null
  }
  return { status: response.status, json }
}

/** The envelope body, or `undefined` when the answer has none. */
export function responseData(json) {
  if (typeof json !== 'object' || json === null) return undefined
  return typeof json.data === 'object' && json.data !== null ? json.data : undefined
}

/**
 * The envelope's business code as a string, or `undefined` when there is no envelope.
 *
 * Returning a success value for an unparseable body made a timed-out or truncated 200
 * read as success. Callers compare against `'000000'` explicitly, so `undefined` means
 * "no answer" rather than "fine".
 */
export function responseCode(json) {
  if (typeof json !== 'object' || json === null) return undefined
  const code = json.code
  if (typeof code === 'string') return code
  if (typeof code === 'number' && Number.isFinite(code)) return String(code)
  return undefined
}

export function responseMessage(json) {
  if (typeof json !== 'object' || json === null) return ''
  for (const key of ['desc', 'message', 'msg', 'error']) {
    if (typeof json[key] === 'string' && json[key].length > 0) return json[key]
  }
  return ''
}

/** Business codes that mean "the login session is no longer valid". */
export const AUTH_ERROR_CODES = new Set(['100002', '020002'])

/**
 * Throw for anything that is not a successful envelope, and answer the payload.
 *
 * `label` names the operation in the message, so a failure reads as "取模型列表失败：
 * 未登录或登录已失效" rather than a bare server string.
 */
export function unwrap(json, label) {
  const code = responseCode(json)
  if (code === undefined) throw new Error(`${label}：响应不是合法 JSON`)
  if (code !== '000000') {
    const message = responseMessage(json) || `业务错误 ${code}`
    const error = new Error(`${label}：${message}`)
    error.code = code
    error.isAuthError = AUTH_ERROR_CODES.has(code)
    throw error
  }
  return json
}

export function readString(source, key) {
  const value = source?.[key]
  if (typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

/** Local calendar day, used as the bookkeeping key for the daily credit grant. */
export function localDayKey(now = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/** Milliseconds until the next local midnight. */
export function msUntilNextMidnight(now = new Date()) {
  const next = new Date(now)
  next.setHours(24, 0, 0, 0)
  return next.getTime() - now.getTime()
}

/** `setTimeout` that never keeps the host process alive. */
export const sleep = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms)
  timer.unref?.()
})

export function formatWhen(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '未知'
  return new Date(ms).toLocaleString()
}
