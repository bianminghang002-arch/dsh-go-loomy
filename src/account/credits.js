/**
 * Points: the balance, the daily 5000 renewal, and the grant ledger.
 *
 * Loomy's metering splits the balance into two pots, and which pot a call spends from
 * is decided server-side:
 *
 *   每日赠送 (daily)      5000 every day, reset by a `first-login` call, spends first
 *   长期 / 永久 (permanent)  registration reward, onboarding tasks, redemption codes
 *
 * The important discovery is what actually renews the daily pot: it is
 * `POST /api/v1/points/first-login`, which despite its name is a per-day idempotent
 * "claim today's daily quota" call. It answers `{ alreadyProcessed: true }` on every
 * repeat within the same `dailyCycleDate` and `dailyQuota: 5000` with a full
 * `dailyBalance`. That is why this module claims it at startup and again at each local
 * midnight: the claim is the only thing that keeps 5000 available every day, and it
 * costs nothing to repeat.
 *
 * Onboarding tasks are a separate one-time pool (10000 available per account, keys
 * listed below) and are claimed only when the user asks, never automatically — taking
 * them unasked would spend a resource the user might want to hand out deliberately.
 */

import { API_BASE_URL, CLIENT_VERSION, PURPOSE_CHAT_MESSAGE } from '../core/endpoints.js'
import { requestJson, unwrap, responseData, readString, localDayKey, AUTH_ERROR_CODES } from '../core/http.js'
import { appendFileSync, statSync } from 'node:fs'
import { pluginFile, readJson, writeJson } from '../core/paths.js'

const GRANT_FILE = 'daily-grant.json'

/** Header set for the points/business API: this one authenticates with `token` alone. */
function pointsHeaders(session) {
  return {
    token: session,
    Accept: 'application/json',
    'loomy-version': CLIENT_VERSION,
    'X-Loomy-Request-Purpose': PURPOSE_CHAT_MESSAGE
  }
}

async function get(session, path, label) {
  const { status, json } = await requestJson('GET', `${API_BASE_URL}${path}`, pointsHeaders(session), {
    timeoutMs: 30_000
  })
  if (status !== 200) {
    const error = new Error(`${label}：HTTP ${status}`)
    error.status = status
    error.isAuthError = status === 401 || status === 403
    throw error
  }
  return unwrap(json, label)
}

async function post(session, path, body, label) {
  const { status, json } = await requestJson('POST', `${API_BASE_URL}${path}`, {
    ...pointsHeaders(session),
    'Content-Type': 'application/json'
  }, { body: JSON.stringify(body ?? {}), timeoutMs: 30_000 })
  if (status !== 200) {
    const error = new Error(`${label}：HTTP ${status}`)
    error.status = status
    error.isAuthError = status === 401 || status === 403
    throw error
  }
  return unwrap(json, label)
}

const finite = (value, fallback = 0) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)

/**
 * The account's balances, from the first-login claim.
 *
 * This is the one call that returns all four numbers at once (daily, permanent,
 * current, quota) plus today's consumption, so it doubles as the balance read. It is
 * idempotent, which is what makes it safe to call on every panel refresh.
 */
export async function fetchCredits(session) {
  const json = await post(session, '/api/v1/points/first-login', {}, '读取积分')
  const data = responseData(json) ?? {}
  return {
    ok: true,
    alreadyProcessed: data.alreadyProcessed === true,
    balance: finite(data.currentBalance),
    permanentBalance: finite(data.permanentBalance),
    dailyBalance: finite(data.dailyBalance),
    dailyQuota: finite(data.dailyQuota),
    dailyConsumed: finite(data.dailyConsumed),
    dailyCycleDate: typeof data.dailyCycleDate === 'string' ? data.dailyCycleDate : localDayKey(),
    availableBalance: finite(data.currentBalance) + finite(data.dailyBalance),
    inviteCode: Array.isArray(data.invitationCodes) && data.invitationCodes.length > 0
      ? String(data.invitationCodes[0]?.inviteCode ?? '')
      : ''
  }
}

