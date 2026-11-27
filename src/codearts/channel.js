/**
 * channel.js — CodeArts 作为账号渠道接进 DSH。
 *
 * 与 vendor/channel-pack 里那七个渠道并列，但单独挂载：pack.js 是 7.7 万行打包产物，
 * 在里面插分支要动它的账号池、RPC 调度和产品定义，风险远大于收益。这里只做三件事：
 *   1. 一条 `codearts` 路由的 LlmAdapter（聊天走 codearts.js 的已签名传输）；
 *   2. 面板要用的状态：套餐/积分、签到、模型目录、测试出字；
 *   3. 凭据读取与到期刷新（refresh_token 一次性，写回紧跟换令牌）。
 */
import { mkdirSync, writeFileSync, statSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  chat, listModels as fetchCodeArtsModels, isExpired, refreshCredential,
  RefreshTokenExpiredError, fetchCheckinStatus, claimDailyCheckin, fetchPackageInfo,
} from './codearts.js'
import { toChatMessages, toToolDefs } from '../messages.js'
import { cleanTitle, readTitleRequest, titleTask } from '../plugin-requests.js'
import { resolveDshHome, DATA_DIR_NAME } from '../store.js'

export const ROUTE = 'codearts'
export const ROUTE_LABEL = 'CodeArts（华为云）'

/**
 * 内核算「切模型前要不要压缩」的阈值是
 *   threshold = floor(min(W × 0.8, W − O − B))，B 默认 65536 tokens（headroom）。
 * 取 131072 时 W − O − B = 131072 − 8192 − 65536 = 57344，118k 的对话永远切不过来
 * （MODEL_SWITCH_COMPACTION_FAILED）。声明 262144 后阈值升到 188416，正常长对话可切。
 */
const DEFAULT_CONTEXT = 262144
const DEFAULT_MAX_TOKENS = 8192
const CATALOG_TTL_MS = 10 * 60 * 1000

/** 目录拉不到时的兜底表：实测目录里稳定存在的两个免费额度模型。 */
const FALLBACK_MODELS = ['glm-5.3-flash', 'deepseek-v4.1-flash']

/**
 * 把目录里的 `credit[]` 折算成「x0.18→x0.12」这种倍率文案。
 * 上游给的是 `ratio_display: "0.18x"`，标准档带 `time_slot_id: default`、
 * 低峰档带 `off_peak` 和 `before_display_ratio`，所以两档都在就写成 现在→低峰。
 * 拿不到费率就返回空串——宁可没有，也不瞎猜一个数字上去。
 */
function ratioText(credit) {
  if (!Array.isArray(credit) || credit.length === 0) return ''
  const norm = (value) => {
    const m = String(value ?? '').trim().match(/^x?([0-9]+(?:\.[0-9]+)?)x?$/i)
    return m ? `x${m[1]}` : ''
  }
  const base = credit.find(c => String(c?.time_slot_id ?? '') === 'default') ?? credit[0]
  const offPeak = credit.find(c => String(c?.time_slot_id ?? '') === 'off_peak')
  const now = norm(base?.ratio_display)
  if (!now) return ''
  const later = offPeak ? norm(offPeak?.ratio_display) : ''
  return later && later !== now ? `${now}→${later}` : now
}

function fail(message, code) {
  const err = new Error(message)
  err.code = code
  err.failure = { message, code }
  return err
}

/**
 * 华为网关的错误信封是 `{error_code, error_msg}`，不是 OpenAI 的 `{error:{...}}`。
 * 原样拼一句带 code 的话，别丢信息 —— 并发上限、配额、参数错都靠这个码区分。
 */
function describeCodeArtsError(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return '（空响应）'
  try {
    const parsed = JSON.parse(text)
    const code = parsed?.error_code ?? parsed?.error?.code
    const message = parsed?.error_msg ?? parsed?.error?.message ?? parsed?.message
    if (code !== undefined || message !== undefined) {
      const head = [code, message].filter(v => v !== undefined && v !== '').join(' ')
      const data = parsed?.data ?? parsed?.error?.data
      return data === undefined ? head : `${head}（${typeof data === 'string' ? data : JSON.stringify(data)}）`
    }
  } catch { /* 不是 JSON 就按原文截断 */ }
  return text.slice(0, 300)
}

