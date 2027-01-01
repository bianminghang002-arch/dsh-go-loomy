/**
 * iFlytek CAccount request signing (HMAC-SHA1).
 *
 * The account service authenticates the *application* with a key pair and the
 * *request* with a signature over a canonical string. Getting the canonical string
 * exactly right is the whole problem: a single differing separator yields
 * `010003 请求参数错误` with no hint about which part was wrong.
 *
 * The string is nine lines, joined with `\\n`:
 *
 *   METHOD
 *   ESCAPED_PATH            (/login/phone/sendMsgCode)
 *   ESCAPED_QUERY_STRING    (sorted? no — insertion order)
 *   CONTENT_MD5             base64 MD5 of the body, '' when there is no body
 *   CONTENT_TYPE            application/json
 *   DATE                    HTTP-date (toUTCString)
 *   NONCE                   uuid
 *   SIGNED_HEADERS          comma/; joined `x-*` header names, '' when none
 *   CANONICALIZED_HEADERS   `k:v\\n` per `x-*` header, '' when none
 *
 * Verified against the live endpoint: a signed `getPuKey` answers
 * `{\"code\":\"000000\"}` with this implementation.
 */

import { createHash, createHmac, randomUUID } from 'node:crypto'

/** base64 MD5 of the request body; empty string for a bodyless request. */
export function contentMD5(body) {
  if (!body) return ''
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return createHash('md5').update(text, 'utf8').digest('base64')
}

/** RFC3986 path/query escaping: everything encodeURIComponent leaves alone becomes %XX. */
function escapeRFC3986(value) {
  return encodeURIComponent(value)
    .replace(/!/g, '%21')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\*/g, '%2A')
}

function escapedPath(path) {
  let clean = path.startsWith('/') ? path : `/${path}`
  if (clean.length > 1 && clean.endsWith('/')) clean = clean.slice(0, -1)
  return clean.split('/').map((segment) => (segment ? escapeRFC3986(segment) : '')).join('/')
}

function escapedQuery(queryParams) {
  const entries = Object.entries(queryParams ?? {})
  if (entries.length === 0) return ''
  return entries
    .map(([key, value]) => `${escapeRFC3986(key)}=${value === null || value === undefined ? '' : escapeRFC3986(String(value))}`)
    .join('&')
}

/**
 * Canonical headers, restricted to the `x-` prefix the protocol signs.
 *
 * The trailing newline on every line — including the last — is part of the format.
 */
function canonicalizedHeaders(headers) {
  const selected = new Map()
  for (const [key, value] of Object.entries(headers ?? {})) {
    const lower = key.toLowerCase()
    if (lower.startsWith('x-')) selected.set(lower, String(value).trim())
  }
  const keys = [...selected.keys()].sort()
  if (keys.length === 0) return { canonical: '', signed: '' }
  return {
    canonical: keys.map((key) => `${key}:${selected.get(key)}\n`).join(''),
    signed: keys.join(';')
  }
}

/**
 * Build the nine-line string that gets signed.
 *
 * Exported because it is the only way to debug a signature mismatch: print this and
 * diff it against a known-good capture.
 */
export function buildStringToSign({
  method,
  path,
  queryParams = {},
  body = '',
  contentType = 'application/json',
  date,
  nonce,
  customHeaders = {}
}) {
  const { canonical, signed } = canonicalizedHeaders(customHeaders)
  return [
    String(method).toUpperCase(),
    escapedPath(path),
    escapedQuery(queryParams),
    contentMD5(body),
    contentType,
    date,
    nonce,
    signed,
    canonical.replace(/\n$/, '')
  ].join('\n')
}

export function signRequest({
  accessKeyId,
  accessKeySecret,
  method,
  path,
  queryParams = {},
  body = '',
  contentType = 'application/json',
  date = new Date().toUTCString(),
  nonce = randomUUID(),
  customHeaders = {}
}) {
  const stringToSign = buildStringToSign({ method, path, queryParams, body, contentType, date, nonce, customHeaders })
  const signature = createHmac('sha1', accessKeySecret).update(stringToSign, 'utf8').digest('base64')
  return { signature, stringToSign }
}

/**
 * Full header set for one CAccount request.
 *
 * `Authorization` carries the `account` scheme name, the key id and the signature;
 * `Content-MD5` is only present when there is a body (a bodyless GET with an MD5 of
 * the empty string is rejected).
 */
export function buildAccountHeaders({
  accessKeyId,
  accessKeySecret,
  method,
  path,
  queryParams = {},
  body = '',
  contentType = 'application/json',
  customHeaders = {}
}) {
  const date = new Date().toUTCString()
  const nonce = randomUUID()
  const { signature } = signRequest({
    accessKeyId,
    accessKeySecret,
    method,
    path,
    queryParams,
    body,
    contentType,
    date,
    nonce,
    customHeaders
  })
  const md5 = contentMD5(body)
  const headers = {
    Authorization: `account ${accessKeyId}:${signature}`,
    Date: date,
    Nonce: nonce,
    'Content-Type': contentType,
    'User-Agent': 'Loomy-Desktop-DSH',
    ...customHeaders
  }
  if (md5.length > 0) headers['Content-MD5'] = md5
  return headers
}
