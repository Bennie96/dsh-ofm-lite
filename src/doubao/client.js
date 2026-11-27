/**
 * 豆包工作的 HTTP 层。
 *
 * 端点与请求体不是猜的：2026-11-27 用 CDP 在豆包网页端真实发一条消息，
 * 从 Network 面板抓下完整请求（URL、headers、body）后照抄。
 *
 *   POST /chat/completion          对话（响应固定是 SSE，body 里不需要 stream 标志）
 *   GET  /alice/commerce/sale/subscription/quota/summary/      额度概览
 *        /alice/commerce/sale/subscription/quota_balance/detail/
 *        /alice/commerce/sale/entitlement/usage_detail/
 *        /alice/commerce/usage/timeline/
 *
 * 所有请求都要带公共 query 参数（device_id / web_id / aid / pc_version …），
 * 缺失会被服务端风控拒绝。
 */
import { randomUUID } from 'node:crypto'

const BASE = 'https://www.doubao.com'

export const ENDPOINTS = {
  chat: '/chat/completion',
  chatStream: '/chat/completion',
  quotaSummary: '/alice/commerce/sale/subscription/quota/summary/',
  quotaBalance: '/alice/commerce/sale/subscription/quota_balance/detail/',
  usageDetail: '/alice/commerce/sale/entitlement/usage_detail/',
  usageTimeline: '/alice/commerce/usage/timeline/',
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36'

// 网页端设备标识：服务端只当设备指纹用，不要求与 cookie 同源。
// 不内置任何真实机器的值——公开包里带别人的指纹会被风控盯上，也泄露原作者设备信息。
// 需要固定身份时用环境变量覆盖；否则每次启动生成同形状的数字串。
function deviceIdFromEnv(name) {
  const value = String(process.env[name] ?? '').trim()
  return /^\d{10,}$/.test(value) ? value : ''
}
function randomDeviceId() {
  const buf = randomUUID().replace(/-/g, '')
  return String(BigInt(`0x${buf}`) % 10000000000000000000n).padStart(19, '0')
}
const DEVICE_ID = deviceIdFromEnv('DOUBAO_DEVICE_ID') || randomDeviceId()
const WEB_ID = deviceIdFromEnv('DOUBAO_WEB_ID') || randomDeviceId()

/** 除额度接口外，所有请求都要带的公共 query 参数。 */
export function buildQuery() {
  return new URLSearchParams({
    version_code: '20800',
    language: 'zh',
    device_platform: 'web',
    doubao_device_platform: 'web',
    aid: '497858',
    os: 'windows',
    real_aid: '497858',
    pkg_type: 'release_version',
    device_id: DEVICE_ID,
    pc_version: '3.47.4',
    doubao_pc_version: '3.47.4',
    web_id: WEB_ID,
    tea_uuid: WEB_ID,
    region: 'CN',
    sys_region: 'CN',
    samantha_web: '1',
    web_platform: 'browser',
    'use-olympus-account': '1',
    web_tab_id: randomUUID(),
    tz_name: 'Asia/Shanghai',
  }).toString()
}

/** 用户粘贴的可能是一整串 Cookie，也可能只有 sessionid 的值。 */
export function normalizeCookie(input) {
  const raw = String(input ?? '').trim().replace(/^['"]+|['"]+$/g, '')
  if (raw === '') throw new Error('缺少豆包登录态（sessionid）')
  // 从 DevTools 复制出来的值常带一层引号（`sessionid="da0a…"`），服务端会当成非法值。
  // 逐段清掉值两端的引号与空白，保留中间的整串 cookie。
  const tidy = pair => {
    const at = pair.indexOf('=')
    if (at === -1) return ''
    const name = pair.slice(0, at).trim()
    const value = pair.slice(at + 1).trim().replace(/^['"]+|['"]+$/g, '')
    return name && value ? `${name}=${value}` : ''
  }
  if (raw.includes('=')) {
    const pairs = raw.split(';').map(part => tidy(part.trim())).filter(Boolean)
    if (pairs.length) return pairs.join('; ')
  }
  return `sessionid=${raw}`
}

export function buildHeaders(cookie) {
  return {
    'user-agent': UA,
    accept: '*/*',
    'accept-language': 'zh-CN,zh;q=0.9',
    referer: `${BASE}/chat/`,
    origin: BASE,
    'content-type': 'application/json',
    // 网页端固定带这个头，服务端按它决定按字符串转义解析 SSE。
    'Agw-Js-Conv': 'str, str',
    cookie: normalizeCookie(cookie),
  }
}

async function request(url, { method = 'POST', body, cookie, signal } = {}) {
  return fetch(url, {
    method,
    headers: buildHeaders(cookie),
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  })
}

/** 业务错误不靠 HTTP 状态码：豆包一律回 200，失败写在 body 里。 */
export function bodyError(text) {
  if (!text) return ''
  if (text.includes('gateway-error')) return describeGatewayError(text)
  const trimmed = text.trim()
  if (trimmed.startsWith('event:')) {
    // SSE 里的业务错误：data: {"event_data":"{\"code\":710020702,…}","event_type":2005}
    for (const line of trimmed.split('\n')) {
      if (!line.startsWith('data:')) continue
      const payload = line.slice(5).trim()
      if (!payload || payload === '[DONE]') continue
      try {
        const frame = JSON.parse(payload)
        const inner = typeof frame.event_data === 'string' ? JSON.parse(frame.event_data) : undefined
        if (inner?.code) return `豆包拒绝（${inner.code}）：${inner.message || '无说明'}`
      } catch { /* 不是错误帧 */ }
    }
    return ''
  }
  if (!trimmed.startsWith('{')) return ''
  let parsed
  try { parsed = JSON.parse(trimmed) } catch { return '' }
  const code = parsed?.code ?? parsed?.error?.code
  if (code && code !== 0) {
    return `豆包拒绝（${code}）：${parsed?.msg || parsed?.message || parsed?.error?.message || '无说明'}`
  }
  return ''
}

/** 只读探针：不猜字段，把服务端原话带回来。 */
export async function probe(cookie, { key, botId, modeId, mode = 'chat', effort } = {}) {
  const out = []
  for (const [endpointKey, path] of Object.entries(ENDPOINTS)) {
    const isChat = endpointKey === 'chat' || endpointKey === 'chatStream'
    const url = BASE + path + (isChat ? `?${buildQuery()}` : '')
    const body = isChat
      ? buildChatBody({ key, botId, modeId, mode, effort, messages: [{ role: 'user', content: '你好' }] })
      : {}
    let status = 0
    let head = ''
    let error = ''
    try {
      const started = Date.now()
      const response = await request(url, { method: 'POST', body, cookie })
      status = response.status
      const text = await response.text().catch(() => '')
      head = text.slice(0, 260).replace(/\s+/g, ' ')
      // 200 也要看 body：登录过期、用户非法都藏在里面。
      out.push({ key: endpointKey, path, method: 'POST', status, ms: Date.now() - started, head, error: bodyError(text) })
    } catch (err) {
      error = String(err?.message ?? err)
      out.push({ key: endpointKey, path, method: 'POST', status, error })
    }
  }
  return out
}

/**
 * 对话请求体，字段照抄网页端实际发出去的那一份。
 *
 * 模型与模式写在三个地方（`model_config`、`conversation_init_ext`、`aggregate_params`），
 * 少写一处服务端就回 710020702 system error。
 */
export function buildChatBody({
  key,
  botId,
  modeId,
  mode = 'chat',
  effort,
  messages,
  conversationId,
  localConversationId,
  sectionId,
  localMessageId,
} = {}) {
  const now = Date.now()
  const text = lastUserText(messages)
  const modelKey = String(key || '0')
  const modeKey = String(modeId || (mode === 'task' ? '3' : '1'))
  const effortKey = String(effort ?? (mode === 'task' ? 10001 : 3))
  const localConv = localConversationId || `local_${String(now).slice(2)}`

  return {
    client_meta: {
      local_conversation_id: localConv,
      conversation_id: String(conversationId || ''),
      bot_id: String(botId || ''),
      last_section_id: String(sectionId || ''),
      last_message_index: null,
      local_permissions: [
        { permission_name: 'ACCESS_COARSE_LOCATION', status: 3 },
        { permission_name: 'ACCESS_FINE_LOCATION', status: 3 },
        { permission_name: 'ACCESS_BACKGROUND_LOCATION', status: 3 },
      ],
    },
    messages: [{
      local_message_id: localMessageId || randomUUID(),
      content_block: [{
        block_type: 10000,
        content: { text_block: { text, icon_url: '', icon_url_dark: '', summary: '' }, pc_event_block: '' },
        block_id: randomUUID(),
        parent_id: '',
        meta_info: [],
        extra_info: {},
        append_fields: [],
      }],
      message_status: 0,
    }],
    option: {
      send_message_scene: '',
      create_time_ms: now,
      collect_id: '',
      is_audio: false,
      answer_with_suggest: false,
      agent_mode: 2,
      tts_switch: false,
      need_deep_think: 0,
      click_clear_context: false,
      from_suggest: false,
      is_regen: false,
      is_replace: false,
      is_from_click_option: false,
      is_from_click_softlink: false,
      disable_sse_cache: false,
      select_text_action: '',
      is_select_text: false,
      resend_for_regen: false,
      scene_type: 0,
      unique_key: randomUUID(),
      start_seq: 0,
      need_create_conversation: !conversationId,
      conversation_init_option: { need_ack_conversation: true },
      conversation_init_ext: { model_item_key: modelKey, reasoning_effort: effortKey, mode_id: modeKey },
      regen_query_id: [],
      edit_query_id: [],
      regen_instruction: '',
      no_replace_for_regen: false,
      message_from: 0,
      shared_app_name: '',
      shared_app_id: '',
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: true,
      is_ai_playground: false,
      is_old_user: false,
      general_task_param: { server_do_compare: true },
      queue_client_state: { queue_enabled: false, queue_is_empty: true, queue_submit_mode: 2 },
      recovery_option: { is_recovery: false, req_create_time_sec: Math.floor(now / 1000), append_sse_event_scene: 0 },
      message_storage_type: 0,
      related_deleted_message_ids: {},
      connector_info_list: [],
      model_config: { model_item_key: modelKey, model_extra_params: {}, reasoning_effort: Number(effortKey) || 0 },
      aggregate_params: {
        mention_skill_list: '[]',
        mention_plugin_list: '[]',
        mention_ext: '[{}]',
        conversation_mode: '1',
        mode_id: modeKey,
        model_item_key: modelKey,
        agent_mode: '2',
        reasoning_effort: effortKey,
        provider_id: '',
      },
      conversation_mode: 1,
    },
    user_context: [],
    ext: {
      agent_mode: '2',
      use_deep_think: '0',
      sub_conv_firstmet_type: '1',
      general_task_param: '{"server_do_compare":true}',
      collection_id: '',
      is_finish: '1',
      conversation_init_option: '{"need_ack_conversation":true}',
      commerce_credit_config_enable: '0',
    },
  }
}

/** 网页端一条消息只带当前这句；更早的上下文靠 conversation_id 在服务端续上。 */
function lastUserText(messages) {
  const list = Array.isArray(messages) ? messages : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const message = list[i]
    if (message?.role && message.role !== 'user') continue
    const text = plainText(message?.content)
    if (text.trim()) return text
  }
  return ''
}

function plainText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(part => (typeof part === 'string' ? part : part?.text ?? '')).join('')
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text
  return ''
}

/** 把 SSE 正文按新协议拼成全文（给非流式的 test 用）。 */
export function collectSSE(text) {
  const parser = createStreamParser()
  let out = ''
  for (const line of String(text ?? '').split('\n')) {
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    for (const delta of parser.push(payload)) out += delta
  }
  return out
}

/** 一次性对话（测试出字用）。响应是 SSE，这里直接拼出全文。 */
export async function chatOnce(cookie, { key, botId, modeId, mode, effort, messages, conversationId, signal } = {}) {
  const body = buildChatBody({ key, botId, modeId, mode, effort, messages, conversationId })
  const started = Date.now()
  const response = await request(`${BASE}${ENDPOINTS.chat}?${buildQuery()}`, { method: 'POST', body, cookie, signal })
  const text = await response.text().catch(() => '')
  // 服务端即便是 200，也可能在 body 里塞一条业务错误（限流、登录过期、system error）。
  const error = bodyError(text)
  return { status: response.status, ms: Date.now() - started, text, reply: error ? '' : collectSSE(text), error }
}

/**
 * 流式对话。
 *
 * 新协议里文本是**纯增量**，出现在三处，只认这三处：
 *   - 顶层 `{"text":"…"}`（CHUNK_DELTA）
 *   - `content.content_block[].content.text_block.text`（STREAM_MSG_NOTIFY 首个 token）
 *   - `patch_op[patch_object=1].patch_value.content_block[].content.text_block.text`（STREAM_CHUNK）
 * `tts_content` 是同一段文本的朗读副本，`message.content_block` 是用户自己的话回显，两者都要跳过。
 */
export async function* chatStream(cookie, {
  key, botId, modeId, mode, effort, messages, conversationId, signal, onMeta,
} = {}) {
  const body = buildChatBody({ key, botId, modeId, mode, effort, messages, conversationId })
  const response = await request(`${BASE}${ENDPOINTS.chat}?${buildQuery()}`, { method: 'POST', body, cookie, signal })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(`豆包返回 HTTP ${response.status}：${(bodyError(text) || text).slice(0, 240)}`)
  }
  // 不是 SSE 就说明服务端没接这单（常见于登录态失效时直接回一段 JSON）。
  const type = response.headers.get('content-type') ?? ''
  if (!type.includes('event-stream')) {
    const text = await response.text().catch(() => '')
    throw new Error(bodyError(text) || `豆包返回了 ${type || '未知类型'}，不是流：${text.slice(0, 200)}`)
  }
  const reader = response.body?.getReader()
  if (!reader) return
  const decoder = new TextDecoder()
  const parser = createStreamParser()
  let buffer = ''
  let emitted = 0
  let firstFrame = ''
  let errorNote = ''
  while (true) {
    const read = await reader.read()
    if (read.done) break
    buffer += decoder.decode(read.value, { stream: true })
    let cut = buffer.indexOf('\n\n')
    while (cut !== -1) {
      const frame = buffer.slice(0, cut)
      buffer = buffer.slice(cut + 2)
      if (firstFrame === '') firstFrame = frame.replace(/\s+/g, ' ').slice(0, 200)
      // 网关错误走的是 SSE，但里面没有文本。原样抛出来，别让它变成「空回复」。
      if (frame.includes('gateway-error')) throw new Error(describeGatewayError(frame))
      // 风控/限流也走 SSE：event_type 2005 带 710022002「当前服务访问频繁」。
      // 这种帧里没有文本，会伪装成「空回复」，所以这里直接翻成人话抛出去。
      if (frame.includes('710022002')) throw new Error('豆包当前限流（710022002：当前服务访问频繁），过一两分钟再试')
      // 会话建立时带回 conversation_id / section_id：下一轮必须带上，否则等于每轮开新会话。
      if (frame.includes('ack_client_meta') && typeof onMeta === 'function') {
        try {
          const ack = JSON.parse(frame.split('\n').find(line => line.startsWith('data:'))?.slice(5).trim() ?? '{}')?.ack_client_meta
          if (ack?.conversation_id) onMeta({ conversationId: String(ack.conversation_id), sectionId: String(ack.section_id ?? '') })
        } catch { /* ack 结构变了不算错 */ }
      }
      // 业务错误帧（710020702 system error 之类）留在 errorNote 里，最后统一翻成人话。
      const frameError = bodyError(frame)
      if (frameError) errorNote = frameError
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '' || payload === '[DONE]') continue
        for (const delta of parser.push(payload)) { emitted += 1; yield delta }
      }
      cut = buffer.indexOf('\n\n')
    }
  }
  if (emitted === 0) {
    throw new Error(errorNote || `豆包没有返回任何文本（登录态可能不完整，或该模型不支持此接口）；首帧：${firstFrame || '（空流）'}`)
  }
}