// 同 CLI：状态与凭据快照落在 ~/.dsh 下，包目录本身保持干净、可直接打包。
const stateDir = join(resolveDshHome(), DATA_DIR_NAME, '_state', 'codearts')
/** login-cli 写的就是这个文件；插件侧只读它来判断「登录到底落地了没有」。 */
const CRED_PATH = join(process.env.USERPROFILE || process.env.HOME || '', '.dsh', '.credentials.yaml')

function parseCredential(resolved) {
  const text = typeof resolved === 'string' ? resolved : resolved?.value
  if (typeof text !== 'string' || text === '') throw fail('CodeArts 凭据为空', 'CODEARTS_NO_CREDENTIAL')
  try { return JSON.parse(text) } catch { throw fail('CodeArts 凭据不是合法 JSON', 'CODEARTS_BAD_CREDENTIAL') }
}

/** 关掉的模型落在这里；`enabled:false` 是整个渠道的开关。 */
export function codeArtsPatch(config) {
  return {
    disabledModels: [...(config.disabledModels ?? [])],
    enabled: config.enabled !== false,
    credentialRef: String(config.credentialRef ?? ''),
  }
}

export class CodeArtsChannel {
  constructor({ ctx, config = {}, logger }) {
    this.ctx = ctx
    this.config = config
    this.logger = logger ?? ctx?.logger ?? console
    // 凭据槽名由设置里给（`~/.dsh/our-free-model/settings.json` 的 codeArts.credentialRef）；
    // 包里不写死任何一个账号的槽名。
    this.ref = config.credentialRef || 'CODEARTS_ACCOUNT'
    this._cred = null
    this._catalog = null
    this._catalogAt = 0
  }

  /** 读凭据；过期且能刷新就立刻刷并写回（refresh_token 一次性，不能只换不存）。 */
  async credential({ force = false } = {}) {
    if (this._cred && !force && !isExpired(this._cred)) return this._cred
    const resolved = await this.ctx.credentials.resolve(this.ref)
    let cred = parseCredential(resolved)
    if (isExpired(cred)) {
      try {
        const next = await refreshCredential(cred)
        // 写回之前先留一份旧凭据：一旦上游已经作废旧 refresh_token，这文件是唯一线索
        try {
          mkdirSync(stateDir, { recursive: true })
          writeFileSync(join(stateDir, `cred-before-refresh-${Date.now()}.json`), JSON.stringify(cred))
        } catch { /* 备份失败不该拦住刷新 */ }
        await this.ctx.credentials.set(this.ref, JSON.stringify(next))
        this.logger.info?.(`codearts: 凭据已刷新，新到期时间 ${next.expires_at}`)
        cred = next
      } catch (error) {
        const why = error instanceof RefreshTokenExpiredError ? 'refresh_token 已失效，需要重新登录' : String(error?.message ?? error)
        throw fail(`CodeArts 凭据过期且刷新失败：${why}`, 'CODEARTS_CREDENTIAL_EXPIRED')
      }
    }
    this._cred = cred
    return cred
  }

  /** 模型目录：`builtinModels` 里的 `model_id` / `model_name`，拉不到就用兜底表。 */
  async models({ force = false } = {}) {
    if (!force && this._catalog && Date.now() - this._catalogAt < CATALOG_TTL_MS) return this._catalog
    let rows = []
    try {
      const list = await fetchCodeArtsModels(await this.credential())
      rows = list.map(item => {
        const rawName = String(item.model_name ?? item.name ?? item.model_id ?? '')
        const ratio = ratioText(item.credit)
        return {
          id: String(item.model_id ?? item.id ?? ''),
          // 倍率写进 name，不单开字段：卡片和模型菜单都只渲染 name（渠道包也是这么干的）。
          name: ratio ? `${rawName} · ${ratio}` : rawName,
          desc: String(item.model_desc ?? ''),
        }
      }).filter(m => m.id !== '')
    } catch (error) {
      this.logger.warn?.(`codearts: 模型目录拉取失败，用兜底表：${error?.message ?? error}`)
    }
    if (rows.length === 0) rows = FALLBACK_MODELS.map(id => ({ id, name: id, desc: '' }))
    this._catalog = rows
    this._catalogAt = Date.now()
    return rows
  }

  /** 面板用：带开关状态的模型行（`off` 里的就是用户关掉的）。 */
  async modelRows({ force = false } = {}) {
    const rows = await this.models({ force })
    const off = new Set(this.config.disabledModels ?? [])
    return rows.map(m => ({ id: m.id, name: m.name, enabled: !off.has(m.id), note: m.desc ?? '' }))
  }

