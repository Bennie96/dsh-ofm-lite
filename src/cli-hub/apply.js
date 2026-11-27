/**
 * CLI Hub — merged into our-free-model.
 *
 * Same registration contract as the standalone `dsh-cli-hub` plugin: one
 * structural LlmAdapter on route `cli-hub`, model ids encoded as
 * `<cliId>::<modelId>`, and the prompt-level tool chain from tool-protocol.js.
 * Entry point changed only in name and in how the config is handed over.
 *
 * On top of the standalone plugin this adds the two things a settings page
 * needs: a snapshot (every CLI, its models, and each row's on/off state) and a
 * toggle that mutates the live config the adapter already holds.
 */
import { ROUTE, ROUTE_LABEL, DRIVERS, DRIVER_BY_ID, modelsFor } from './registry.js'
import { CliHubAdapter } from './adapter.js'
import { installSpawnLog, readSpawnLog, clearSpawnLog } from './spawn-log.js'
import { resolveDshHome, DATA_DIR_NAME } from '../store.js'
import { join } from 'node:path'

export const CLI_ROUTE = ROUTE
export const CLI_ROUTE_LABEL = ROUTE_LABEL

export const DEFAULT_CLI_CONFIG = {
  enabledClis: [],
  disabledClis: [],
  disabledModels: {},
  binOverrides: {},
  extraModels: [],
  perchCmd: 'D:\\AI-Models\\Perch\\perch.cmd',
  perchBin: '',
  realAuth: '',
  stateDir: '',
  effort: 'off',
  mode: 'ask',
  timeoutMs: 120000,
  // `perch run` 从命令行参数收任务，Windows 上限 32767 字符；28000 是留了余量的天花板。
  maxTaskChars: 28000,
  forwardSystemPrompt: false,
  toolProtocol: true,
}

function mergeCliConfig(raw) {
  const merged = { ...DEFAULT_CLI_CONFIG, ...(raw || {}) }
  if (!merged.stateDir) {
    // 运行状态放 ~/.dsh 下，不落在包目录里：包目录现在要能原样打包分发，
    // 日志、任务留档、perch 的 home 都不该成为包的一部分。
    merged.stateDir = join(resolveDshHome(), DATA_DIR_NAME, '_state', 'cli-hub')
  }
  return merged
}

/** Trim the config down to what the settings page is allowed to write back. */
export function cliConfigPatch(config) {
  return {
    enabledClis: [...(config.enabledClis ?? [])],
    disabledClis: [...(config.disabledClis ?? [])],
    disabledModels: { ...(config.disabledModels ?? {}) },
    binOverrides: { ...(config.binOverrides ?? {}) },
    extraModels: [...(config.extraModels ?? [])],
  }
}

/**
 * State for the two-column page: every driver in the registry, whether the
 * machine actually has it, and each model's switch. A model row is on unless
 * it sits in `disabledModels[cliId]`; a CLI row is on unless it sits in
 * `disabledClis` (empty `enabledClis` means auto: everything discovered runs).
 */
export async function cliHubSnapshot(adapter, config) {
  const entries = await adapter._entries().catch(() => [])
  const entryById = new Map((entries ?? []).map(e => [e.id, e]))
  const auto = (config.enabledClis ?? []).length === 0
  const disabledClis = new Set(config.disabledClis ?? [])
  const disabledModels = config.disabledModels ?? {}
  const manual = new Set((config.extraModels ?? []).map(m => `${m.cli}${'::'}${m.id}`))
  const clis = await Promise.all(DRIVERS.map(async driver => {
    const entry = entryById.get(driver.id)
    const on = auto ? !disabledClis.has(driver.id) : (config.enabledClis ?? []).includes(driver.id)
    const offModels = new Set(disabledModels[driver.id] ?? [])
    const bin = entry?.bin || driver.defaultBin || driver.bins?.[0] || ''
    // 与可选目录同一来源：内置表 + CLI 自报 + 手动补充
    const found = await adapter.modelsForCli(driver.id, bin).catch(error => ({ rows: [], error: String(error?.message ?? error) }))
    const models = (found.rows ?? []).map(m => ({
      id: m.id,
      name: m.name,
      note: m.note ?? m.description ?? '',
      pin: m.pin ?? m.id,
      on: !offModels.has(m.id),
      // manual 行可删；CLI 自带的（builtin/cli）只能关开关。
      manual: manual.has(`${driver.id}${'::'}${m.id}`),
      source: m.source ?? 'builtin',
    }))
    return {
      id: driver.id,
      label: driver.label ?? driver.id,
      bin: entry?.bin ?? '',
      available: !!entry?.available,
      version: entry?.version ?? '',
      probe: entry?.probe ?? 'manual',
      on,
      models,
      discoverSource: found?.source ?? '',
      discoverError: found?.error ?? '',
    }
  }))
  return {
    route: ROUTE,
    mode: auto ? 'auto' : 'manual',
    toolProtocol: config.toolProtocol !== false,
    clis,
  }
}

