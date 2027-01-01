/**
 * Loomy accounts: logging in, keeping the session, and adopting an existing one.
 *
 * There is no API key in Loomy. An account is an iFlytek CAccount user, and the
 * `session` string that CAccount hands back after a successful login is the only
 * credential every later call needs. That makes this module the single owner of
 * three things:
 *
 *   1. the login protocol (SMS code, plus the password path for completeness),
 *   2. the on-disk account table (`accounts.json`) with each session in it,
 *   3. importing a session the Loomy desktop app already has on this machine.
 *
 * The session is a bearer string with a long life and no refresh endpoint: CAccount
 * simply answers `100002` once it is retired. So the daily-credit pass is also the
 * natural liveness probe — a session that can read the balance is alive.
 */

import { randomUUID } from 'node:crypto'

import {
  ACCOUNT_ACCESS_KEY_ID,
  ACCOUNT_ACCESS_KEY_SECRET,
  ACCOUNT_APP_ID,
  ACCOUNT_BASE_URL,
  ACCOUNT_CLIENT_UA,
  API_BASE_URL
} from '../core/endpoints.js'
import { requestJson, responseCode, responseData, responseMessage, unwrap, readString } from '../core/http.js'
import { readJson, writeJson } from '../core/paths.js'
import { buildAccountHeaders } from '../core/sign.js'
import { findDesktopSession } from './desktop-session.js'

const ACCOUNTS_FILE = 'accounts.json'
const SESSION_EXPIRE_SECONDS = 14 * 24 * 3600

/**
 * An account id is used in file names and as a provider route suffix, so it stays
 * to the characters both tolerate: letters, digits, dash.
 */
export const ACCOUNT_ID_PATTERN = /^[a-z][a-z0-9-]{0,23}$/u

/** The `base` envelope block every CAccount request carries. */
function baseBlock() {
  return {
    appid: ACCOUNT_APP_ID,
    modelid: 'Web',
    version: '1.0.0',
    devid: 'web',
    ua: ACCOUNT_CLIENT_UA,
    traceid: randomUUID().replace(/-/gu, '')
  }
}

/**
 * One signed CAccount call.
 *
 * The body is serialized once and signed over exactly those bytes: re-serializing
 * between signing and sending is how `010003` happens, because key order and
 * whitespace are part of the MD5.
 */
async function accountCall(path, param) {
  const body = JSON.stringify({ base: baseBlock(), param })
  const headers = buildAccountHeaders({
    accessKeyId: ACCOUNT_ACCESS_KEY_ID,
    accessKeySecret: ACCOUNT_ACCESS_KEY_SECRET,
    method: 'POST',
    path,
    body
  })
  const { status, json } = await requestJson('POST', `${ACCOUNT_BASE_URL}${path}`, headers, { body })
  if (status !== 200) {
    throw new Error(`${path} 调用失败：HTTP ${status} ${responseMessage(json)}`.trim())
  }
  return json
}

/** `/login/phone/sendMsgCode` — ask for an SMS code; answers `{ msgid, expire }`. */
export async function sendSmsCode(phone) {
  const normalized = String(phone ?? '').trim()
  if (!/^1[3-9]\d{9}$/u.test(normalized)) {
    throw new Error('手机号格式不正确（需要 11 位大陆手机号）')
  }
  const json = unwrap(
    await accountCall('/login/phone/sendMsgCode', { ccode: '86', phone: normalized, expire: 300 }),
    '发送验证码'
  )
  const data = responseData(json) ?? {}
  return {
    phone: normalized,
    msgid: readString(data, 'msgid'),
    expire: typeof data.expire === 'number' ? data.expire : 300
  }
}

/**
 * `/login/phone/checkCode` — exchange the SMS code for a session.
 *
 * Answers the account record the rest of the plugin uses; `phone` is echoed from
 * the request because CAccount does not always return it.
 */
export async function loginBySmsCode({ phone, code, msgid, label = '' }) {
  const normalizedPhone = String(phone ?? '').trim()
  const normalizedCode = String(code ?? '').trim()
  const normalizedMsgid = String(msgid ?? '').trim()
  if (!/^1[3-9]\d{9}$/u.test(normalizedPhone)) throw new Error('手机号格式不正确')
  if (!/^\d{4,8}$/u.test(normalizedCode)) throw new Error('验证码格式不正确')
  if (normalizedMsgid.length === 0) throw new Error('缺少 msgid，请先获取验证码')

  const json = unwrap(
    await accountCall('/login/phone/checkCode', {
      ccode: '86',
      phone: normalizedPhone,
      mcode: normalizedCode,
      msgid: normalizedMsgid,
      expire: SESSION_EXPIRE_SECONDS
    }),
    '验证码登录'
  )
  const data = responseData(json) ?? {}
  const session = readString(data, 'session')
  const userid = readString(data, 'userid')
  if (session.length === 0 || userid.length === 0) {
    throw new Error('登录失败：服务端未返回 session 或 userid')
  }
  return {
    session,
    userid,
    phone: readString(data, 'phone') || normalizedPhone,
    label: String(label ?? '').trim(),
    loggedInAt: Date.now()
  }
}

/** `/userinfo/query/baseInfo` — display metadata for a signed-in account. */
export async function fetchUserInfo(session) {
  const token = String(session ?? '').trim()
  if (token.length === 0) throw new Error('缺少 session')
  const json = unwrap(await accountCall('/userinfo/query/baseInfo', { session: token }), '获取用户信息')
  const data = responseData(json) ?? {}
  return {
    userid: readString(data, 'userid'),
    phone: readString(data, 'phone'),
    nickname: readString(data, 'nickname'),
    headpic: readString(data, 'headpic')
  }
}

