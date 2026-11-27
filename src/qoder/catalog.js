/**
 * Qoder 模型目录（国际版 + 中国版）：把上游 `/algo/api/v2/model/list` 的结果
 * 并入 pack 的兜底表。
 *
 * 为什么放在插件这一侧：`vendor/channel-pack/pack.js` 会被「更新渠道配置」整文件
 * 覆盖，任何写进它的目录逻辑都活不过一次更新（先前 Gemini 与 Qoder 的补丁都是
 * 这样丢的）。这里在 `pack.apply` 之前拦住 `llm.registerAdapter`，拿到适配器后把
 * 远端条目并进 `product.fallbackModels` / `fallbackIndex` —— 适配器自己的
 * `listModels / listAllModels / resolveModel` 就会自动读到新值，不必改它的任何
 * 一行代码。
 *
 * 两个产品走的是不同的算法网关（同一个 WASM 签名）：
 *   国际版 `qoder`    → https://api3.qoder.sh/algo/api/v2/model/list
 *   中国版 `qodercn`  → https://gateway.qoder.com.cn/algo/api/v2/model/list
 *
 * 早期 CN 账号的 plan 把绝大多数模型标 `enable: false`，按上游过滤后只剩一两条，
 * 所以当时没接；开了会员后目录恢复到 12 条，正常接入。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fetchQoderCatalog } from './wasm.js'

const STATE_PATH = path.join(os.homedir(), '.dsh', 'channel-pack', 'state.json')
const CACHE_DIR = path.join(os.homedir(), '.dsh', 'our-free-model')
const LOG_PATH = path.join(CACHE_DIR, 'qoder-catalog.log')
const TTL_MS = 10 * 60 * 1000
const HOOKED = new WeakSet()

/** 每个产品的目录来源。`base` 是签名用的 host，也是网关地址。 */
const PRODUCTS = [
  { id: 'qoder', base: 'https://api3.qoder.sh' },
  { id: 'qodercn', base: 'https://gateway.qoder.com.cn' },
]

/** 目录这条线的自有日志：宿主的 logger 在桌面端不好找，这里给个能直接看的文件。 */
function note(text) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true })
    fs.appendFileSync(LOG_PATH, `${new Date().toISOString()} ${text}\n`)
  } catch { /* 日志写不进去不影响主流程 */ }
}

/** 从账号状态文件里找指定产品的 credentialRef。 */
function readCredentialRef(provider) {
  try {
    const state = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'))
    const accounts = Array.isArray(state?.accounts) ? state.accounts : []
    const hit = accounts.find(entry => entry?.provider === provider && typeof entry.credentialRef === 'string')
    return hit?.credentialRef ?? ''
  } catch {
    return ''
  }
}

function cachePathFor(provider) {
  return path.join(CACHE_DIR, `${provider}-catalog.json`)
}

/** 读上一次成功拉到的目录，开局先顶上，别让一次网络失败就把模型表打回静态。 */
function readCatalogCache(provider) {
  try {
    const cache = JSON.parse(fs.readFileSync(cachePathFor(provider), 'utf8'))
    return Array.isArray(cache?.models) && cache.models.length > 0 ? cache.models : undefined
  } catch {
    return undefined
  }
}

function writeCatalogCache(provider, models) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true })
    fs.writeFileSync(cachePathFor(provider), JSON.stringify({ fetchedAt: Date.now(), models }, null, 1))
  } catch { /* 缓存写不进去不影响本次结果 */ }
}

/** 远端条目 → pack 兜底表的条目形状。 */
function toFallbackEntry(model) {
  const entry = { id: model.id, name: model.name }
  if (model.contextWindow !== undefined) entry.contextWindow = model.contextWindow
  if (model.supportsImage !== undefined) entry.supportsImage = model.supportsImage
  if (model.supportsThinking !== undefined) entry.supportsThinking = model.supportsThinking
  // pack 的展示名读 `priceFactor`（不是 `costMultiplier`，那是 Lobster 的字段）。
  if (model.costMultiplier !== undefined) entry.priceFactor = model.costMultiplier
  if (model.thinkingConfig !== undefined) {
    // `efforts` 存 wire 值：`max` 在 Qoder 侧要发成 `xhigh`。
    const options = model.thinkingConfig.options ?? []
    entry.efforts = options.map(option => option.openclawLevel ?? option.level)
    entry.supportsDisable = options.some(option => option.openclawLevel === 'off')
    const defaultOption =
      options.find(option => option.level === model.thinkingConfig.defaultLevel) ?? options[0]
    if (defaultOption !== undefined) {
      entry.defaultEffort = defaultOption.openclawLevel ?? defaultOption.level
    }
  }
  return entry
}