  /** 单个模型开关。 */
  async setModel(modelId, on) {
    const id = String(modelId ?? '')
    if (id === '') throw new Error('缺少 modelId')
    const rows = await this.models()
    if (!rows.some(m => m.id === id)) throw new Error(`未知的 CodeArts 模型：${id}`)
    const off = new Set(this.config.disabledModels ?? [])
    if (on) off.delete(id); else off.add(id)
    this.config.disabledModels = [...off]
    return this.modelRows()
  }

  /** 全部开启 / 全部关闭。 */
  async setAllModels(on) {
    const rows = await this.models()
    this.config.disabledModels = on ? [] : rows.map(m => m.id)
    return this.modelRows()
  }

  /** 供应商级开关：关掉时整个渠道在模型选择器里消失。 */
  setEnabled(on) {
    this.config.enabled = on === true
    return this.cardStatus()
  }

  // ── 面板数据（对齐 pack 那套 RPC 的形状，卡片组件直接复用） ────────────────
  async accounts() {
    const enabled = this.config.enabled !== false
    let expiresAt
    try {
      const cred = await this.credential()
      expiresAt = cred?.expires_at ? Date.parse(cred.expires_at) : undefined
    } catch { /* 凭据过期也照样把账号列出来，reason 由状态行给 */ }
    return [{
      id: this.ref,
      nickname: this.ref.replace(/^CODEARTS_ACCOUNT_/, 'CodeArts · '),
      enabled,
      credentialRef: this.ref,
      refreshable: true,
      ...Number.isFinite(expiresAt) ? { expiresAt } : {},
    }]
  }

  async cardStatus() {
    const rows = await this.models().catch(() => [])
    const off = (this.config.disabledModels ?? []).filter(id => rows.some(m => m.id === id)).length
    const enabled = this.config.enabled !== false
    return {
      accounts: { total: 1, enabled: enabled ? 1 : 0 },
      models: { total: rows.length, disabled: off },
      closed: !enabled,
    }
  }

  /** 每账号余额（这里只有一个账号，形状仍按数组给）。 */
  async balances() {
    try {
      const pkg = await fetchPackageInfo(await this.credential())
      if (!pkg.ok) return [{ accountId: this.ref, balance: null, error: pkg.message }]
      return [{
        accountId: this.ref,
        balance: {
          total: pkg.info.credit?.total ?? 0,
          packages: pkg.info.credit?.packages ?? [],
          unit: 'credit',
          packageName: pkg.info.packageName,
        },
      }]
    } catch (error) {
      return [{ accountId: this.ref, balance: null, error: String(error?.message ?? error) }]
    }
  }

  /** 一键领取（签到）：形状对齐 pack 的 claimResults。 */
  async claimAll() {
    const result = await this.claim()
    return [{ accountId: this.ref, nickname: this.ref, ...result }]
  }

  /** 卡片上的「续期」：强制走一次凭据解析（过期就地刷新并写回）。 */
  async refresh() {
    const cred = await this.credential({ force: true })
    return { ok: true, expiresAt: cred.expires_at ?? null }
  }

  /**
   * 卡片上的「添加账号 / 重新登录」：直接拉起 checkout 里的 login-cli——
   * 它自己开浏览器、自己起本地回调、自己把新凭据写进 .credentials.yaml。
   * 插件这边不重复实现 OAuth，只负责起进程 + 等凭据文件落地。
   */
  login() {
    const script = fileURLToPath(new URL('./login-cli.mjs', import.meta.url))
    const port = Number(this.config.loginPort) || 53127
    this._loginAt = Date.now()
    try { this._cred = null } catch { /* nothing cached */ }
    const child = spawn(process.execPath, [script, '--port', String(port), '--key', this.ref], {
      detached: true, stdio: 'ignore', windowsHide: true,
    })
    child.unref()
    this.logger.info?.(`codearts: 已拉起登录流程（端口 ${port}），浏览器里完成授权即可`)
    return { accountId: this.ref, startedAt: this._loginAt, port, loginUrl: '' }
  }