/** Ledger entries; `direction` is `credit` or `debit`, `granularity` optional. */
export async function queryRecords(session, { pageNo = 1, pageSize = 20, direction = 'credit', granularity } = {}) {
  const params = new URLSearchParams({
    pageNo: String(Math.max(1, pageNo)),
    pageSize: String(Math.min(100, Math.max(1, pageSize))),
    direction: direction === 'debit' ? 'debit' : 'credit'
  })
  if (typeof granularity === 'string' && granularity.length > 0) params.set('granularity', granularity)
  const json = await get(session, `/api/v2/points/records?${params.toString()}`, '查询积分记录')
  const data = responseData(json) ?? {}
  return {
    balance: finite(data.balance),
    dailyBalance: finite(data.dailyBalance),
    pageNo: finite(data.pageNo, 1),
    pageSize: finite(data.pageSize, 20),
    total: finite(data.total),
    list: Array.isArray(data.list) ? data.list.map(normalizeRecord) : []
  }
}

function normalizeRecord(entry) {
  return {
    ledgerId: readString(entry, 'ledgerId'),
    description: readString(entry, 'description'),
    direction: readString(entry, 'direction'),
    points: finite(entry?.points ?? entry?.pointsActual),
    source: readString(entry, 'source'),
    createdAt: finite(entry?.createdAt)
  }
}

/**
 * Claim today's daily grant — the call that keeps 每日赠送 at 5000.
 *
 * "Granted" means the account now has today's daily pot available, which is what the
 * caller acts on. It is deliberately **not** "the balance equals the quota": any chat
 * turn spends a few points, so a strict equality check reported "领不到" all day on an
 * account that had in fact received its full 5000. A daily balance above zero after the
 * claim is the honest signal, and `available` reports the exact number beside it.
 *
 * Never throws: a claim that is already done, or one the server declines, is a normal
 * outcome the ledger records. The caller decides whether that is worth surfacing.
 */