/**
 * Flip one CLI or one model. Mutates the shared config object in place, then
 * drops the discovery cache so the next listModels() sees the new selection.
 */
export function cliHubToggle(adapter, config, patch) {
  const cliId = String(patch?.cliId ?? '')
  if (!DRIVERS.some(d => d.id === cliId)) throw new Error(`未知的 CLI：${cliId}`)
  const modelId = patch?.modelId === undefined || patch?.modelId === null || patch?.modelId === ''
    ? null
    : String(patch.modelId)
  const on = patch?.on === true

  if (modelId === null) {
    const disabled = new Set(config.disabledClis ?? [])
    if (on) disabled.delete(cliId)
    else disabled.add(cliId)
    config.disabledClis = [...disabled]
    // Auto mode plus the disabled list is the whole truth; keep enabledClis empty
    // so a CLI installed later shows up without the user hunting for a switch.
    config.enabledClis = []
  } else {
    const next = { ...(config.disabledModels ?? {}) }
    const offModels = new Set(next[cliId] ?? [])
    if (on) offModels.delete(modelId)
    else offModels.add(modelId)
    next[cliId] = [...offModels]
    config.disabledModels = next
  }

  adapter.refresh()
  return cliHubSnapshot(adapter, config)
}

/**
 * 一键开/关某家 CLI 下的全部模型。
 *
 * opencode 这类会自报五十来条模型，逐行点开关不现实：这里直接把该 CLI 的
 * `disabledModels` 名单整个替换——关＝写入当前快照里的所有模型 id，开＝清空
 * 名单（顺带把将来新冒出来的模型也算作开）。
 */
export async function cliHubSetAllModels(adapter, config, patch) {
  const cliId = String(patch?.cliId ?? '')
  if (!DRIVERS.some(d => d.id === cliId)) throw new Error(`未知的 CLI：${cliId}`)
  const on = patch?.on === true
  const before = await cliHubSnapshot(adapter, config)
  const row = (before.clis ?? []).find(c => c.id === cliId)
  if (!row) throw new Error(`未知的 CLI：${cliId}`)
  const ids = (row.models ?? []).map(m => m.id)
  const next = { ...(config.disabledModels ?? {}) }
  next[cliId] = on ? [] : ids
  config.disabledModels = next
  adapter.refresh()
  return cliHubSnapshot(adapter, config)
}

/**
 * 手动加一个模型（落进 config.extraModels，并被 cliConfigPatch 写回 settings）。
 * CLI 自带模型不许重复加：那种情况应该直接打开它那一行的开关。
 */
export async function cliHubAddModel(adapter, config, patch) {
  const cliId = String(patch?.cli ?? patch?.cliId ?? '')
  const driver = DRIVER_BY_ID[cliId]
  if (!driver) throw new Error(`未知的 CLI：${cliId}`)
  const id = String(patch?.id ?? '').trim()
  if (id === '') throw new Error('模型 id 不能为空')
  if (id.includes('::')) throw new Error('模型 id 里不能出现 "::"')
  if (modelsFor(driver, []).some(m => m.id === id)) throw new Error(`${driver.label} 自带的模型 ${id} 已存在，直接打开它的开关即可`)
  // CLI 自己报上来的那些也算「已经存在」，不必再手动补一条重复的。
  const entries = await adapter._entries().catch(() => [])
  const bin = entries.find(e => e.id === cliId)?.bin || driver.defaultBin || driver.bins?.[0] || ''
  const found = await adapter.modelsForCli(cliId, bin).catch(() => ({ rows: [] }))
  if ((found.rows ?? []).some(m => m.id === id)) throw new Error(`${driver.label} 已经提供模型 ${id}，直接打开它那一行的开关即可`)
  const extras = [...(config.extraModels ?? [])]
  if (extras.some(m => m.cli === cliId && m.id === id)) throw new Error(`这个模型已经在列表里：${id}`)
  extras.push({
    cli: cliId,
    id,
    name: String(patch?.name ?? '').trim() || id,
    pin: String(patch?.pin ?? '').trim() || id,
    description: '面板手动添加',
  })
  config.extraModels = extras
  adapter.refresh()
  return cliHubSnapshot(adapter, config)
}

