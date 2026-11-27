/**
 * 豆包工作通道。
 *
 * 与 CodeArts 同一套做法：注册一条 `doubao` 路由 + 一份面板方法，注册失败只丢这一条
 * 渠道，不影响七家与其他东西。
 *
 * 模型表不写死：优先读豆包客户端配置缓存里的 menuConfV2（`menu.js`），那里每条都带
 * `model_item_key` 与服务端给的倍率；读不到才回落到 `models.js` 的快照。
 * 登录态是一整串 cookie：可以粘贴，也可以起专用浏览器扫码后由 CDP 抓取。
 */

import { MODELS, ROUTE, ROUTE_LABEL, DEFAULT_MODEL, modelMeta, modelById } from './models.js'
import { chatOnce, chatStream, probe, quotaRaw, extractQuota, normalizeCookie, bodyError } from './client.js'
import { readClientMenu } from './menu.js'
import { startBrowserLogin, readBrowserLogin, cancelBrowserLogin, browserLoginState } from './login.js'

const ROUTE_LABEL_FULL = ROUTE_LABEL
const DEFAULT_EFFORT = 5

function fail(message, code) {
  const err = new Error(message)
  err.code = code
  err.failure = { message, code }
  return err
}

function parseCredential(resolved) {
  const text = typeof resolved === 'string' ? resolved : resolved?.value
  if (typeof text !== 'string' || text === '') throw fail('豆包凭据为空，请先在卡片里扫码登录或粘贴 cookie', 'DOUBAO_NO_CREDENTIAL')
  let parsed
  try { parsed = JSON.parse(text) } catch { return { cookie: text } }
  if (typeof parsed === 'string') return { cookie: parsed }
  return { cookie: parsed.cookie ?? '', botId: parsed.botId, note: parsed.note }
}

export function doubaoPatch(config = {}) {
  return {
    disabledModels: [...(config.disabledModels ?? [])],
    enabled: config.enabled !== false,
    credentialRef: String(config.credentialRef ?? 'DOUBAO_ACCOUNT'),
    ...(config.selectedModel ? { selectedModel: String(config.selectedModel) } : {}),
    ...(config.bodyExtra && typeof config.bodyExtra === 'object' ? { bodyExtra: config.bodyExtra } : {}),
  }
}

/** 静态快照整成和 menu.js 一样的形状，两条来源好合并。 */
function staticCatalog() {
  return MODELS.map(model => ({
    key: model.id,
    itemId: model.id,
    name: model.name,
    mode: model.mode ?? 'chat',
    modeId: model.modeId ?? (model.mode === 'task' ? '3' : '1'),
    ratio: model.ratio ?? null,
    tags: model.ratio ? [`${model.ratio}x`] : [],
    ctx: model.ctx,
    efforts: [],
    defaultEffort: null,
  }))
}

/** 旧版静态表用过的 id，映射到客户端的 model_item_key，免得旧会话选中的模型变成"未知"。 */
const LEGACY_ALIASES = {
  auto: '9',
  turbo: '3',
  expert_0921: '3',
  pro: '5',
  pro1M: '5',
  lite_0921: 'seed-lite-7b',
  K3: 'person-kimi-k3-261111',
  K31P: 'person-kimi-k3-1-pro-261111',
  K31PHS: 'person-kimi-k3-1-pro-highspeed-261111',
  GLM53: 'person-glm-5-3-261111',
  GLM53F: 'person-glm-5-3-flash-261111',
  DS4P: 'person-deepseek-v4-pro-ga-260813',
  DSV41F: 'person-deepseek-v4-1-flash-261017',
  DSV4P: 'person-deepseek-v4-pro-ga-260813',
  orange: 'person-qwen4-max',
}

export class DoubaoChannel {
  constructor({ ctx, config = {}, logger }) {
    this.ctx = ctx
    this.config = config
    this.logger = logger ?? ctx?.logger ?? console
    this.ref = config.credentialRef || 'DOUBAO_ACCOUNT'
    this._cred = null
    this._probe = null
    this._catalog = null
    this._authError = ''
  }

  /** 模型表：客户端能读出菜单就用客户端的，否则用快照。 */
  catalog() {
    const live = readClientMenu()
    if (live.models.length) {
      this._catalog = { models: live.models, botId: live.botId, source: 'client' }
    } else if (!this._catalog || this._catalog.source !== 'client') {
      this._catalog = { models: staticCatalog(), botId: live.botId ?? '', source: 'static' }
    }
    return this._catalog
  }

  entryOf(id) {
    const raw = String(id ?? '').replace(`${ROUTE}::`, '')
    const models = this.catalog().models
    return models.find(model => model.key === raw)
      ?? models.find(model => model.key === LEGACY_ALIASES[raw])
      ?? null
  }

