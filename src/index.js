/**
 * dsh-loomy -- Loomy (讯飞 Loomy) accounts as DeepSeek Harness model providers.
 *
 * Loomy has no API keys. An account signs in to iFlytek's CAccount service — by SMS
 * code, or by adopting the login the Loomy desktop app already has — and the `session`
 * string that comes back is the credential for both the points API and the model
 * gateway. So this plugin's job splits cleanly in two:
 *
 *   accounts/   log in, keep the session, claim the daily credit, read the catalog
 *   llm/        turn that account into one OpenAI-compatible provider route
 *
 * One provider route per account, never one shared route: the catalog and the balance are
 * both scoped to the account, and the picker groups by provider — two accounts on one
 * route would present as one account whose model list keeps changing.
 *
 * The daily credit is the reason the timers below exist. Loomy grants 5000 "每日赠送"
 * points per day, renewed by `POST /api/v1/points/first-login` — a call whose name says
 * "first login" but whose behaviour is "claim today's quota, idempotently". Without it
 * the balance stays at whatever yesterday left, so it is claimed once shortly after start
 * and again at every local midnight.
 */

import { randomUUID } from 'node:crypto'

import { readAccounts, accountOf, assertAccountId, importDesktopAccount, loginBySmsCode, logoutRemote, removeAccount, renameAccount, sendSmsCode, upsertAccount } from './account/auth.js'
import { anchorLedger, dailyGrantState, ensureDailyGrant, fetchCredits, fetchOnboardingTasks, completeOnboardingTask, grantedToday } from './account/credits.js'
import { loadCatalog, readCachedCatalog } from './account/models.js'
import { accountsWithState, clearExpired, expiredInfo, isExpired, markExpired, sessionForId } from './account/session.js'
import { GATEWAY_BASE_URL } from './core/endpoints.js'
import { formatWhen, msUntilNextMidnight } from './core/http.js'
import { LoomyAdapter } from './llm/adapter.js'
import { registerLoomyApi } from './panel/api.js'
import { registerNative } from './native.js'

export const name = 'dsh-loomy'
export const inject = ['commands', 'llm']

/** The daily-credit claim runs a little after the rest of the plugin has settled. */
const GRANT_BOOT_DELAY_MS = 12_000

/**
 * The in-flight SMS login: `{ phone, msgid, expiresAt }`.
 *
 * Kept in memory rather than on disk. An SMS code lives five minutes, and persisting a
 * half-finished login would leave a stale `msgid` for the next attempt to trip over —
 * a failure that reads as "the code was wrong" when it was really yesterday's code.
 */
let pendingLogin

/**
 * The provider route for one account.
 *
 * Kept in one place because three things depend on the exact spelling: registration,
 * the model picker's persisted selection, and the `/loomy` command's output.
 */
export function providerFor(accountId) {
  return `@loomy/dsh-loomy/${accountId}`
}

/**
 * Claim today's 5000 on every account that has not had it yet today.
 *
 * Serial rather than parallel on purpose: these are the same endpoint for different
 * sessions, and a burst of claims is the one pattern a rate limiter would notice. The
 * cost of serial is one HTTP round trip per account once a day.
 */