/** 删掉一个手动添加的模型。 */
export function cliHubRemoveModel(adapter, config, patch) {
  const cliId = String(patch?.cli ?? patch?.cliId ?? '')
  const id = String(patch?.id ?? patch?.modelId ?? '').trim()
  const extras = config.extraModels ?? []
  const next = extras.filter(m => !(m.cli === cliId && m.id === id))
  if (next.length === extras.length) throw new Error(`${id} 不是手动添加的模型；CLI 自带的只能在那一行关掉开关`)
  config.extraModels = next
  // 顺带把它从黑名单里摘掉，免得以后同名模型一加进来就是关着的。
  const offModels = { ...(config.disabledModels ?? {}) }
  if (Array.isArray(offModels[cliId])) offModels[cliId] = offModels[cliId].filter(x => x !== id)
  config.disabledModels = offModels
  adapter.refresh()
  return cliHubSnapshot(adapter, config)
}

/**
 * Mount the CLI hub on the given ctx.
 * `config` is the `cliHub` section of this plugin's config; `hooks.registry`
 * receives the adapter so the settings page can list CLIs and models.
 */
export function applyCliHub(ctx, config, hooks = {}) {
  const logger = ctx.logger ?? console
  const settings = mergeCliConfig(config)
  installSpawnLog(settings.stateDir, logger)
  const adapter = new CliHubAdapter({
    config: settings,
    logger,
    discover: settings.__discover,
    select: settings.__select,
    runCli: settings.__runCli,
  })

  // 宿主对 llm 的注册能力不是每套组合都齐（headless、测试宿主），逐步容错：
  // 哪一步不被接受就记一条 warn，剩下的继续，最差也保留控制页可读。
  let registration = null
  try {
    registration = ctx.llm.registerAdapter([CLI_ROUTE], adapter)
  } catch (error) {
    logger.warn?.(`our-free-model: CLI hub 注册适配器失败（模型选择器里不会有 cli-hub）：${error?.message ?? error}`)
  }

  const settingsNs = ctx.fiber?.entry?.options?.id ?? 'our-free-model'
  try {
    ctx.llm.registerConfigurableProviders?.([
      { provider: CLI_ROUTE, displayName: CLI_ROUTE_LABEL, settingsNs, settingsPath: [] },
    ])
  } catch (error) {
    logger.warn?.(`our-free-model: CLI hub 注册可配置提供方失败：${error?.message ?? error}`)
  }

  try {
    ctx.llm.registerModelDiscovery?.(settingsNs, async () => {
    adapter.refresh()
    const models = await adapter.listModels(CLI_ROUTE)
    const entries = await adapter._entries().catch(() => [])
    logger.info?.(`our-free-model: cli-hub 检索到 ${entries.filter((e) => e.available).length} 个 CLI，目录 ${models.length} 个模型`)
    return models.map((m) => ({
      id: m.id,
      name: m.name,
      contextWindow: 262144,
      maxTokens: 8192,
      inputModalities: ['text'],
    }))
    })
  } catch (error) {
    logger.warn?.(`our-free-model: CLI hub 注册模型检测失败：${error?.message ?? error}`)
  }

  ctx.on?.('loader/volatile-update', () => {
    try { registration.replace?.([CLI_ROUTE]) } catch { /* best effort */ }
  })

  const mounted = {
    adapter,
    config: settings,
    route: CLI_ROUTE,
    list: () => cliHubSnapshot(adapter, settings),
    toggle: (patch) => cliHubToggle(adapter, settings, patch),
    setAllModels: (patch) => cliHubSetAllModels(adapter, settings, patch),
    addModel: (patch) => cliHubAddModel(adapter, settings, patch),
    removeModel: (patch) => cliHubRemoveModel(adapter, settings, patch),
    rescan: async () => { adapter.rescan ? adapter.rescan() : adapter.refresh(); return cliHubSnapshot(adapter, settings) },
    patch: () => cliConfigPatch(settings),
    spawnLog: limit => readSpawnLog(settings.stateDir, limit),
    clearSpawnLog: () => clearSpawnLog(settings.stateDir),
  }

  if (hooks.registry) hooks.registry(mounted)

  adapter.listModels(CLI_ROUTE).then((models) => {
    logger.info?.(`our-free-model: CLI hub 路由 "${CLI_ROUTE}" 已注册，${models.length} 个模型，toolProtocol=${settings.toolProtocol !== false}`)
  }).catch((e) => {
    logger.warn?.(`our-free-model: CLI hub 首次检索失败（不影响注册）：${e?.message ?? e}`)
  })

  return mounted
}