  async credential({ force = false } = {}) {
    if (this._cred && !force) return this._cred
    const resolved = await this.ctx.credentials.resolve(this.ref)
    const cred = parseCredential(resolved)
    if (!cred.cookie) throw fail('豆包凭据里没有 cookie，请重新登录', 'DOUBAO_NO_CREDENTIAL')
    this._cred = cred
    return cred
  }

  /** 把 cookie 存下来并立刻验一次：服务端回业务错误就如实报，不当成功。 */
  async setCookie(input) {
    const cookie = normalizeCookie(input)
    const payload = JSON.stringify({ cookie, savedAt: new Date().toISOString() })
    await this.ctx.credentials.set(this.ref, payload)
    this._cred = { cookie }
    let check = null
    try {
      const value = await quotaRaw(cookie)
      check = { status: value.status, error: bodyError(value.text), head: value.text.slice(0, 160) }
    } catch (error) { check = { error: String(error?.message ?? error) } }
    this._authError = check?.error || ''
    return { ok: check?.status === 200 && !check?.error, check, cookieTail: cookie.slice(-6) }
  }

  async hasCredential() {
    try {
      const resolved = await this.ctx.credentials.resolve(this.ref)
      const text = typeof resolved === 'string' ? resolved : resolved?.value
      return typeof text === 'string' && text.trim() !== ''
    } catch { return false }
  }

  // ── 面板 ────────────────────────────────────────────────────────────────
  modelRows() {
    const off = new Set(this.config.disabledModels ?? [])
    return this.catalog().models.map(model => {
      const tags = (model.tags ?? []).filter(Boolean)
      const note = model.ratio
        ? `倍率 ${model.ratio}x${tags.length > 1 ? ` · ${tags.join(' · ')}` : ''}`
        : (tags.join(' · ') || '倍率未标注')
      return {
        id: model.key,
        name: model.name,
        enabled: !off.has(model.key),
        note,
        mode: model.mode === 'task' ? '工作任务' : '对话',
      }
    })
  }

  setModel(modelId, on) {
    const id = String(modelId ?? '')
    if (!this.entryOf(id)) throw new Error(`未知的豆包模型：${id}`)
    const off = new Set(this.config.disabledModels ?? [])
    if (on) off.delete(id); else off.add(id)
    this.config.disabledModels = [...off]
    return this.modelRows()
  }

  setAllModels(on) {
    this.config.disabledModels = on ? [] : this.catalog().models.map(model => model.key)
    return this.modelRows()
  }

  setEnabled(on) {
    this.config.enabled = on === true
    return this.cardStatus()
  }

  async accounts() {
    const enabled = this.config.enabled !== false
    const has = await this.hasCredential()
    const source = this.catalog().source
    return [{
      id: this.ref,
      nickname: '豆包工作 · 个人账号',
      enabled,
      credentialRef: this.ref,
      refreshable: false,
      // 存着不等于能登录：上次探测报「登录已过期」就如实算未连接。
      connected: has && !this._authError,
      error: this._authError || undefined,
      note: source === 'client' ? '模型表来自客户端' : '模型表为本地快照',
    }]
  }

  async cardStatus() {
    const active = new Set(this.catalog().models.map(model => model.key))
    const off = (this.config.disabledModels ?? []).filter(id => active.has(id)).length
    const enabled = this.config.enabled !== false
    const total = active.size
    return {
      accounts: { total: 1, enabled: enabled ? 1 : 0 },
      models: { total, disabled: enabled ? off : 0 },
      closed: !enabled,
      route: ROUTE_LABEL_FULL,
    }
  }

  /** 额度。探不通就把服务端原话带回来，不假装有数字。 */
  async balances() {
    try {
      const cred = await this.credential()
      const value = await quotaRaw(cred.cookie)
      if (value.status !== 200) {
        return [{ accountId: this.ref, balance: null, error: `额度接口 HTTP ${value.status}：${value.text.slice(0, 160)}` }]
      }
      const denied = bodyError(value.text)
      if (denied) { this._authError = denied; return [{ accountId: this.ref, balance: null, error: denied }] }
      this._authError = ''
      const parsed = value.json ? extractQuota(value.json) : { numbers: [] }
      const numbers = parsed.numbers ?? []
      const total = numbers.find(item => /total|quota|remain|balance/i.test(item.key))?.value
      return [{
        accountId: this.ref,
        balance: {
          total: Number.isFinite(total) ? total : 0,
          unit: '点',
          packageName: '豆包工作额度',
          fields: numbers.slice(0, 8),
        },
      }]
    } catch (error) {
      return [{ accountId: this.ref, balance: null, error: String(error?.message ?? error) }]
    }
  }