async function runDailyGrant(ctx, reason) {
  const outcomes = []
  for (const account of readAccounts()) {
    if (grantedToday(account.id)) {
      outcomes.push({ id: account.id, skipped: true });
      continue;
    }
    try {
      const result = await ensureDailyGrant(account.id, account.session, { reason })
      if (result.granted === true) {
        ctx.logger.info(`[loomy] ${account.id}: 每日赠送积分已刷新（${result.balance ?? 0}/${result.quota ?? 0}，${reason}）`)
      } else if (result.isAuthError === true) {
        markExpired(account.id, '领取每日积分时登录失效')
        ctx.logger.warn(`[loomy] ${account.id}: 每日赠送积分领取失败 -- 登录已失效，需要重新登录`)
      } else if (result.error !== undefined) {
        ctx.logger.warn(`[loomy] ${account.id}: 每日赠送积分领取失败 -- ${result.error}`)
      }
      outcomes.push({ id: account.id, ...result })
    } catch (error) {
      ctx.logger.warn(`[loomy] ${account.id}: 每日赠送积分领取异常 -- ${error instanceof Error ? error.message : String(error)}`)
      outcomes.push({ id: account.id, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return outcomes
}

/**
 * Backfill the permanent pool for ledgers written before it was recorded.
 *
 * The pill prints "daily left + permanent", so a ledger from 0.3.6 and earlier has no
 * `permanentBalance` and would under-report the available figure until the next claim.
 * One idempotent read per account fixes that for good; after this run the field is always
 * present, so the path is dead for anyone who has opened the panel since.
 */
async function backfillPermanentPool(ctx) {
  for (const account of readAccounts()) {
    const state = dailyGrantState(account.id);
    if (state !== undefined && typeof state.permanentBalance === 'number') continue;
    try {
      const credits = await fetchCredits(account.session);
      if (credits.ok === true) anchorLedger(account.id, credits, '回填永久积分');
    } catch (error) {
      ctx.logger.warn(`[loomy] ${account.id}: 永久积分回填失败 -- ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Format one account's balance line for the command output. */
function creditsLine(credits) {
  if (credits === undefined) return '积分：读取失败'
  const daily = typeof credits.dailyBalance === 'number' ? `${credits.dailyBalance}/${credits.dailyQuota}` : '未知'
  const permanent = typeof credits.permanentBalance === 'number' ? String(credits.permanentBalance) : '未知'
  return `每日赠送 ${daily}　长期 ${permanent}　合计 ${credits.availableBalance ?? '未知'}`
}

/**
 * `/loomy` -- the command surface.
 *
 * Deliberately small: the Settings panel is where the interactive work happens, and a
 * command that duplicates it would be a second implementation to keep in sync. What a
 * command is genuinely better at is the two things that happen before the UI is
 * trustworthy — logging in, and finding out why a model is not answering.
 */
async function executeCommand(ctx, adapters, invocation) {
  const input = String(invocation.rawInput ?? '').trim()
  const parts = input.split(/\s+/u).filter((part) => part.length > 0)
  const verb = (parts[0] ?? '').toLowerCase()

  if (verb === '' || verb === 'status') {
    const accounts = accountsWithState()
    if (accounts.length === 0) {
      return {
        kind: 'success',
        text: [
          '还没有登录任何 Loomy 账号。',
          '',
          '  /loomy login <手机号>   用短信验证码登录',
          '  /loomy import [目录]    导入 Loomy 桌面端已有的登录（默认只读本用户目录）',
          '',
          '登录也可以在「设置 → Loomy」里完成。'
        ].join('\n')
      };
    }
    const lines = []
    for (const account of accounts) {
      const adapter = adapters[account.id]
      const expired = expiredInfo(account.id)
      const state = expired === undefined ? '已登录' : `登录已失效（${formatWhen(expired.at)}）`
      lines.push(`${account.id}${account.label.length > 0 && account.label !== account.id ? `（${account.label}）` : ''}　${state}`)
      lines.push(`  路由：${providerFor(account.id)}`);
      if (account.phone.length > 0) lines.push(`  手机：${account.phone}`);
      if (expired === undefined && account.session.length > 0) {
        try {
          const credits = await fetchCredits(account.session)
          anchorLedger(account.id, credits, '状态查询')
          lines.push(`  ${creditsLine(credits)}`);
          const grant = grantedToday(account.id) ? '今日已领取' : '今日尚未领取';
          lines.push(`  每日额度：${grant}`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          lines.push(`  积分：读取失败 -- ${message}`);
          if (error?.isAuthError === true) markExpired(account.id, message);
        }
        if (adapter !== undefined) {
          try {
            adapter.invalidateCatalog()
            const catalog = await adapter.models()
            lines.push(`  模型：${catalog.length} 个（来源 ${adapter.catalogSource}）`);
          } catch (error) {
            lines.push(`  模型：读取失败 -- ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    }
    lines.push('', '命令：/loomy login <手机号>、login code <验证码>、import、logout [id]、models [id]、credits [id]、tasks [id]、claim [id]');
    return { kind: 'success', text: lines.join('\n') }
  }

  if (verb === 'login') {
    const sub = (parts[1] ?? '').toLowerCase()

    // The two-step flow keeps state in memory rather than on disk: an SMS code lives
    // for five minutes, and persisting a half-finished login would leave a stale msgid
    // for the next attempt to trip over.
    if (sub === 'code') {
      const pending = pendingLogin
      if (pending === undefined || pending.expiresAt < Date.now()) {
        pendingLogin = undefined
        return { kind: 'error', text: '没有进行中的登录（或已过期），请先运行 /loomy login <手机号>' }
      }
      try {
        const loggedIn = await loginBySmsCode({ phone: pending.phone, code: parts[2], msgid: pending.msgid, label: pending.label })
        const account = upsertAccount({
          session: loggedIn.session,
          userid: loggedIn.userid,
          phone: loggedIn.phone,
          label: loggedIn.label,
          source: 'sms'
        })
        clearExpired(account.id)
        pendingLogin = undefined
        mountAccount(ctx, adapters, account);
        await ensureDailyGrant(account.id, account.session, { reason: '登录后' })
        return {
          kind: 'success',
          text: [`登录成功：${account.id}（${account.phone}）`, `模型路由：${providerFor(account.id)}`, '', '现在可以在模型选择器里选 Loomy 了。'].join('\n')
        }
      } catch (error) {
        return { kind: 'error', text: `验证码登录失败：${error instanceof Error ? error.message : String(error)}` }
      }
    }

    const phone = parts[1] ?? ''
    if (phone.length === 0) {
      return { kind: 'error', text: '用法：/loomy login <手机号>　（或 /loomy import [目录] 导入桌面端登录）' }
    }
    try {
      const sent = await sendSmsCode(phone)
      pendingLogin = { phone: sent.phone, msgid: sent.msgid, label: '', expiresAt: Date.now() + (sent.expire * 1000) };
      return {
        kind: 'success',
        text: [`验证码已发送到 ${sent.phone}（${sent.expire} 秒内有效）。`, '', `接着运行：/loomy login code <验证码>`].join('\n')
      }
    } catch (error) {
      return { kind: 'error', text: `发送验证码失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  if (verb === 'import') {
    // An optional directory: the client's layout can differ from the default, and naming
    // it is the user's own call. Without one, only this user's own directories are read.
    const directory = parts[1] ?? ''
    try {
      const result = await importDesktopAccount({ directory })
      mountAccount(ctx, adapters, result.record);
      await ensureDailyGrant(result.record.id, result.record.session, { reason: '导入后' })
      return {
        kind: 'success',
        text: [`已导入 Loomy 桌面端登录：${result.record.id}（${result.record.phone || result.record.userid}）`, `模型路由：${providerFor(result.record.id)}`].join('\n')
      }
    } catch (error) {
      return { kind: 'error', text: `导入失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  if (verb === 'logout') {
    const target = parts[1] ?? (readAccounts()[0]?.id ?? '')
    if (target.length === 0) return { kind: 'error', text: '没有可退出的账号' }
    const account = accountOf(target)
    if (account === undefined) return { kind: 'error', text: `未找到账号 "${target}"` }
    await logoutRemote(account.session)
    removeAccount(account.id)
    adapters[account.id]?.dispose?.()
    delete adapters[account.id]
    return { kind: 'success', text: `已退出 ${account.id}` }
  }

  // The remaining verbs all answer "about one account", defaulting to the first.
  const targetId = parts[1] ?? (readAccounts()[0]?.id ?? '')
  const account = accountOf(targetId)
  if (account === undefined) {
    return { kind: 'error', text: `未找到账号 "${targetId}"（先运行 /loomy status 看看有哪些）` }
  }
  const adapter = adapters[account.id]

  if (verb === 'models') {
    if (adapter === undefined) return { kind: 'error', text: `${account.id} 的模型路由未挂载` }
    adapter.invalidateCatalog()
    try {
      const catalog = await adapter.models()
      const lines = [`${account.id}：${catalog.length} 个模型（来源 ${adapter.catalogSource}）`]
      for (const entry of catalog) {
        const flags = [
          entry.type === 'image' ? '生图' : '',
          entry.vision ? '可读图' : '',
          entry.toolCalls ? '工具' : '',
          entry.reasoning ? '推理' : ''
        ].filter((flag) => flag.length > 0).join('/')
        // A generation model cannot serve a chat turn, so it is marked rather than
        // hidden: "why is my model missing" is worse than "this one is not for chat".
        lines.push(`  ${entry.id} -- ${entry.name}${flags.length > 0 ? `（${flags}）` : ''}${entry.type === 'image' ? ' [不支持对话]' : ''}`)
      }
      return { kind: 'success', text: lines.join('\n') }
    } catch (error) {
      return { kind: 'error', text: `读取模型列表失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  if (verb === 'credits') {
    if (isExpired(account.id)) {
      return { kind: 'error', text: `${account.id} 的登录已失效，请重新登录` }
    }
    try {
      const credits = await fetchCredits(account.session)
      anchorLedger(account.id, credits, '积分查询')
      const lines = [
        `${account.id}：`, 
        `  ${creditsLine(credits)}`,
        `  今日消耗 ${credits.dailyConsumed}　周期 ${credits.dailyCycleDate}`,
        `  今日赠送：${grantedToday(account.id) ? '已领取' : '尚未领取'}`
      ]
      return { kind: 'success', text: lines.join('\n') }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (error?.isAuthError === true) markExpired(account.id, message)
      return { kind: 'error', text: `读取积分失败：${message}` }
    }
  }

  if (verb === 'claim') {
    const result = await ensureDailyGrant(account.id, account.session, { force: true, reason: '手动' })
    if (result.error !== undefined) return { kind: 'error', text: `领取失败：${result.error}` }
    return {
      kind: 'success',
      text: [`${account.id}：每日赠送 ${result.balance ?? 0}/${result.quota ?? 0}${result.granted ? '（今日额度已就绪）' : ''}`].join('\n')
    }
  }

  if (verb === 'tasks') {
    try {
      const onboarding = await fetchOnboardingTasks(account.session)
      const lines = [`${account.id}：新手任务 ${onboarding.earned}/${onboarding.total}`]
      for (const [key, done] of Object.entries(onboarding.tasks)) {
        lines.push(`  ${done ? '[x]' : '[ ]'} ${key}`)
      }
      const open = Object.entries(onboarding.tasks).filter(([, done]) => done !== true).map(([key]) => key)
      if (open.length > 0) lines.push('', `可领取：/loomy claimtask ${open[0]}`, '（任务奖励是每次账号只有一份的长期积分，不会自动领取）')
      return { kind: 'success', text: lines.join('\n') }
    } catch (error) {
      return { kind: 'error', text: `读取新手任务失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  if (verb === 'claimtask') {
    const key = parts[2] ?? ''
    if (key.length === 0) return { kind: 'error', text: '用法：/loomy claimtask <任务名>（先运行 /loomy tasks 查看）' }
    try {
      const result = await completeOnboardingTask(account.session, key)
      return {
        kind: 'success',
        text: [`${account.id}：${key} ${result.alreadyCompleted ? '此前已完成' : '已完成'}，当前永久积分 ${result.balance}`].join('\n')
      }
    } catch (error) {
      return { kind: 'error', text: `完成任务失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  return { kind: 'error', text: `未知子命令 "${verb}"。请使用 status、login、import、logout、models、credits、claim、tasks 或 claimtask。` }
}

/**
 * Register (or refresh) the provider route for one account.
 *
 * `registerAdapter` is all-or-nothing per call and throws on a duplicate route, so a
 * re-login of an already-mounted account has to drop the old registration first — which
 * is what the returned disposer is for. Called from every path that can produce an
 * account: boot, SMS login, desktop import, and the panel.
 */
export function mountAccount(ctx, adapters, account) {
  adapters[account.id]?.dispose?.()
  delete adapters[account.id]
  const provider = providerFor(account.id)
  const adapter = new LoomyAdapter(ctx, account, provider)
  const handle = ctx.llm.registerAdapter([provider], adapter)
  adapter.dispose = () => {
    try {
      handle()
    } catch {
      // already released
    }
  };
  adapters[account.id] = adapter
  ctx.logger.info(`[loomy] 已注册模型路由 ${provider}（账号 ${account.id}）`)
  return adapter
}

export function apply(ctx, config) {
  // Every load gets a short tag: the host can hold more than one instance alive across
  // reloads, and their timers then interleave in the log.
  const instance = randomUUID().slice(0, 4)
  /** @type {Record<string, LoomyAdapter>} */
  const adapters = {}

  // Mount every stored account before anything waits on the network, so the model picker
  // has routes as soon as the plugin is applied. An account whose session turns out to be
  // dead still gets a route; its requests fail with AUTH, which the panel explains.
  for (const account of readAccounts()) mountAccount(ctx, adapters, account)

  ctx.commands.register({
    definitionId: 'dsh-loomy',
    name: 'loomy',
    description: '登录并管理 Loomy 账号（每日赠送 5000 积分），把 Loomy 模型接入 DSH',
    input: { hint: '[status|login|import|logout|models|credits|claim|tasks]' },
    handler: (invocation) => executeCommand(ctx, adapters, invocation)
  })

  // Settings panel surface. Optional: a composition without an HTTP carrier (headless
  // runs) keeps the provider routes and the command.
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(
      () => registerLoomyApi(webCtx, {
        adapters,
        mountAccount: (account) => mountAccount(ctx, adapters, account),
        unmountAccount: (id) => {
          adapters[id]?.dispose?.()
          delete adapters[id]
        },
        runDailyGrant: (reason) => runDailyGrant(ctx, reason)
      }),
      'dsh-loomy: /loomy HTTP routes'
    )
  })

  // dsh-go 手机 App 的原生界面（输入框胶囊、状态条、积分面板）；没有桥接的主机上这里不执行。
  ctx.inject(['dshGo'], (goCtx) => {
    registerNative(goCtx, {
      adapters,
      mountAccount: (account) => mountAccount(ctx, adapters, account),
    })
  })

  // Boot: claim the day's credits, and point a fresh install at the ways in.
  //
  // Nothing is imported here on purpose. Adopting a desktop login is a decision, and the
  // desktop client parks its session under C:\Users\Public\Loomy — a directory shared by
  // every local user — so a silent import on first start is how a plugin ends up holding
  // someone else's account. `/loomy import` and the panel button do the same work, on
  // request, for this user's own directories.
  const bootTimer = setTimeout(() => {
    void (async () => {
      // The daily claim, which is the whole point of the timer.
      await runDailyGrant(ctx, '启动')
      // Older ledgers predate the permanent pool; fill it in once.
      await backfillPermanentPool(ctx)
    })().catch((error) => {
      ctx.logger.warn(`[loomy] 启动初始化失败 -- ${error instanceof Error ? error.message : String(error)}`);
    })
  }, GRANT_BOOT_DELAY_MS)
  bootTimer.unref?.()

  // Daily claim at local midnight. The endpoint is idempotent per day, so a missed run
  // costs nothing: the next one simply claims the day that is now current.
  let midnightTimer
  const scheduleMidnight = () => {
    midnightTimer = setTimeout(() => {
      void runDailyGrant(ctx, '午夜').catch(() => {})
      scheduleMidnight()
    }, msUntilNextMidnight())
    midnightTimer.unref?.()
  };
  scheduleMidnight()

  ctx.logger.info(`[loomy] 已注册 ${Object.keys(adapters).length} 个模型路由；网关 ${GATEWAY_BASE_URL}（实例 ${instance}）`)
  if (Object.keys(adapters).length === 0) {
    ctx.logger.info('[loomy] 还没有账号：运行 /loomy import 导入本机 Loomy 桌面端登录，或 /loomy login <手机号> 短信登录')
  }

  ctx.effect(() => () => {
    ctx.logger.info(`[loomy] 定时器全部撤销（实例 ${instance}）`)
    clearTimeout(bootTimer)
    clearTimeout(midnightTimer)
  }, 'dsh-loomy: daily credit timers')
}