/**
 * `/login/account/logout` — retire a session server-side.
 *
 * Best effort by design: a session the server already forgot is still a session this
 * plugin should drop locally, and a network failure must not block a local logout.
 */
export async function logoutRemote(session) {
  const token = String(session ?? '').trim()
  if (token.length === 0) return { ok: true, skipped: true }
  try {
    const json = await accountCall('/login/account/logout', { session: token })
    const code = responseCode(json)
    return { ok: code === '000000', code }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/* ── the account table ─────────────────────────────────────────────────────── */

/**
 * The stored table: `{ version, accounts: [{ id, label, session, userid, phone, loggedInAt }] }`.
 *
 * A missing or unreadable file reads as "no accounts" rather than throwing: a corrupt
 * file must not stop the host from starting, and the next write repairs it.
 */
export function readAccounts() {
  const parsed = readJson(ACCOUNTS_FILE)
  const list = parsed?.accounts
  if (!Array.isArray(list)) return []
  return list
    .filter((entry) => typeof entry === 'object' && entry !== null)
    .map((entry) => ({
      id: String(entry.id ?? '').trim(),
      label: String(entry.label ?? '').trim(),
      session: String(entry.session ?? '').trim(),
      userid: String(entry.userid ?? '').trim(),
      phone: String(entry.phone ?? '').trim(),
      loggedInAt: typeof entry.loggedInAt === 'number' ? entry.loggedInAt : 0,
      source: entry.source === 'desktop' ? 'desktop' : 'sms'
    }))
    .filter((entry) => ACCOUNT_ID_PATTERN.test(entry.id))
}

function writeAccounts(accounts) {
  writeJson(ACCOUNTS_FILE, { version: 1, accounts }, { mode: 0o600, pretty: true })
}

/** One account by id, or `undefined`. */
export function accountOf(id) {
  const key = String(id ?? '').trim().toLowerCase()
  return readAccounts().find((entry) => entry.id === key)
}

/** Pick an unused `loomy-N` id, preferring `loomy` for the first account. */
function nextAccountId(accounts) {
  if (!accounts.some((entry) => entry.id === 'loomy')) return 'loomy'
  for (let index = 2; index < 100; index += 1) {
    const candidate = `loomy${index}`
    if (!accounts.some((entry) => entry.id === candidate)) return candidate
  }
  throw new Error('账号数量已达上限（99 个）')
}

/**
 * Store a freshly authenticated account.
 *
 * A re-login of the same `userid` updates that account's slot instead of adding a
 * duplicate — otherwise every SMS login would leave the previous session behind as a
 * second, stale entry for the same person.
 */
export function upsertAccount({ session, userid, phone = '', label = '', source = 'sms' }) {
  const token = String(session ?? '').trim()
  const uid = String(userid ?? '').trim()
  if (token.length === 0 || uid.length === 0) throw new Error('账号记录缺少 session 或 userid')

  const accounts = readAccounts()
  const existing = accounts.find((entry) => entry.userid === uid)
  const record = {
    id: existing?.id ?? nextAccountId(accounts),
    label: String(label ?? '').trim() || existing?.label || '',
    session: token,
    userid: uid,
    phone: String(phone ?? '').trim() || existing?.phone || '',
    loggedInAt: Date.now(),
    source
  }
  const next = existing === undefined
    ? [...accounts, record]
    : accounts.map((entry) => (entry.id === record.id ? record : entry))
  writeAccounts(next)
  return record
}

/** Drop one account (and its session) from the table. */
export function removeAccount(id) {
  const key = String(id ?? '').trim().toLowerCase()
  const accounts = readAccounts()
  const next = accounts.filter((entry) => entry.id !== key)
  const removed = next.length !== accounts.length
  if (removed) writeAccounts(next)
  return removed
}

/** Rename one account; the id is what routes and cache files hang off, so it stays. */
export function renameAccount(id, label) {
  const key = String(id ?? '').trim().toLowerCase()
  const accounts = readAccounts()
  const next = accounts.map((entry) => (entry.id === key ? { ...entry, label: String(label ?? '').trim() } : entry))
  writeAccounts(next)
  return next.find((entry) => entry.id === key)
}

/**
 * Adopt the login the Loomy desktop app already has on this machine.
 *
 * Answers the stored record so the caller can report which account was picked up.
 * Throws when there is nothing to import — that is a normal outcome on a machine
 * where Loomy has never been signed in to, and the panel says so.
 *
 * `directory` is the user naming a location themselves (`/loomy import <directory>`);
 * without it the search never leaves this user's own directories. Importing is always
 * something the user asked for — nothing in this plugin adopts a desktop login on its own.
 */
export async function importDesktopAccount({ label = '', directory = '' } = {}) {
  const found = findDesktopSession(directory)
  if (found === undefined) {
    throw new Error('未找到 Loomy 桌面端的登录态（请先在 Loomy 客户端登录，或改用短信登录）')
  }
  const record = upsertAccount({
    session: found.session,
    userid: found.userid,
    phone: found.phone,
    label: String(label ?? '').trim() || 'Loomy 桌面端',
    source: 'desktop'
  })
  return { record, path: found.path }
}

/** Validate an account id the panel supplied, or throw with a usable message. */
export function assertAccountId(id) {
  const key = String(id ?? '').trim().toLowerCase()
  if (!ACCOUNT_ID_PATTERN.test(key)) {
    throw new Error(`账号 id "${key}" 不合法（需匹配 ${String(ACCOUNT_ID_PATTERN)}）`)
  }
  return key
}

/** The API host, exported so the panel can show where traffic goes. */
export const API_HOST = API_BASE_URL