/** 把 `event: gateway-error` 那段 JSON 里的人话挑出来。 */
export function describeGatewayError(frame) {
  const dataLine = frame.split('\n').find(line => line.startsWith('data:'))
  if (!dataLine) return '豆包网关拒绝：未知错误'
  let parsed
  try { parsed = JSON.parse(dataLine.slice(5).trim()) } catch { return `豆包网关拒绝：${dataLine.slice(5).trim().slice(0, 200)}` }
  const message = String(parsed?.message ?? '')
  const code = String(parsed?.code ?? '')
  const inner = message.match(/message=\[([^\]]+)\]/)?.[1]
  const cause = message.match(/cause\)\d+: ([^\n]+)/)?.[1]
  return `豆包网关拒绝${code ? `（${code}）` : ''}：${inner || cause || message.slice(0, 200) || '无说明'}`
}

/** 新协议的增量解析：只取模型输出的增量文本。 */
export function createStreamParser() {
  return {
    push(payload) {
      let obj
      try { obj = JSON.parse(payload) } catch { return [] }
      const out = []
      const take = value => { if (typeof value === 'string' && value !== '') out.push(value) }
      take(obj?.text)
      for (const block of obj?.content?.content_block ?? []) take(block?.content?.text_block?.text)
      for (const op of obj?.patch_op ?? []) {
        if (Number(op?.patch_object) !== 1) continue
        for (const block of op?.patch_value?.content_block ?? []) take(block?.content?.text_block?.text)
        take(op?.patch_value?.text)
      }
      return out
    },
  }
}

/** 额度概览：把响应里像「额度」的数字挑出来，字段名原样带回。 */
export function extractQuota(json) {
  const numbers = []
  const walk = (node, path, depth) => {
    if (depth > 8 || node === null || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach((item, index) => walk(item, `${path}[${index}]`, depth + 1)); return }
    for (const [key, value] of Object.entries(node)) {
      const next = path === '' ? key : `${path}.${key}`
      if (typeof value === 'number' && /quota|credit|point|remain|total|used|balance|left|amount/i.test(key)) {
        numbers.push({ key: next, value })
      } else if (typeof value === 'object') {
        walk(value, next, depth + 1)
      }
    }
  }
  walk(json, '', 0)
  return { numbers: numbers.slice(0, 40), raw: json }
}

export async function quotaRaw(cookie, { signal } = {}) {
  const response = await request(BASE + ENDPOINTS.quotaSummary, { method: 'POST', body: {}, cookie, signal })
  const text = await response.text().catch(() => '')
  let json
  try { json = JSON.parse(text) } catch { json = undefined }
  return { status: response.status, text, json }
}