  /** 直接读盘上的凭据（login-cli 写完之后 shell 可能还没重载）。 */
  readCredFromDisk() {
    try {
      const text = readFileSync(CRED_PATH, 'utf8')
      const line = text.split('\n').map(l => l.trimStart()).find(l => l.startsWith(`${this.ref}:`))
      if (!line) return null
      let value = line.slice(line.indexOf(':') + 1).trim()
      if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1)
      return JSON.parse(value)
    } catch { return null }
  }

  /** 登录是否落地：凭据文件在这次登录开始之后被改写过，就算完成。 */
  async loginStatus() {
    const startedAt = this._loginAt ?? 0
    if (startedAt === 0) return { done: false }
    let changed = false
    try { changed = statSync(CRED_PATH).mtimeMs > startedAt } catch { /* 文件还没出现 */ }
    if (!changed) return { done: false }
    try {
      // shell 里的凭据服务有缓存，login-cli 是直接写盘的：先把盘上的新凭据推进去再校验。
      const fresh = this.readCredFromDisk()
      if (fresh) await this.ctx.credentials.set(this.ref, JSON.stringify(fresh))
      const cred = await this.credential({ force: true })
      this._catalog = null
      return { done: true, success: true, expiresAt: cred.expires_at ?? null, login: this.ref }
    } catch (error) {
      return { done: true, success: false, error: String(error?.message ?? error) }
    }
  }

  // ── LlmAdapter 契约（与 src/cli-hub/adapter.js 同一套鸭子类型）────────────────
  providerInfo(provider) { return { id: provider, name: ROUTE_LABEL } }
  providerRetryPolicy() { return undefined }
  imageRequestPricing() { return undefined }

  listAllModels() {
    const off = new Set(this.config.disabledModels ?? [])
    return (this._catalog ?? FALLBACK_MODELS.map(id => ({ id, name: id })))
      .filter(m => !off.has(m.id))
      .map(m => ({ id: `codearts::${m.id}`, name: m.name }))
  }

  /** 开着的模型才进目录；整条渠道关掉时一个都不给。 */
  async listModels(provider) {
    if (this.config.enabled === false) return []
    const off = new Set(this.config.disabledModels ?? [])
    const models = (await this.models()).filter(m => !off.has(m.id))
    return models.map(m => ({
      provider, id: m.id, name: m.name,
      description: m.desc || 'CodeArts 内置模型（按积分计费）',
      // ⚠️ contextWindow 必须**同时**给平铺字段：内核做「切模型前的压缩预算」时读的是
      // 平铺值，只写在 context 里会被当成未知模型、按 65536 兜底，老对话于是切不过来
      // （报 MODEL_SWITCH_COMPACTION_FAILED，阈值 57344）。
      contextWindow: DEFAULT_CONTEXT,
      maxTokens: DEFAULT_MAX_TOKENS,
      context: { contextWindow: DEFAULT_CONTEXT },
      defaultMaxTokens: DEFAULT_MAX_TOKENS,
      inputModalities: ['text'],
    }))
  }

  async resolveModel(provider, model) {
    const models = await this.models().catch(() => [])
    const hit = models.find(m => m.id === model)
    return {
      provider, id: model, name: hit?.name ?? model,
      description: hit?.desc || 'CodeArts 内置模型',
      contextWindow: DEFAULT_CONTEXT,
      maxTokens: DEFAULT_MAX_TOKENS,
      context: { contextWindow: DEFAULT_CONTEXT },
      defaultMaxTokens: DEFAULT_MAX_TOKENS,
      inputModalities: ['text'],
    }
  }

  async prepareCall(provider, model, signal) {
    const modelInfo = await this.resolveModel(provider, model)
    return { model: modelInfo, stream: options => this.stream({ ...options, model }) }
  }

  /** 真流式：SSE 逐块转成 DSH 的 text-delta，末尾补 finish。 */
  async *stream(options) {
    const model = options?.model
    const warnings = []
    // 标题插件的请求不是对话：换成直给指令，并且整段收完再吐一行干净标题。
    const titleRequest = readTitleRequest(options?.messages)
    const messages = titleRequest
      ? [{ role: 'user', content: titleTask(titleRequest.payload) }]
      : toChatMessages(options?.messages ?? [], options?.resolveImage, warnings)
    const tools = !titleRequest && Array.isArray(options?.tools) && options.tools.length > 0 ? toToolDefs(options.tools, 'openai') : undefined
    const id = `codearts::${model}`
    let titleBuffer = ''
    try {
      const cred = await this.credential()
      const response = await chat(cred, {
        model: String(model).replace(/^codearts::/, ''),
        messages,
        stream: true,
        maxTokens: options?.maxTokens,
        ...(tools ? { extraBody: { tools } } : {}),
      }, { signal: options?.signal })
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        // 404 APIG.0101 基本就是又带上了 maas_type —— 这里如实回显网关原话
        throw fail(`CodeArts 网关返回 HTTP ${response.status}：${describeCodeArtsError(text)}`, 'CODEARTS_HTTP')
      }
      let sawText = false
      let reasoningOnly = 0
      // 网关有时用 200 回一段 JSON（不是流），里面就是业务错误。
      const contentType = response.headers.get('content-type') ?? ''
      if (!contentType.includes('event-stream')) {
        const text = await response.text().catch(() => '')
        throw fail(`CodeArts 没有返回流（${contentType || '未知类型'}）：${describeCodeArtsError(text)}`, 'CODEARTS_BUSINESS')
      }
      const reader = response.body?.getReader()
      if (reader) {
        const decoder = new TextDecoder()
        let buffer = ''
        let done = false
        while (!done) {
          const read = await reader.read()
          if (read.done) break
          buffer += decoder.decode(read.value, { stream: true })
          let cut = buffer.indexOf('\n\n')
          while (cut !== -1) {
            const frame = buffer.slice(0, cut)
            buffer = buffer.slice(cut + 2)
            for (const line of frame.split('\n')) {
              if (!line.startsWith('data:')) continue
              const payload = line.slice(5).trim()
              if (payload === '[DONE]') { done = true; break }
              try {
                const chunk = JSON.parse(payload)
                // 华为的网关会把业务错误塞进 200 的流里（比如 TM.00001041 并发上限），
                // 不认这一层就会被当成「空回复」—— 这里原地抛出去。
                if (chunk?.error_code !== undefined || chunk?.error_msg !== undefined) {
                  throw fail(`CodeArts 网关业务错误：${describeCodeArtsError(payload)}`, 'CODEARTS_BUSINESS')
                }
                const delta = chunk?.choices?.[0]?.delta ?? {}
                const text = delta.content
                if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') reasoningOnly += 1
                if (typeof text === 'string' && text !== '') {
                  sawText = true
                  if (titleRequest) titleBuffer += text
                  else yield { type: 'text-delta', index: 0, text }
                }
              } catch (error) {
                if (error?.code === 'CODEARTS_BUSINESS') throw error
                /* 心跳或非 JSON 帧 */
              }
            }
            if (done) break
            cut = buffer.indexOf('\n\n')
          }
        }
      }
      if (titleRequest) {
        const title = cleanTitle(titleBuffer, titleRequest.payload)
        if (title) yield { type: 'text-delta', index: 0, text: title }
      }
      if (!sawText) {
        // 只收到 reasoning_content 而正文为空，说明模型在思考阶段就断了；
        // 把这件事说清楚，别用「未返回」糊过去。
        if (reasoningOnly > 0) throw fail('CodeArts 只返回了思考内容，正文为空（可能是并发会话被挤断，稍后重试）', 'CODEARTS_NO_TEXT')
        throw fail('CodeArts 返回了空流（没有正文也没有思考内容），多半是并发会话上限 3 个被打满', 'CODEARTS_NO_TEXT')
      }
      yield {
        type: 'finish',
        reason: { kind: 'stop' },
        replayState: { response: { provider: ROUTE, model: id } },
      }
    } catch (error) {
      if (error?.code === 'ABORTED' || error?.failure?.code === 'ABORTED') throw error
      if (['CODEARTS_HTTP', 'CODEARTS_BUSINESS', 'CODEARTS_NO_TEXT'].includes(error?.code)) throw error
      throw fail(`CodeArts 调用失败：${error instanceof Error ? error.message : String(error)}`, 'CODEARTS_ERROR')
    }
  }

  // ── 面板数据 ────────────────────────────────────────────────────────────────
  async status() {
    const cred = await this.credential()
    const models = await this.models().catch(() => [])
    let info = null
    let infoError = ''
    try {
      const pkg = await fetchPackageInfo(cred)
      if (pkg.ok) info = pkg.info
      else infoError = pkg.message
    } catch (error) { infoError = String(error?.message ?? error) }
    return {
      route: ROUTE,
      connected: true,
      account: { ref: this.ref, expires_at: cred.expires_at ?? '', expired: isExpired(cred) },
      package: info ? { name: info.packageName, status: info.packageStatus, spec: info.specCode, creditPackage: info.isCreditPackage } : null,
      credit: info?.credit ?? null,
      models: models.length,
      error: infoError,
    }
  }

  async checkin() {
    const cred = await this.credential()
    return fetchCheckinStatus(cred)
  }

  async claim() {
    const cred = await this.credential()
    return claimDailyCheckin(cred)
  }

  /** 测试出字：最小一次真实生成，回显耗时与文本。 */
  async test(model) {
    const started = Date.now()
    const cred = await this.credential()
    const chosen = model || (await this.models())[0]?.id || FALLBACK_MODELS[0]
    const response = await chat(cred, {
      model: chosen,
      messages: [{ role: 'user', content: '只回复两个字：收到' }],
      stream: false,
      maxTokens: 32,
    })
    const text = await response.text().catch(() => '')
    if (!response.ok) return { ok: false, model: chosen, status: response.status, message: text.slice(0, 300) }
    let reply = ''
    try {
      const parsed = JSON.parse(text)
      reply = parsed?.choices?.[0]?.message?.content ?? ''
    } catch { reply = text.slice(0, 200) }
    return { ok: true, model: chosen, reply: String(reply).trim(), ms: Date.now() - started }
  }
}