  /** 诊断：每个端点的状态码与响应开头，原样给面板看。 */
  async probe(model) {
    const cred = await this.credential()
    const entry = this.entryOf(model || DEFAULT_MODEL) ?? this.catalog().models[0]
    const rows = await probe(cred.cookie, {
      key: entry?.key,
      botId: this.catalog().botId,
      modeId: entry?.modeId,
      mode: entry?.mode,
      effort: entry?.defaultEffort ?? DEFAULT_EFFORT,
    })
    this._probe = { at: Date.now(), rows }
    return this._probe
  }

  async loginStatus() {
    const has = await this.hasCredential()
    return { done: true, success: has && !this._authError, state: has ? 'stored' : 'missing', probe: this._probe }
  }

  /** 测试出字：一次非流式对话。 */
  async test(model) {
    const started = Date.now()
    let cred
    try { cred = await this.credential() } catch (error) {
      return { ok: false, error: String(error?.message ?? error), message: String(error?.message ?? error) }
    }
    const entry = this.entryOf(model || DEFAULT_MODEL) ?? this.catalog().models[0]
    const chosen = entry?.key ?? DEFAULT_MODEL
    const value = await chatOnce(cred.cookie, {
      key: chosen,
      botId: this.catalog().botId,
      modeId: entry?.modeId,
      mode: entry?.mode,
      effort: entry?.defaultEffort ?? DEFAULT_EFFORT,
      messages: [{ role: 'user', content: '只回复两个字：收到' }],
      maxTokens: 32,
    })
    if (value.status !== 200) {
      return { ok: false, model: chosen, status: value.status, message: value.text.slice(0, 300) }
    }
    if (value.error) {
      this._authError = value.error
      return { ok: false, model: chosen, status: value.status, message: value.error, ms: Date.now() - started }
    }
    this._authError = ''
    return { ok: true, model: chosen, reply: (value.reply || extractReply(value.text)).slice(0, 200), ms: Date.now() - started }
  }

  // ── 浏览器扫码登录 ──────────────────────────────────────────────────────
  async startBrowserLogin(options = {}) {
    return startBrowserLogin(options)
  }

  /** 轮询；拿到 cookie 就顺手存下并验一次。 */
  async pollBrowserLogin() {
    const snapshot = readBrowserLogin()
    if (snapshot.state === 'done' && snapshot.cookie) {
      const stored = await this.setCookie(snapshot.cookie)
      return { ...snapshot, stored, cookie: undefined }
    }
    return { ...snapshot, cookie: undefined }
  }

  cancelBrowserLogin() { return cancelBrowserLogin() }

  // ── LlmAdapter 契约（与 CodeArts / cli-hub 同一套鸭子类型）─────────────────
  providerInfo(provider) { return { id: provider, name: ROUTE_LABEL_FULL } }
  providerRetryPolicy() { return undefined }
  imageRequestPricing() { return undefined }

  listAllModels() {
    const off = new Set(this.config.disabledModels ?? [])
    return this.catalog().models
      .filter(model => !off.has(model.key))
      .map(model => ({ id: `${ROUTE}::${model.key}`, name: model.name }))
  }

  async listModels(provider) {
    if (this.config.enabled === false) return []
    const off = new Set(this.config.disabledModels ?? [])
    return this.catalog().models
      .filter(model => !off.has(model.key))
      .map(model => ({
        provider,
        id: model.key,
        name: model.name,
        description: model.ratio ? `倍率 ${model.ratio}x` : '豆包工作的模型（按额度计费）',
        // 平铺字段必须给：内核算压缩预算时读的是它，只写 context 会被当成未知模型按 65536 兜底。
        contextWindow: model.ctx ?? 262144,
        maxTokens: modelMeta(model.key).maxTokens,
        context: { contextWindow: model.ctx ?? 262144 },
        defaultMaxTokens: modelMeta(model.key).maxTokens,
        inputModalities: ['text'],
      }))
  }

  async resolveModel(provider, model) {
    const entry = this.entryOf(model) ?? modelById(String(model).replace(`${ROUTE}::`, ''))
    const ctx = entry?.ctx ?? 262144
    return {
      provider,
      id: entry?.key ?? model,
      name: entry?.name ?? model,
      description: entry?.ratio ? `倍率 ${entry.ratio}x` : '豆包工作的模型',
      contextWindow: ctx,
      maxTokens: modelMeta(entry?.key).maxTokens,
      context: { contextWindow: ctx },
      defaultMaxTokens: modelMeta(entry?.key).maxTokens,
      inputModalities: ['text'],
    }
  }

