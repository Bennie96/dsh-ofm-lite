/**
 * adapter.js — one structural DSH LlmAdapter serving every discovered CLI.
 *
 * Borrowed architecture: f25h-233/dsh-cli-switch (one route per CLI, DSH owns
 * the agent loop). Implementation differs on purpose:
 *   - ONE route 'cli-hub' with encoded model ids "<cliId>::<modelId>", so
 *     adding/removing a CLI never collides with registerAdapter().
 *   - discovery is data, not registration: listModels() expands the model
 *     catalog from the CLIs the user selected (auto-detected + manual pick).
 *   - the tool chain is a prompt-level protocol (see tool-protocol.js), because
 *     Perch/OpenCode/Gemini never return native tool_use to the caller.
 *
 * Kernel contract (local, one-hand source):
 *   .asar-extract/dsh/node_modules/@deepseek-ai/dsh-llm/lib/index.js
 *     registerAdapter :1842 · prepareRoutes :1867 (duck-typed) · LlmAdapter :1670
 *     listModels :2086 · normalizeModelInfo :2124 · adapterStream :2314
 *     BlockAssembler :954 · adapterFailureChunk :2407 · normalizeLlmFailure :402
 *
 * The adapter imports NOTHING from @deepseek-ai/*; registerAdapter validates by
 * calling methods, so a plain object with the right shapes is enough.
 */
import { ROUTE, ROUTE_LABEL, encodeModelId, decodeModelId, DRIVER_BY_ID, modelsFor } from './registry.js'
import { discoverModels } from './model-discovery.js'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { discoverClis, selectClis } from './discover.js'
import { runCli } from './spawn.js'
import { messagesToPrompt } from './perch-client.js'
import { buildPreamble, parseToolCalls, toToolCallChunks } from './tool-protocol.js'
import { cleanTitle, readTitleRequest, titleTask } from '../plugin-requests.js'

// 内核压缩阈值 = floor(min(W×0.8, W − O − B))，headroom B 默认 65536。
// W=131072 时上限只有 57344，118k 的长对话切不过来；262144 给到 188416。
const DEFAULT_CONTEXT = 262144
const DEFAULT_MAX_TOKENS = 8192

function splitForStream(text, width = 96) {
  if (!text) return []
  const out = []
  for (let i = 0; i < text.length; i += width) out.push(text.slice(i, i + width))
  return out
}

/**
 * Build an error whose stable code survives the kernel's failure normalisation.
 * normalizeLlmFailure (:402) trusts error.failure only when its code equals
 * error.code (both own data properties); harnessErrorCode (:471) otherwise
 * downgrades a plain Error to "UNKNOWN".
 */
function fail(message, code) {
  const err = new Error(message)
  err.code = code
  err.failure = { message, code }
  return err
}

export class CliHubAdapter {
  /**
   * @param {object}  deps
   * @param {object}  deps.config      merged plugin config
   * @param {object} [deps.logger]     console-like logger
   * @param {Function}[deps.discover]  injectable CLI scanner (offline tests)
   * @param {Function}[deps.select]    injectable manual-selection policy
   * @param {Function}[deps.runCli]    injectable backend (offline tests)
   */
  constructor({ config, logger, discover, select, runCli: backend } = {}) {
    this.config = config || {}
    this.logger = logger || console
    this._discover = discover || ((opts) => discoverClis(opts))
    this._select = select || ((cfg, entries) => selectClis(cfg, entries))
    this._run = backend || runCli
    this._entriesP = null
    this._catalogP = null
  }

  /** Drop cached discovery so the GUI "检测模型" button re-scans the machine. */
  refresh() {
    this._entriesP = null
    this._catalogP = null
    this._modelsCache?.clear()
  }

  /**
   * 「重新检索」用这个：不只清内存，还让接下来一分钟内的模型发现忽略磁盘缓存，
   * 真去跑一遍各家的列举命令。普通开关只调 refresh()，读缓存就够快。
   */
  rescan() {
    this.refresh()
    this._ignoreDiskUntil = Date.now() + 60_000
  }

  _modelCachePath() {
    const dir = this.config?.stateDir
    if (!dir) return ''
    return join(dir, 'model-cache.json')
  }

  _readModelCache(cliId, bin) {
    if (Date.now() < (this._ignoreDiskUntil ?? 0)) return null
    const path = this._modelCachePath()
    if (!path || !existsSync(path)) return null
    try {
      const all = JSON.parse(readFileSync(path, 'utf8'))
      const row = all?.[cliId]
      if (!row || row.bin !== bin) return null
      if (Date.now() - Number(row.at ?? 0) > 10 * 60 * 1000) return null
      return row
    } catch { return null }
  }