export async function claimDailyGrant(session) {
  try {
    const credits = await fetchCredits(session)
    return {
      granted: credits.dailyBalance > 0 && credits.dailyQuota > 0,
      available: credits.dailyBalance,
      alreadyProcessed: credits.alreadyProcessed,
      ...credits
    }
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : ''
    if (AUTH_ERROR_CODES.has(code)) {
      return { granted: false, error: '登录已失效', isAuthError: true, code }
    }
    return { granted: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/* ── per-account grant ledger ──────────────────────────────────────────────── */

/** `{ [accountId]: { day, at, granted, balance, quota, reason } }`. */
function readGrantLedger() {
  const parsed = readJson(GRANT_FILE)
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {}
}

function writeGrantLedger(ledger) {
  writeJson(GRANT_FILE, ledger, { mode: 0o600, pretty: true })
}

/** The last recorded grant attempt for one account. */
export function dailyGrantState(accountId) {
  const key = String(accountId ?? '').trim().toLowerCase()
  return readGrantLedger()[key]
}

/** Whether the daily grant for this account has been claimed in the current local day. */
export function grantedToday(accountId, now = new Date()) {
  const state = dailyGrantState(accountId)
  return state !== undefined && state.day === localDayKey(now)
}

/**
 * Claim and remember, once per local day unless `force` is set.
 *
 * The server is authoritative about whether a claim still counts; this ledger only
 * remembers the outcome so a restart does not re-ask, and so the panel can say when it
 * last ran. `force` exists for the panel's manual button.
 */
export async function ensureDailyGrant(accountId, session, { force = false, reason = '启动' } = {}) {
  const key = String(accountId ?? '').trim().toLowerCase()
  if (!force && grantedToday(key)) {
    const state = dailyGrantState(key)
    return { skipped: true, day: state.day, ...state }
  }
  const outcome = await claimDailyGrant(session)
  const ledger = readGrantLedger()
  const record = {
    day: localDayKey(),
    at: Date.now(),
    reason,
    granted: outcome.granted === true,
    // The daily pot and the permanent pool are separate accounts on the server; the
    // ledger carries both so the pill can print "daily left + permanent" as one
    // available figure without a network round trip.
    balance: outcome.dailyBalance,
    quota: outcome.dailyQuota,
    permanentBalance: finite(outcome.permanentBalance),
    ...(outcome.error === undefined ? {} : { error: outcome.error })
  }
  ledger[key] = record
  try {
    writeGrantLedger(ledger)
  } catch {
    // bookkeeping only — never let it break the claim path
  }
  // A claim that reached the server re-read the remaining daily pot, so it is also the
  // sync point for the spend file below: forget what was recorded since the last claim
  // and let the projection restart from the number the server just confirmed. Any drift
  // (a turn billed outside this process, an onboarding task) self-corrects here. A
  // failed claim leaves both files untouched — the server state is unknown.
  if (outcome.error === undefined) resetAccountUsage(key)
  return { ...outcome, ...record, skipped: false }
}

/* ── chat spend accounting ─────────────────────────────────────────────────── */

const USAGE_FILE = 'usage.json'

/**
 * What chat has cost, per local day and account:
 * `{ version: 1, byDay: { 'YYYY-MM-DD': { [accountId]: points } } }`.
 *
 * The grant ledger above freezes the daily pot at claim time, and the only place a
 * turn's cost is reported is the gateway's final usage frame (`points_consumed`) —
 * which the adapter records here as the frame arrives. `/state` then projects the
 * claim's balance minus this file's spend for the claim's day, so the composer pill
 * moves while the user chats instead of sticking at the claim-time 5000.
 *
 * Nothing else writes this file: the server's own `dailyConsumed` stays authoritative
 * and every claim (boot, midnight, panel button) re-syncs the projection.
 */
function readUsageByDay() {
  const parsed = readJson(USAGE_FILE)
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
  const byDay = parsed.byDay
  return typeof byDay === 'object' && byDay !== null && !Array.isArray(byDay) ? byDay : {}
}

function usageKey(accountId) {
  return String(accountId ?? '').trim().toLowerCase()
}

/** Points this account has spent from chat on `day` (0 when nothing was recorded). */
export function consumedOnDay(accountId, day = localDayKey()) {
  const bucket = readUsageByDay()[day]
  const value = typeof bucket === 'object' && bucket !== null ? bucket[usageKey(accountId)] : undefined
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

/** Add one turn's cost. Bookkeeping only: never throws, never blocks the chat path. */
export function recordPointsSpent(accountId, points, day = localDayKey()) {
  const key = usageKey(accountId)
  const cost = Number(points)
  if (key.length === 0 || !Number.isFinite(cost) || cost <= 0) return
  try {
    const byDay = readUsageByDay()
    const bucket = typeof byDay[day] === 'object' && byDay[day] !== null ? byDay[day] : {}
    const known = typeof bucket[key] === 'number' && Number.isFinite(bucket[key]) ? bucket[key] : 0
    bucket[key] = Math.round(known + cost)
    byDay[day] = bucket
    // Only the claim's day is ever read, so trimming old days is hygiene, not
    // correctness — the file stays a few hundred bytes for the life of the install.
    const days = Object.keys(byDay).sort()
    while (days.length > 8) delete byDay[days.shift()]
    writeJson(USAGE_FILE, { version: 1, byDay }, { mode: 0o600 })
  } catch {
    // bookkeeping only — a failed write must never break the chat path
  }
}

/** Forget this account's recorded spend; a claim calls this when it re-syncs the pot. */
/** Debug beacon sink: one line per client report, capped, readable without devtools. */
export function appendClientLog(line) {
  try {
    const sink = pluginFile('client-log.txt')
    let oversized = false
    try {
      oversized = statSync(sink).size > 200000
    } catch {}
    if (oversized) return
    appendFileSync(sink, `${new Date().toISOString()} ${line}
`, { mode: 0o600 })
  } catch {}
}

export function resetAccountUsage(accountId) {
  const key = usageKey(accountId)
  if (key.length === 0) return
  try {
    const byDay = readUsageByDay()
    let changed = false
    for (const day of Object.keys(byDay)) {
      const bucket = byDay[day]
      if (typeof bucket === 'object' && bucket !== null && key in bucket) {
        delete bucket[key]
        if (Object.keys(bucket).length === 0) delete byDay[day]
        changed = true
      }
    }
    if (changed) writeJson(USAGE_FILE, { version: 1, byDay }, { mode: 0o600 })
  } catch {
    // bookkeeping only
  }
}

/**
 * Re-anchor the ledger from a live `fetchCredits` answer.
 *
 * The claim path above runs a few times a day; this is the manual sync: the panel's
 * refresh button (and the `/loomy credits` command) just read the server, and writing
 * what it answered makes the pill's projection agree immediately instead of waiting
 * for the next claim to discover the drift. `fetchCredits` is the same idempotent
 * endpoint the claim uses, so a re-anchor never double-grants.
 */
export function anchorLedger(accountId, credits, reason = '刷新') {
  const key = String(accountId ?? '').trim().toLowerCase()
  if (key.length === 0 || credits?.ok !== true) return
  try {
    const ledger = readGrantLedger()
    ledger[key] = {
      // The local day key, not the server's `dailyCycleDate`: both are `YYYY-MM-DD`,
      // but they can disagree for minutes around midnight (different clocks roll at
      // different moments), and every ledger consumer here — `grantedToday`, the
      // projection's day match — compares against the local key. The ledger is a
      // local book about when this process last synced, so it keeps local days.
      day: localDayKey(),
      at: Date.now(),
      reason,
      granted: credits.dailyBalance > 0 && credits.dailyQuota > 0,
      balance: finite(credits.dailyBalance),
      quota: finite(credits.dailyQuota),
      permanentBalance: finite(credits.permanentBalance)
    }
    writeGrantLedger(ledger)
    // The anchored balance already includes everything spent so far today — the
    // server counted it — so recorded spend before this moment must not subtract
    // twice. Same contract as the claim path above.
    resetAccountUsage(key)
  } catch {
    // bookkeeping only
  }
}

/**
 * The one-time onboarding pool (`10000` points per account, 8 keys).
 *
 * Kept as data rather than fetched, because the key list is what the completion call
 * needs and the server's `tasks` map is the source of which are still open.
 */
export const ONBOARDING_TASKS = Object.freeze({
  first_message: 500,
  pick_skill: 1000,
  generate_ppt: 1500,
  set_schedule: 1000,
  install_skill: 1500,
  configure_remote: 1000,
  create_soul: 1500,
  share_soul: 2000
})

/** Which onboarding tasks are still open on this account. */
export async function fetchOnboardingTasks(session) {
  const json = await get(session, '/api/v1/onboarding/tasks', '读取新手任务')
  const data = responseData(json) ?? {}
  const raw = typeof data.tasks === 'object' && data.tasks !== null ? data.tasks : {}
  const tasks = {}
  for (const key of Object.keys(ONBOARDING_TASKS)) tasks[key] = raw[key] === true
  return {
    tasks,
    earned: finite(data.earned),
    total: finite(data.total, Object.values(ONBOARDING_TASKS).reduce((sum, value) => sum + value, 0))
  }
}

/** Mark one onboarding task complete; the server decides whether it pays out. */
export async function completeOnboardingTask(session, key) {
  const normalized = String(key ?? '').trim()
  if (!(normalized in ONBOARDING_TASKS)) throw new Error(`未知的新手任务 "${normalized}"`)
  const json = await post(session, '/api/v1/onboarding/tasks/complete', { key: normalized }, '完成新手任务')
  const data = responseData(json) ?? {}
  return {
    alreadyCompleted: data.alreadyCompleted === true,
    balance: finite(data.balance)
  }
}