/**
 * 挂载：注册适配器 + 暴露面板用的方法。
 * 注册失败只丢这一条路由，不影响面板和其它渠道。
 */
export function applyCodeArts(ctx, config = {}, hooks = {}) {
  const logger = ctx.logger ?? console
  const channel = new CodeArtsChannel({ ctx, config, logger })
  let registration = null
  try {
    registration = ctx.llm.registerAdapter([ROUTE], channel)
  } catch (error) {
    logger.warn?.(`our-free-model: CodeArts 注册适配器失败（模型选择器里不会有它）：${error?.message ?? error}`)
  }
  try {
    ctx.llm.registerConfigurableProviders?.([
      { provider: ROUTE, displayName: ROUTE_LABEL, settingsNs: 'our-free-model', settingsPath: [] },
    ])
  } catch (error) {
    logger.warn?.(`our-free-model: CodeArts 注册可配置提供方失败：${error?.message ?? error}`)
  }
  try {
    ctx.llm.registerModelDiscovery?.('our-free-model', async () => {
      const models = await channel.listModels(ROUTE)
      logger.info?.(`our-free-model: CodeArts 目录 ${models.length} 个模型`)
      return models.map(m => ({
        id: m.id, name: m.name, contextWindow: DEFAULT_CONTEXT, maxTokens: DEFAULT_MAX_TOKENS, inputModalities: ['text'],
      }))
    })
  } catch (error) {
    logger.warn?.(`our-free-model: CodeArts 注册模型检测失败：${error?.message ?? error}`)
  }
  ctx.on?.('loader/volatile-update', () => {
    try { registration?.replace?.([ROUTE]) } catch { /* best effort */ }
  })
  /** 任何开关改动都落盘：面板只是视图，重启后还得是这个状态。 */
  const notify = () => {
    try { hooks.onConfig?.(codeArtsPatch(config)) } catch (error) {
      logger.warn?.(`our-free-model: CodeArts 配置落盘失败：${error?.message ?? error}`)
    }
  }
  const mounted = {
    channel,
    route: ROUTE,
    status: () => channel.status(),
    models: () => channel.models(),
    modelRows: options => channel.modelRows(options),
    setModel: async (id, on) => { const rows = await channel.setModel(id, on); notify(); return rows },
    setAllModels: async on => { const rows = await channel.setAllModels(on); notify(); return rows },
    setEnabled: on => { const status = channel.setEnabled(on); notify(); return status },
    accounts: () => channel.accounts(),    cardStatus: () => channel.cardStatus(),
    balances: () => channel.balances(),
    claimAll: () => channel.claimAll(),
    login: () => channel.login(),
    loginStatus: () => channel.loginStatus(),
    refresh: () => channel.refresh(),
    checkin: () => channel.checkin(),
    claim: () => channel.claim(),
    test: model => channel.test(model),
  }
  if (hooks.registry) hooks.registry(mounted)
  return mounted
}