  _writeModelCache(cliId, bin, payload) {
    const path = this._modelCachePath()
    if (!path) return
    try {
      let all = {}
      if (existsSync(path)) { try { all = JSON.parse(readFileSync(path, 'utf8')) ?? {} } catch { all = {} } }
      all[cliId] = { at: Date.now(), bin, rows: payload.rows, source: payload.source ?? '', error: payload.error ?? '' }
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, JSON.stringify(all, null, 1), 'utf8')
    } catch { /* 缓存写不进去不影响这次结果 */ }
  }

  /**
   * 某家 CLI 真正的模型清单：内置表 + 该 CLI 自报 + config.extraModels，按 id 去重。
   * 面板和可选目录都走这一处，避免「面板看得到、选中却报未知模型」。
   */
  async modelsForCli(cliId, bin) {
    const driver = DRIVER_BY_ID[cliId]
    if (!driver) return { rows: [], error: '未知的 CLI' }
    if (!this._modelsCache) this._modelsCache = new Map()
    const cached = this._modelsCache.get(cliId)
    if (cached) return cached
    const promise = (async () => {
      const builtin = modelsFor(driver, this.config.extraModels).map((m) => ({
        ...m,
        source: m.note === 'config.extraModels 手动补充' ? 'manual' : 'builtin',
      }))
      // 发现结果落盘 10 分钟：perch --help 要 4 秒，不该每次开机都等它。
      // 「重新检索」会把 _ignoreDiskUntil 顶到一分钟之后，那一轮真去跑命令。
      const disk = this._readModelCache(cliId, bin)
      const probe = disk
        ? { rows: disk.rows ?? [], source: disk.source ?? '', error: disk.error ?? '' }
        : await discoverModels(cliId, { bin, timeoutMs: Number(this.config.discoverTimeoutMs) || 15000 })
      if (!disk) this._writeModelCache(cliId, bin, probe)
      const seen = new Set(builtin.map((m) => m.id))
      const reported = []
      for (const row of probe.rows ?? []) {
        if (!row?.id || seen.has(row.id)) continue
        seen.add(row.id)
        reported.push({ ...row, source: 'cli' })
      }
      return { rows: [...builtin, ...reported], source: probe.source, error: probe.error }
    })()
    this._modelsCache.set(cliId, promise)
    return promise
  }

  _entries() {
    if (!this._entriesP) this._entriesP = Promise.resolve(this._discover({ config: this.config }))
    return this._entriesP
  }

  /** Expand selected CLIs into the flat, kernel-valid model catalog. */
  async _catalog() {
    if (this._catalogP) return this._catalogP
    this._catalogP = (async () => {
      const entries = await this._entries()
      const selection = this._select(this.config, entries)
      const chosen = selection?.selected instanceof Map ? selection.selected : new Map()
      const rule = selection?.rule || '自动检索到的全部可用 CLI'
      const rows = []
      const byId = new Map()
      for (const [cliId, entry] of chosen) {
        const driver = DRIVER_BY_ID[cliId]
        if (!driver) continue
        const bin = entry?.bin || driver.defaultBin || (driver.bins[0] || '')
        const { rows: models } = await this.modelsForCli(cliId, bin)
        for (const m of models) {
          const id = encodeModelId(cliId, m.id)
          if (byId.has(id)) continue
          // per-model switch from the settings page
          const off = this.config.disabledModels?.[cliId]
          if (Array.isArray(off) && off.includes(m.id)) continue
          const detail = [
            m.description || m.note || '',
            entry?.version ? `CLI ${entry.version}` : '',
            `选取：${rule}`,
          ].filter(Boolean).join(' · ')
          const row = {
            provider: ROUTE,
            id,
            name: `[${driver.label}] ${m.name}`,
            description: detail.slice(0, 400),
            inputModalities: ['text'],
            // private fields never reach the kernel (it detaches its own shape)
            _cliId: cliId, _driver: driver, _model: m,
            _pin: m.pin ?? m.id, _bin: bin,
            _available: !!entry?.available, _probe: entry?.probe || 'manual',
          }
          rows.push(row)
          byId.set(id, row)
        }
      }
      return { rows, byId, entries, rule }
    })()
    return this._catalogP
  }

  /** Exact model lookup. Unlisted-but-decodable ids are allowed (kernel does
   *  not gate routing on catalog membership); truly unknown ids fail fast. */
  _resolveRow(catalog, model) {
    const row = catalog.byId.get(model)
    if (row) return row
    const decoded = decodeModelId(model)
    if (decoded && DRIVER_BY_ID[decoded.cliId]) {
      const driver = DRIVER_BY_ID[decoded.cliId]
      const entry = catalog.entries.find((e) => e.id === decoded.cliId)
      return {
        provider: ROUTE, id: model, name: model,
        description: 'config 手动指定的模型（未在检索目录中）',
        inputModalities: ['text'],
        _cliId: decoded.cliId, _driver: driver,
        _model: { id: decoded.modelId, name: decoded.modelId },
        _pin: decoded.modelId,
        _bin: (entry && entry.bin) || driver.defaultBin || (driver.bins[0] || ''),
        _available: !!(entry && entry.available), _probe: 'manual',
      }
    }
    throw fail(`未知的 CLI Hub 模型：${model}。请先在配置里启用该 CLI（enabledClis），或点「检测模型」重新检索。`, 'CLI_HUB_UNKNOWN_MODEL')
  }

  // ── route metadata (prepareRoutes :1867) ────────────────────────────────
  providerInfo(provider) {
    return { id: provider, name: ROUTE_LABEL }
  }

  providerRetryPolicy() {
    return undefined // kernel defaults
  }

  imageRequestPricing() {
    return undefined
  }

  // ── catalog (listModels :2086) ───────────────────────────────────────────
  async listModels(provider) {
    const { rows } = await this._catalog()
    return rows.map((r) => ({
      provider,
      id: r.id,
      name: r.name,
      description: r.description,
      inputModalities: ['text'],
    }))
  }

  // ── exact model (normalizeModelInfo :2124) ───────────────────────────────
  async resolveModel(provider, model) {
    const { byId } = await this._catalog()
    const r = byId.get(model)
    if (!r) return { provider, id: model, name: model, inputModalities: ['text'] }
    return {
      provider,
      id: model,
      name: r.name,
      description: r.description,
      // 平铺字段是内核算「切模型压缩阈值」时读的那一份；只写嵌套会被当成未知模型
      // 按 65536 兜底，老对话切过来就报 MODEL_SWITCH_COMPACTION_FAILED。
      contextWindow: Number(r._model.contextWindow) || DEFAULT_CONTEXT,
      maxTokens: Number(r._model.maxTokens) || DEFAULT_MAX_TOKENS,
      context: { contextWindow: Number(r._model.contextWindow) || DEFAULT_CONTEXT },
      defaultMaxTokens: Number(r._model.maxTokens) || DEFAULT_MAX_TOKENS,
      inputModalities: ['text'],
    }
  }

  // ── one-generation bind (prepareCall :1749, adapterStream :2323) ─────────
  async prepareCall(provider, model, signal) {
    const modelInfo = await this.resolveModel(provider, model, signal)
    const catalog = await this._catalog()
    const row = this._resolveRow(catalog, model)
    return {
      model: modelInfo,
      stream: (options) => this._stream(options, row, signal),
    }
  }

  /** The actual stream: DSH chunks (BlockAssembler :954) only. */
  async *_stream(options, row, signal) {
    // 内核标题插件的请求不是对话，桥接前言会把模型带进「分析这段记录」的方向。
    const titleRequest = readTitleRequest(options?.messages)
    const tools = this.config.toolProtocol === false || titleRequest ? [] : options?.tools
    // buildPreamble() ALWAYS contains the neutral BRIDGE_PREAMBLE. The copied
    // perch-client.js in this package defaults its own preamble to '' — without
    // this line Perch's delivery gate re-arms and fails the turn.
    const driver = row._driver
    // 只有「把任务塞进命令行参数」的驱动才受 Windows 32767 字符上限约束：
    // claude/codex 走 stdin，perch 的长任务走 --attach 转交，都不该被截。
    const argvBound = driver?.promptVia === 'argv' && driver?.usePerchClient !== true
    const cap = argvBound ? (Number(this.config.maxTaskChars) || 28000) : 400_000
    const task = titleRequest
      ? titleTask(titleRequest.payload)
      : messagesToPrompt(options?.messages, {
        preamble: buildPreamble(tools),
        forwardSystemPrompt: this.config.forwardSystemPrompt === true,
        maxTaskChars: cap,
      })
    if (!task) {
      yield { type: 'text-delta', index: 0, text: '(空任务：没有可发送的消息内容)' }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }

    let result
    try {
      result = await this._run({
        driver: row._driver,
        bin: row._bin,
        task,
        model: row._pin,
        config: this.config,
        signal: options?.signal ?? signal,
      })
    } catch (error) {
      if (error && (error.code === 'ABORTED' || error.failure?.code === 'ABORTED')) throw error
      const message = error instanceof Error ? error.message : String(error)
      throw fail(`CLI 调用失败（${row._cliId}）：${message}`, 'CLI_HUB_ERROR')
    }

    if (!result || result.ok !== true) {
      const why = result?.error || `返回 status=${result?.status} exitCode=${result?.exitCode}`
      throw fail(`CLI 未成功（${row._cliId}）：${why}`, 'CLI_MODEL_ERROR')
    }

    const parsed = parseToolCalls(result.assistantText || '')
    const text = titleRequest
      ? cleanTitle(parsed.cleanText || result.assistantText, titleRequest.payload)
      : parsed.cleanText || (parsed.toolCalls.length ? '' : '(CLI 未返回文本内容)')
    let startIndex = 0
    if (text) {
      for (const piece of splitForStream(text)) yield { type: 'text-delta', index: 0, text: piece }
      startIndex = 1 // tool calls get indices 1..n, never colliding with the text block
    }
    for (const chunk of toToolCallChunks(parsed.toolCalls, startIndex)) yield chunk

    yield {
      type: 'finish',
      reason: { kind: 'stop' }, // 'stop' KEEPS tool-call blocks (:1051); only 'max-tokens' drops them
      replayState: { response: { provider: ROUTE, model: options?.model ?? row.id } },
    }
  }

  /** Direct stream() for callers that skip prepareCall. */
  async *stream(options) {
    const catalog = await this._catalog()
    const row = this._resolveRow(catalog, options?.model)
    yield* this._stream(options, row, options?.signal)
  }
}

export { ROUTE, ROUTE_LABEL, fail }
