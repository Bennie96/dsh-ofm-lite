/**
 * 豆包工作的模型表（兜底快照）。
 *
 * 首选不读这张表：`menu.js` 会从豆包客户端的配置缓存里读出服务端下发的菜单
 * （menuConfV2），那里每条都带 `model_item_key` 和 `tag_list` 里的真实倍率。
 * 只有客户端没装、或者配置文件读不出来时，才回落到这里。
 *
 * 下面这份是 2026-11-19 从本机客户端缓存抄下来的快照，`id` 就是 `model_item_key`。
 */

export const ROUTE = 'doubao'
export const ROUTE_LABEL = '豆包工作'

const CTX = 262144
const MAX_TOKENS = 8192

/** id 必须是 `model_item_key`，服务端按它选模型；`mode` 决定走对话还是工作任务。 */
export const MODELS = [
  { id: '0', name: '快速', mode: 'chat', modeId: '1', ctx: CTX, ratio: null, note: '对话模式，不烧付费额度' },
  { id: '3', name: '专家', mode: 'chat', modeId: '1', ctx: CTX, ratio: null, note: '对话模式的专家档' },
  { id: '9', name: '自动', mode: 'task', modeId: '3', ctx: 300000, ratio: null, note: '服务端按任务自动选模型，标签「小额免费」' },
  { id: 'seed-lite-7b', name: '豆包 2.1 Lite', mode: 'task', modeId: '3', ctx: 256000, ratio: 0.01, note: '限时优惠 0.01x' },
  { id: '5', name: '豆包 2.1 Pro', mode: 'task', modeId: '3', ctx: 256000, ratio: 0.65, note: '0.65x' },
  { id: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash', mode: 'task', modeId: '3', ctx: 300000, ratio: 0.01, note: '限时优惠 0.01x' },
  { id: 'person-deepseek-v4-pro-ga-260813', name: 'DeepSeek V4 Pro', mode: 'task', modeId: '3', ctx: 300000, ratio: 0.46, note: '0.46x' },
  { id: 'person-kimi-k3-261111', name: 'Kimi K3', mode: 'task', modeId: '3', ctx: 300000, ratio: 1.48, note: '1.48x' },
  { id: 'person-kimi-k3-1-pro-261111', name: 'Kimi K3.1 Pro', mode: 'task', modeId: '3', ctx: 300000, ratio: 0.95, note: '0.95x' },
  { id: 'person-kimi-k3-1-pro-highspeed-261111', name: 'Kimi K3.1 Pro 高速', mode: 'task', modeId: '3', ctx: 300000, ratio: 1.44, note: '1.44x' },
  { id: 'person-glm-5-3-261111', name: 'GLM 5.3', mode: 'task', modeId: '3', ctx: 300000, ratio: 0.8, note: '0.80x' },
  { id: 'person-glm-5-3-flash-261111', name: 'GLM 5.3 Flash', mode: 'task', modeId: '3', ctx: 300000, ratio: 0.08, note: '0.08x' },
  { id: 'person-qwen3-8-max', name: 'Qwen 3.8 Max', mode: 'task', modeId: '3', ctx: 300000, ratio: 0.74, note: '0.74x' },
  { id: 'person-qwen3-8-flash', name: 'Qwen 3.8 Flash', mode: 'task', modeId: '3', ctx: 300000, ratio: 0.05, note: '0.05x' },
  { id: 'person-qwen4-max', name: 'Qwen 4 Max', mode: 'task', modeId: '3', ctx: 300000, ratio: 0.47, note: '新上线 0.47x' },
]

export const DEFAULT_MODEL = '0'

export function modelById(id) {
  return MODELS.find(model => model.id === id) ?? null
}

export function modelMeta(id) {
  const hit = modelById(id)
  return { contextWindow: hit?.ctx ?? CTX, maxTokens: MAX_TOKENS }
}
