/**
 * The session string and how a stale one is handled.
 *
 * A Loomy session has no expiry field and no refresh endpoint: the only signal that it
 * died is the server answering `100002` (points API) or `401/403` (model gateway).
 * Those two paths therefore share one reaction here — mark the account as needing a
 * re-login, and stop pretending it works — instead of each caller inventing its own.
 *
 * Marking rather than deleting is deliberate: an account whose session merely expired
 * still has an id, a label and a masked phone, and the panel should show it as
 * "登录已失效" with a re-login button rather than make it silently vanish.
 */

import { accountOf, readAccounts } from './auth.js'
import { readJson, writeJson } from '../core/paths.js'
import { responseCode, AUTH_ERROR_CODES } from '../core/http.js'

const EXPIRED_FILE = 'expired.json'

/** `{ [accountId]: { at, reason } }` — accounts whose last call was rejected as unauthorized. */
function readExpired() {
  const parsed = readJson(EXPIRED_FILE)
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {}
}

/** The session for one account, or an error naming what to do about it. */
export function sessionOf(account) {
  const session = typeof account?.session === 'string' ? account.session.trim() : ''
  if (session.length === 0) {
    throw new Error(`账号 ${account?.id ?? '?'} 尚未登录，请先在设置里登录 Loomy`)
  }
  return session
}

/** Session for an id, reading the table once. */
export function sessionForId(id) {
  const account = accountOf(id)
  if (account === undefined) throw new Error(`未找到账号 "${String(id ?? '')}"`)
  return { account, session: sessionOf(account) }
}

/** Record that an account's session was rejected, so the panel can say so. */
export function markExpired(accountId, reason) {
  const key = String(accountId ?? '').trim().toLowerCase()
  if (key.length === 0) return
  const expired = readExpired()
  expired[key] = { at: Date.now(), reason: String(reason ?? '登录已失效') }
  writeJson(EXPIRED_FILE, expired, { mode: 0o600 })
}

/** Clear the expired mark, after a successful re-login or a successful call. */
export function clearExpired(accountId) {
  const key = String(accountId ?? '').trim().toLowerCase()
  const expired = readExpired()
  if (!(key in expired)) return
  delete expired[key]
  writeJson(EXPIRED_FILE, expired, { mode: 0o600 })
}

/** Whether this account is currently marked as having a dead session. */
export function isExpired(accountId) {
  const key = String(accountId ?? '').trim().toLowerCase()
  return key in readExpired()
}

/** The mark itself (timestamp + reason), or `undefined`. */
export function expiredInfo(accountId) {
  const key = String(accountId ?? '').trim().toLowerCase()
  return readExpired()[key]
}

/**
 * Whether a thrown error means "this session is no longer valid".
 *
 * Two different transports answer two different ways: the points API uses the string
 * envelope code `100002`, while the gateway rejects the bearer with a plain 401/403.
 * The adapter and the panel both need this predicate, so it lives here rather than
 * being re-derived at each call site.
 */
export function isAuthFailure(error) {
  if (typeof error !== 'object' || error === null) return false
  if (error.isAuthError === true) return true
  const code = responseCode(error)
  if (code !== undefined && AUTH_ERROR_CODES.has(code)) return true
  const status = Number(error.status)
  return status === 401 || status === 403
}

/**
 * Run one call that needs a session and react to an auth rejection.
 *
 * Success clears any stale expiry mark, so the panel does not keep saying "登录已失效"
 * after a call that just worked.
 */
export async function withSession(accountId, run) {
  const { account, session } = sessionForId(accountId)
  try {
    const value = await run(session, account)
    clearExpired(account.id)
    return value
  } catch (error) {
    if (isAuthFailure(error)) markExpired(account.id, error instanceof Error ? error.message : String(error))
    throw error
  }
}

/** Every account with its expiry mark folded in, for the panel's table. */
export function accountsWithState() {
  const expired = readExpired()
  return readAccounts().map((account) => ({
    ...account,
    expiredAt: expired[account.id]?.at ?? 0,
    expiredReason: expired[account.id]?.reason ?? ''
  }))
}
