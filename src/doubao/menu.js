/**
 * 从豆包客户端自己的配置里读模型表与 bot_id。
 *
 * 客户端把服务端下发的菜单（menuConfV2）缓存在
 * `User Data/Default/Preferences` → `saman.local_storage_for_web['frontend-request-cache']` 里，
 * 里面每个模型的 `model_item_key` 就是请求体该填的那个键，`tag_list` 里带着服务端给的倍率文案。
 *
 * 读不到不算失败：调用方回退到 models.js 的静态表。
 */
import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'

const PROFILE_CANDIDATES = [
  process.env.DOUBAO_PROFILE_DIR,
  join(process.env.LOCALAPPDATA ?? '', 'Doubao', 'User Data', 'Default'),
  join(process.env.LOCALAPPDATA ?? '', 'Doubao', 'User Data', 'Profile 3'),
  join(process.env.APPDATA ?? '', 'Doubao', 'User Data', 'Default'),
].filter(Boolean)

/** 找得到就返回 Preferences 的绝对路径，找不到返回 ''。 */
export function findPreferences() {
  for (const dir of PROFILE_CANDIDATES) {
    const file = join(dir, 'Preferences')
    if (existsSync(file)) return file
  }
  return ''
}

/** 深度遍历，找第一个键名等于 want 的对象。JSON 字符串会被就地解析一层。 */
function deepFind(node, want, depth = 0) {
  if (depth > 14 || node === null || node === undefined) return undefined
  if (typeof node === 'string') {
    if (!node.includes(`"${want}"`)) return undefined
    try { return deepFind(JSON.parse(node), want, depth + 1) } catch { return undefined }
  }
  if (typeof node !== 'object') return undefined
  if (Object.hasOwn(node, want)) return node[want]
  for (const value of Object.values(node)) {
    const hit = deepFind(value, want, depth + 1)
    if (hit !== undefined) return hit
  }
  return undefined
}

function ratioOf(tags) {
  if (!Array.isArray(tags)) return null
  for (const tag of tags) {
    const text = String(tag?.text ?? '')
    const match = text.match(/([\d.]+)\s*x/i)
    if (match) return Number(match[1])
  }
  return null
}

function tagTexts(tags) {
  if (!Array.isArray(tags)) return []
  return tags.map(tag => String(tag?.text ?? '')).filter(Boolean)
}

/** 把 menuConfV2 的形状差异抹平：model_list 可能是数组，也可能是 {item_list:[…]}。 */
function itemListOf(menu) {
  const raw = menu?.model_list ?? menu?.modelList ?? []
  if (Array.isArray(raw)) return raw
  if (Array.isArray(raw?.item_list)) return raw.item_list
  if (Array.isArray(menu?.use_mode_model_list)) return menu.use_mode_model_list
  return []
}

/** 读客户端的模型表。返回 { models, botId, source }；读不到时 models 为空。 */
export function readClientMenu() {
  const file = findPreferences()
  if (!file) return { models: [], botId: '', source: 'none' }
  let pref
  try { pref = JSON.parse(readFileSync(file, 'utf8')) } catch { return { models: [], botId: '', source: 'unreadable' } }

  const cache = pref?.saman?.local_storage_for_web?.['frontend-request-cache']
  let menu
  try {
    menu = deepFind(typeof cache === 'string' ? JSON.parse(cache) : cache, 'menuConfV2')
  } catch { menu = undefined }

  const items = itemListOf(menu)
  const models = []
  for (const item of items) {
    const key = String(item?.model_item_key ?? item?.item_id ?? '')
    if (!key) continue
    const modes = Array.isArray(item?.conversation_mode_list) ? item.conversation_mode_list : []
    const modeId = String(item?.default_mode ?? '')
    models.push({
      key,
      itemId: String(item?.item_id ?? ''),
      name: String(item?.name ?? key),
      // 「对话」模式（mode_id=1）的模型走普通对话；带 office/creation 的属于「工作任务」，会烧付费额度
      mode: modes.includes('chat') && !modes.includes('office') ? 'chat' : 'task',
      modeId,
      ratio: ratioOf(item?.tag_list),
      tags: tagTexts(item?.tag_list),
      ctx: Number(item?.model_extra_params?.total_window_size ?? 0) || null,
      efforts: (item?.reasoning_effort_config?.option_list ?? []).map(option => ({
        level: Number(option?.level),
        name: String(option?.name ?? ''),
      })),
      defaultEffort: Number(item?.reasoning_effort_config?.default_level ?? 0) || null,
    })
  }

  let botId = ''
  try {
    // bot_id 藏在多层转义过的字符串里（reqArguments / request 字段），用宽松的文本匹配取。
    const raw = readFileSync(file, 'utf8')
    botId = raw.match(/bot_id[^0-9]{0,14}(\d{10,})/)?.[1] ?? ''
  } catch { botId = '' }

  return { models, botId, source: models.length ? 'client' : 'empty', file }
}
