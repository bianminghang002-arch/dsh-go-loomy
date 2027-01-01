/**
 * dsh-go 原生半边：输入框上方胶囊、状态条，以及「Loomy 积分」原生面板。
 *
 * 数据来自本机 Loomy 登录态（accounts.json / daily-grant.json）：
 * 不联网的投影直接上屏；面板打开、状态条定时和手动刷新会调用
 * fetchCredits（POST points/first-login，按天幂等，同时回填账本）。
 *
 * 手机号登录复用插件自己的 sendSmsCode / loginBySmsCode：App 支持原生
 * prompt 时弹出表单；不支持时退回到往输入框插入 `/loomy login ` 命令。
 */

import { loginBySmsCode, logoutRemote, readAccounts, removeAccount, sendSmsCode, upsertAccount } from './account/auth.js'
import { anchorLedger, consumedOnDay, dailyGrantState, ensureDailyGrant, fetchCredits, grantedToday } from './account/credits.js'
import { readCachedCatalog } from './account/models.js'
import { accountsWithState, clearExpired, isAuthFailure, markExpired } from './account/session.js'
import { localDayKey } from './core/http.js'

const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
const fmt = (value) => Math.round(num(value)).toLocaleString('en-US')
const clip = (text, max) => (text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text)
const isZh = (source) => !String(source?.locale ?? 'zh').toLowerCase().startsWith('en')
const errorText = (error) => (error instanceof Error ? error.message : String(error))
const maskPhone = (phone) => {
  const text = String(phone ?? '')
  return /^1\d{10}$/u.test(text) ? `${text.slice(0, 3)}****${text.slice(7)}` : (text || '—')
}

/** 账本里的最后一次领取，减去今天聊天/面板已记录的消耗，和网页版胶囊同一口径。 */
function ledgerOf(accountId) {
  const day = localDayKey()
  const grant = dailyGrantState(accountId)
  const quota = num(grant?.quota)
  let remaining = num(grant?.balance)
  if (grant?.day === day) remaining = Math.max(0, remaining - Math.min(consumedOnDay(accountId, day), remaining))
  const permanent = num(grant?.permanentBalance)
  return { has: grant !== undefined, day, quota, remaining, permanent, available: remaining + permanent }
}