/**
 * 把远端目录合并进适配器的兜底表。
 *
 * 顺序按上游来；上游没有、而本地静态表还留着的 id 追加在后面 —— 上游临时把某个
 * 模型标 `enable: false` 时，用户至少还能看到它，而不是从菜单里凭空消失。
 */
function mergeIntoAdapter(adapter, models) {
  const product = adapter?.product
  if (product === undefined || !Array.isArray(product.fallbackModels)) return 0
  const merged = models.map(toFallbackEntry)
  const seen = new Set(merged.map(model => model.id))
  for (const model of product.fallbackModels) {
    if (!seen.has(model.id)) {
      merged.push(model)
      seen.add(model.id)
    }
  }
  product.fallbackModels = merged
  adapter.fallbackIndex = new Map(merged.map(model => [model.id, model]))
  return merged.length
}

export function installQoderCatalog(scoped, { logger } = {}) {
  const llm = scoped?.llm
  if (llm === undefined || HOOKED.has(llm)) return
  const original = llm.registerAdapter
  if (typeof original !== 'function') return

  /** 每个产品独立的缓存与在途请求状态。 */
  const states = new Map(
    PRODUCTS.map(spec => [spec.id, { spec, fetchedAt: 0, inflight: undefined, models: undefined, adapter: undefined }]),
  )

  const refresh = async (state) => {
    const { spec } = state
    state.models ??= readCatalogCache(spec.id)
    // 已有可用目录（缓存或上一次拉取）：先并进表，网络那步随后再刷新。
    if (state.models !== undefined && state.models.length > 0) {
      mergeIntoAdapter(state.adapter, state.models)
      if (Date.now() - state.fetchedAt < TTL_MS) return state.models.length
    }
    state.inflight ??= (async () => {
      try {
        const credentialRefName = readCredentialRef(spec.id)
        if (credentialRefName.length === 0) {
          note(`${spec.id}: credentialRef 为空，跳过（state.json 里没有该产品账号？）`)
          return 0
        }
        // 内核的 `resolve` 要 branded ref；拿不到那个模块时退回裸字符串，
        // 让缺依赖的组合至少还能跑（失败只影响目录，不影响对话）。
        let ref = credentialRefName
        try {
          const { credentialRef } = await import('@deepseek-ai/dsh-credentials')
          ref = credentialRef(credentialRefName)
        } catch { /* 裸字符串退路 */ }
        const resolved = await scoped.credentials.resolve(ref)
        if (resolved?.value === undefined) {
          note(`${spec.id}: 凭据解析为空`)
          return 0
        }
        const credential = JSON.parse(resolved.value)
        const models = await fetchQoderCatalog(
          {
            id: spec.id,
            catalogBase: spec.base,
            clientMetadata: {
              client_type: '5',
              business_product: 'cli',
              business_type: 'agent',
              scene: 'assistant',
              ...state.adapter?.product?.clientMetadata,
            },
          },
          credential,
        )
        if (models.length === 0) {
          note(`${spec.id}: 上游目录为空（credentialRef=${credentialRefName}）`)
          return 0
        }
        state.models = models
        state.fetchedAt = Date.now()
        writeCatalogCache(spec.id, models)
        note(`${spec.id}: 拉取成功 ${models.length} 条，含 qmodel_latest=${models.some(model => model.id === 'qmodel_latest')}`)
        return mergeIntoAdapter(state.adapter, models)
      } catch (error) {
        const reason = String(error?.message ?? error)
        note(`${spec.id}: 拉取失败 ${reason}`)
        logger?.warn?.(`our-free-model: ${spec.id} catalog refresh failed (${reason})`)
        return 0
      } finally {
        state.inflight = undefined
      }
    })()
    return state.inflight
  }

  llm.registerAdapter = function registerAdapterWithQoderCatalog(providers, adapter) {
    const result = original.apply(this, [providers, adapter])
    try {
      const ids = Array.isArray(providers) ? providers : [providers]
      // 只认这产品的 id：2.8.9 的 QODER 产品里没有 `catalogBase`（那是我们上一版
      // 打进 pack 的字段），网关地址在这里按产品写死，不能用它当前提条件。
      const matched = PRODUCTS.find(spec => ids.includes(spec.id) && adapter?.product?.id === spec.id)
      if (matched !== undefined) {
        const state = states.get(matched.id)
        state.adapter = adapter
        note(`${matched.id}: 适配器已注册，开始拉目录（providers=${ids.join(',')}）`)
        void refresh(state)
      }
    } catch (error) {
      logger?.warn?.(`our-free-model: qoder catalog hook failed (${String(error?.message ?? error)})`)
    }
    return result
  }
  HOOKED.add(llm)
}