  async prepareCall(provider, model, signal) {
    const modelInfo = await this.resolveModel(provider, model)
    return { model: modelInfo, stream: options => this.stream({ ...options, model, signal }) }
  }

  async *stream(options = {}) {
    const model = options.model ?? DEFAULT_MODEL
    const cred = await this.credential()
    const entry = this.entryOf(model)
    try {
      for await (const delta of chatStream(cred.cookie, {
        key: entry?.key ?? model,
        botId: this.catalog().botId,
        modeId: entry?.modeId,
        mode: entry?.mode,
        effort: entry?.defaultEffort ?? DEFAULT_EFFORT,
        messages: options.messages ?? [],
        // 网页端一条消息只发当前这句，上下文靠会话 id 在服务端续；
        // 首轮由服务端在 SSE_ACK 里下发，后面每轮带上，否则会每轮开新会话。
        conversationId: this._conversationId,
        signal: options.signal,
        onMeta: meta => {
          this._conversationId = meta.conversationId
          this._sectionId = meta.sectionId
        },
      })) {
        yield { type: 'text-delta', index: 0, text: delta }
      }
      yield { type: 'finish', reason: { kind: 'stop' }, replayState: { response: { provider: ROUTE, model } } }
    } catch (error) {
      throw fail(`豆包调用失败：${error?.message ?? error}`, 'DOUBAO_ERROR')
    }
  }
}

/** 从一次性响应里挖出回复文本（兼容 OpenAI 形状与豆包的 message.content 嵌套）。 */
function extractReply(text) {
  try {
    const json = JSON.parse(text)
    const openai = json?.choices?.[0]?.message?.content
    if (typeof openai === 'string') return openai
    const content = json?.message?.content
    if (typeof content === 'string') {
      try {
        const inner = JSON.parse(content)
        if (typeof inner?.content === 'string') return inner.content
      } catch { return content }
    }
    return text.slice(0, 200)
  } catch { return text.slice(0, 200) }
}

/** 挂载。 */
export function applyDoubao(ctx, config = {}, hooks = {}) {
  const logger = ctx.logger ?? console
  const channel = new DoubaoChannel({ ctx, config, logger })
  try {
    ctx.llm.registerAdapter([ROUTE], channel)
    logger.info?.('our-free-model: 豆包通道已注册')
  } catch (error) {
    logger.warn?.(`our-free-model: 豆包注册适配器失败：${error?.message ?? error}`)
  }
  try {
    ctx.llm.registerConfigurableProviders?.([
      { provider: ROUTE, displayName: ROUTE_LABEL_FULL, settingsNs: 'our-free-model', settingsPath: [] },
    ])
  } catch { /* 没有这个钩子就只少一条可配置项 */ }
  try {
    ctx.llm.registerModelDiscovery?.('our-free-model', async () => {
      const rows = await channel.listModels(ROUTE)
      logger.info?.(`our-free-model: 豆包目录 ${rows.length} 个模型`)
      return rows.map(row => ({
        id: row.id, name: row.name, contextWindow: row.contextWindow, maxTokens: row.maxTokens, inputModalities: ['text'],
      }))
    })
  } catch { /* 同上 */ }

  return {
    channel,
    route: ROUTE,
    modelRows: options => channel.modelRows(options),
    setModel: (id, on) => {
      const rows = channel.setModel(id, on)
      // 开关只改内存不够：面板只是视图，重启后要还是这个状态。
      try { hooks.onConfig?.(doubaoPatch(channel.config)) } catch (error) {
        logger.warn?.(`our-free-model: 豆包配置落盘失败：${error?.message ?? error}`)
      }
      return rows
    },
    setAllModels: on => {
      const rows = channel.setAllModels(on)
      try { hooks.onConfig?.(doubaoPatch(channel.config)) } catch { /* 同上 */ }
      return rows
    },
    setEnabled: on => {
      const status = channel.setEnabled(on)
      try { hooks.onConfig?.(doubaoPatch(channel.config)) } catch { /* 同上 */ }
      return status
    },
    accounts: () => channel.accounts(),
    cardStatus: () => channel.cardStatus(),
    balances: () => channel.balances(),
    login: input => channel.setCookie(input),
    loginStatus: () => channel.loginStatus(),
    startBrowserLogin: options => channel.startBrowserLogin(options),
    pollBrowserLogin: () => channel.pollBrowserLogin(),
    cancelBrowserLogin: () => channel.cancelBrowserLogin(),
    browserLoginRaw: () => ({ ...browserLoginState, cookie: undefined }),
    probe: model => channel.probe(model),
    test: model => channel.test(model),
    patch: () => doubaoPatch(channel.config),
  }
}