export function registerNative(ctx, { adapters, mountAccount }) {
  /** 正在进行的短信登录：{ phone, msgid, expiresAt }。 */
  let pending
  /** 「退出账号」的二次确认：当前待确认的账号 id，8 秒过期。 */
  let logoutArmed = ''
  /** 上一次 view() 报告的是否支持 prompt 表单。 */
  let promptSupported = true
  /** 状态条的最新订阅（同一个桥下同一时刻只有一个有效）。 */
  let stripEmit
  let stripLocale = 'zh'
  /** 最近一次联网刷新积分的时间，只用于面板脚注。 */
  let lastRefreshAt = 0
  /** 每个账号服务端权威的「今日已消耗」：从 fetchCredits 读回，刷新后缓存。 */
  const serverConsumed = new Map()
  /** 面板 data 闭包注册的即时推送；动作（刷新/领取/登录）完成后立即调用。 */
  let pushPanelNow = () => {}

  /**
   * 「今日消耗」的取数：优先用刷新时读回的服务端权威值；
   * 还没联网刷新过时退回本机账本（此时账单尚未被 anchorLedger 重置）。
   */
  function serverConsumedValue(accountId) {
    if (serverConsumed.has(accountId)) return serverConsumed.get(accountId)
    return consumedOnDay(accountId)
  }

  async function refreshAll(reason) {
    for (const account of readAccounts()) {
      try {
        const credits = await fetchCredits(account.session)
        anchorLedger(account.id, credits, reason)
        // 服务端返回的 dailyConsumed 是权威值；本机账本会被 anchorLedger 重置，
        // 面板的「今日消耗」必须优先读服务端，否则刷新后会一直显示 0。
        serverConsumed.set(account.id, num(credits.dailyConsumed))
        clearExpired(account.id)
      } catch (error) {
        if (isAuthFailure(error)) markExpired(account.id, errorText(error))
      }
    }
    lastRefreshAt = Date.now()
  }

  function pushStrip() {
    if (typeof stripEmit !== 'function') return
    const zh = !String(stripLocale).toLowerCase().startsWith('en')
    const accounts = accountsWithState()
    if (accounts.length === 0) {
      stripEmit({ text: clip(zh ? 'Loomy 未登录' : 'Loomy signed out', 24), tone: 'warn' })
      return
    }
    const active = accounts.filter((account) => num(account.expiredAt) === 0)
    if (active.length === 0) {
      stripEmit({ text: clip(zh ? 'Loomy 登录已失效' : 'Loomy sign-in expired', 24), tone: 'bad' })
      return
    }
    const ledgers = active.map((account) => ledgerOf(account.id))
    if (!ledgers.some((ledger) => ledger.has)) {
      stripEmit({ text: clip(zh ? 'Loomy 已登录' : 'Loomy signed in', 24), tone: 'good' })
      return
    }
    const total = ledgers.filter((ledger) => ledger.has).reduce((sum, ledger) => sum + ledger.available, 0)
    const text = zh ? `Loomy 剩余 ${fmt(total)} 积分` : `Loomy ${fmt(total)} left`
    stripEmit({ text: clip(text, 24), tone: total <= 0 ? 'warn' : 'good' })
  }

  function snapshot(zh) {
    const accounts = accountsWithState()
    const rows = accounts.map((account) => {
      const info = ledgerOf(account.id)
      const cached = readCachedCatalog(account.id)
      const models = Array.isArray(cached?.entries) ? cached.entries.length : 0
      const expired = num(account.expiredAt) > 0
      const name = clip(account.label || account.phone || account.id, 18)
      return { id: account.id, name, expired, models, ...info }
    })
    const active = rows.filter((row) => !row.expired)
    const readRows = active.filter((row) => row.has)
    const total = readRows.length > 0 ? readRows.reduce((sum, row) => sum + row.available, 0) : null
    const expiredCount = rows.filter((row) => row.expired).length
    const primary = rows[0]

    const availableText = rows.length === 0 || total === null ? '—' : fmt(total)
    const availableTone = rows.length === 0 || total === null ? 'warn' : total <= 0 ? 'bad' : 'good'
    const availableCaption = rows.length === 0
      ? (zh ? '还没有登录 Loomy 账号' : 'No Loomy account yet')
      : total === null
        ? (zh ? '积分未读过，点「刷新积分」' : 'Not read yet — tap refresh')
        : expiredCount > 0
          ? (zh ? `${rows.length} 个账号，${expiredCount} 个登录失效` : `${rows.length} accounts, ${expiredCount} expired`)
          : (zh ? `${rows.length} 个账号合计` : `${rows.length} accounts`)

    const headItems = []
    if (rows.length === 0) {
      headItems.push([zh ? '账号' : 'Account', zh ? '未登录' : 'Not signed in'])
    } else {
      headItems.push([zh ? '账号' : 'Account', zh ? `${rows.length} 个` : String(rows.length)])
      headItems.push([zh ? '当前账号' : 'Account', primary.name])
      headItems.push([zh ? '状态' : 'Status', primary.expired ? (zh ? '登录已失效' : 'expired') : (zh ? '已登录' : 'signed in')])
      headItems.push([zh ? '每日额度' : 'Daily', primary.has ? `${fmt(primary.remaining)}/${fmt(primary.quota)}` : '—'])
      headItems.push([zh ? '永久积分' : 'Permanent', primary.has ? fmt(primary.permanent) : '—'])
      headItems.push([zh ? '今日消耗' : 'Spent today', `${fmt(serverConsumedValue(primary.id))} ${zh ? '积分' : 'credits'}`])
      headItems.push([zh ? '今日赠送' : 'Daily grant', grantedToday(primary.id) ? (zh ? '已领取' : 'granted') : (zh ? '未领取' : 'pending')])
    }
    if (pending !== undefined) {
      headItems.push([zh ? '短信验证码' : 'SMS code', zh ? `已发到 ${maskPhone(pending.phone)}` : maskPhone(pending.phone)])
    }

    const accountItems = rows.map((row) => ({
      title: row.name,
      subtitle: row.expired
        ? (zh ? '登录已失效，重新登录' : 'Sign-in expired — sign in again')
        : row.has
          ? `${zh ? '每日' : 'Daily'} ${fmt(row.remaining)}/${fmt(row.quota)} · ${zh ? '永久' : 'Permanent'} ${fmt(row.permanent)}`
          : (zh ? '积分未读过' : 'credits not read'),
      trailing: row.models > 0 ? `${row.models} ${zh ? '模型' : 'models'}` : (row.expired ? (zh ? '失效' : 'expired') : '—'),
      tone: row.expired ? 'bad' : 'good',
    }))

    const primaryActions = rows.length === 0
      ? [{ label: zh ? '手机号登录' : 'Phone sign-in', action: 'login-phone', style: 'primary' }]
      : [
          { label: zh ? '刷新积分' : 'Refresh', action: 'refresh', style: 'primary' },
          { label: zh ? '领取今日积分' : 'Claim today', action: 'claim' },
        ]
    const secondaryActions = []
    if (rows.length > 0) secondaryActions.push({ label: zh ? '添加账号' : 'Add account', action: 'login-phone' })
    if (pending !== undefined) secondaryActions.push({ label: zh ? '填验证码' : 'Enter code', action: 'login-code' })
    if (rows.length > 0) secondaryActions.push({ label: zh ? '退出账号' : 'Sign out', action: 'logout' })

    const stamp = lastRefreshAt > 0 ? new Date(lastRefreshAt).toLocaleTimeString('zh-CN', { hour12: false }) : '—'
    const note = rows.length === 0
      ? (zh ? '还没登录 Loomy。点「手机号登录」输入 11 位手机号和短信验证码。' : 'Not signed in yet. Tap "Phone sign-in" and enter your number and SMS code.')
      : (zh ? `数据来自本机 Loomy 登录态 · ${stamp} 更新` : `From local Loomy session · ${stamp}`)

    return {
      availableText,
      availableTone,
      availableCaption,
      headItems,
      accountItems,
      primaryActions,
      secondaryActions,
      note,
      noteTone: rows.length === 0 || expiredCount > 0 ? 'warn' : 'info',
    }
  }

  ctx.dshGo.on('loomy-open', (scope, event) => {
    const zh = isZh(event)
    const count = readAccounts().length
    return {
      open: 'panel:loomy-main',
      toast: clip(count > 0 ? (zh ? `Loomy 已登录 ${count} 个账号` : `${count} Loomy accounts`) : (zh ? '点「手机号登录」登录 Loomy' : 'Tap "Phone sign-in"'), 40),
    }
  })

  ctx.dshGo.panel('loomy-main', {
    view: (scope, caps) => {
      const zh = isZh(caps)
      promptSupported = (caps?.features ?? []).includes('prompt')
      return {
        type: 'stack',
        title: zh ? 'Loomy 积分' : 'Loomy credits',
        children: [
          {
            type: 'metric',
            label: zh ? '可用积分' : 'Credits left',
            value: { $: 'data.availableText' },
            tone: { $: 'data.availableTone' },
            caption: { $: 'data.availableCaption' },
          },
          { type: 'keyValue', items: { $: 'data.headItems' } },
          { type: 'list', items: { $: 'data.accountItems' } },
          { type: 'actions', items: { $: 'data.primaryActions' } },
          { type: 'actions', items: { $: 'data.secondaryActions' } },
          { type: 'callout', text: { $: 'data.note' }, tone: { $: 'data.noteTone' } },
          {
            type: 'callout',
            text: zh
              ? '登录/退出也可在网页版「设置 → Loomy」里做；手机号登录需要接收短信验证码。'
              : 'Sign-in is also available in the web app: Settings → Loomy.',
            tone: 'info',
          },
        ],
      }
    },
    data: (scope, emit, caps) => {
      const zh = isZh(caps)
      let stopped = false
      let last = ''
      const push = () => {
        if (stopped) return
        const next = snapshot(zh)
        const asJson = JSON.stringify(next)
        if (asJson === last) return
        last = asJson
        emit(next)
      }
      pushPanelNow = push
      push()
      void refreshAll('原生面板').then(push, () => {})
      const timer = setInterval(push, 5000)
      const netTimer = setInterval(() => { void refreshAll('原生面板').then(push, () => {}) }, 60_000)
      return () => {
        stopped = true
        clearInterval(timer)
        clearInterval(netTimer)
        pushPanelNow = () => {}
      }
    },
    actions: {
      refresh: async (scope, event) => {
        const zh = isZh(event)
        await refreshAll('手动刷新')
        pushStrip()
        pushPanelNow()
        return { refresh: true, toast: clip(zh ? 'Loomy 积分已刷新' : 'Refreshed', 40) }
      },
      claim: async (scope, event) => {
        const zh = isZh(event)
        const account = readAccounts()[0]
        if (account === undefined) return { toast: clip(zh ? '还没登录 Loomy 账号' : 'Not signed in', 40) }
        try {
          const result = await ensureDailyGrant(account.id, account.session, { force: true, reason: '手动' })
          pushStrip()
          pushPanelNow()
          if (result.error !== undefined) return { refresh: true, toast: clip(zh ? `领取失败：${errorText(result.error)}` : 'Claim failed', 40) }
          return {
            refresh: true,
            toast: clip(zh ? `今日积分已就绪 ${fmt(num(result.balance))}/${fmt(num(result.quota))}` : 'Daily credits ready', 40),
          }
        } catch (error) {
          return { refresh: true, toast: clip(zh ? `领取失败：${errorText(error)}` : 'Claim failed', 40) }
        }
      },
      'login-phone': async (scope, event) => {
        const zh = isZh(event)
        const value = event?.value
        if (value !== undefined && typeof value === 'object' && 'submitted' in value) {
          if (value.submitted !== true) return { toast: clip(zh ? '已取消登录' : 'Cancelled', 40) }
          const phone = String(value.values?.phone ?? '').trim()
          try {
            const sent = await sendSmsCode(phone)
            pending = { phone: sent.phone, msgid: sent.msgid, expiresAt: Date.now() + sent.expire * 1000 }
            pushStrip()
            pushPanelNow()
            return { refresh: true, toast: clip(zh ? `验证码已发到 ${maskPhone(sent.phone)}，点「填验证码」` : 'Code sent — tap "Enter code"', 40) }
          } catch (error) {
            return { toast: clip(zh ? `发送失败：${errorText(error)}` : 'Send failed', 40) }
          }
        }
        if (promptSupported === false) {
          return { insert: '/loomy login ', toast: clip(zh ? '在输入框里补上手机号再发送' : 'Type your phone in the input and send', 40) }
        }
        return {
          type: 'prompt',
          action: 'login-phone',
          title: zh ? 'Loomy 手机号登录' : 'Loomy phone sign-in',
          description: zh ? '输入 11 位大陆手机号，接收短信验证码' : 'Enter your 11-digit mainland phone number',
          submitLabel: zh ? '发送验证码' : 'Send code',
          fields: [
            {
              name: 'phone',
              type: 'text',
              label: zh ? '手机号' : 'Phone',
              placeholder: zh ? '11 位大陆手机号' : '11-digit phone',
              maxLength: 11,
              required: true,
            },
          ],
        }
      },
      'login-code': async (scope, event) => {
        const zh = isZh(event)
        if (pending === undefined || pending.expiresAt < Date.now()) {
          pending = undefined
          return { toast: clip(zh ? '先点「手机号登录」获取验证码' : 'Send a code first', 40) }
        }
        const value = event?.value
        if (value !== undefined && typeof value === 'object' && 'submitted' in value) {
          if (value.submitted !== true) return { toast: clip(zh ? '已取消登录' : 'Cancelled', 40) }
          const code = String(value.values?.code ?? '').trim()
          try {
            const loggedIn = await loginBySmsCode({ phone: pending.phone, code, msgid: pending.msgid })
            const account = upsertAccount({
              session: loggedIn.session,
              userid: loggedIn.userid,
              phone: loggedIn.phone,
              label: loggedIn.label,
              source: 'sms'
            })
            pending = undefined
            clearExpired(account.id)
            mountAccount(account)
            await ensureDailyGrant(account.id, account.session, { reason: '登录后' })
            pushStrip()
            pushPanelNow()
            return { refresh: true, toast: clip(zh ? `Loomy 登录成功：${maskPhone(account.phone)}` : 'Loomy signed in', 40) }
          } catch (error) {
            return { toast: clip(zh ? `登录失败：${errorText(error)}` : 'Sign-in failed', 40) }
          }
        }
        if (promptSupported === false) {
          return { insert: '/loomy login code ', toast: clip(zh ? '在输入框里补上验证码再发送' : 'Type the SMS code in the input and send', 40) }
        }
        return {
          type: 'prompt',
          action: 'login-code',
          title: zh ? '输入短信验证码' : 'Enter SMS code',
          description: zh ? `验证码已发送到 ${maskPhone(pending.phone)}` : `Code sent to ${maskPhone(pending.phone)}`,
          submitLabel: zh ? '登录' : 'Sign in',
          fields: [
            {
              name: 'code',
              type: 'text',
              label: zh ? '验证码' : 'Code',
              placeholder: zh ? '短信验证码' : 'SMS code',
              maxLength: 8,
              required: true,
            },
          ],
        }
      },
      logout: async (scope, event) => {
        const zh = isZh(event)
        const account = readAccounts()[0]
        if (account === undefined) return { toast: clip(zh ? '没有可退出的账号' : 'No account', 40) }
        if (logoutArmed !== account.id) {
          logoutArmed = account.id
          setTimeout(() => { if (logoutArmed === account.id) logoutArmed = '' }, 8000)
          return { toast: clip(zh ? '再点一次「退出账号」确认' : 'Tap again to confirm', 40) }
        }
        logoutArmed = ''
        try { await logoutRemote(account.session) } catch {}
        removeAccount(account.id)
        adapters[account.id]?.dispose?.()
        delete adapters[account.id]
        pushStrip()
        return { refresh: true, toast: clip(zh ? `已退出 ${maskPhone(account.phone) || account.id}` : 'Signed out', 40) }
      },
    },
  })

  ctx.dshGo.strip('loomy-state', (scope, emit, caps) => {
    stripEmit = emit
    stripLocale = String(caps?.locale ?? 'zh')
    pushStrip()
    const timer = setInterval(pushStrip, 30_000)
    const netTimer = setInterval(() => { void refreshAll('状态条').then(pushStrip, () => {}) }, 5 * 60_000)
    return () => {
      clearInterval(timer)
      clearInterval(netTimer)
      if (stripEmit === emit) stripEmit = undefined
    }
  })
}
