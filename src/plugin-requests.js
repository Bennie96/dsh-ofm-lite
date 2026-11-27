/**
 * 内核插件发起的「非对话式」请求。
 *
 * DSH 的会话标题插件（`dsh-session-title-llm` / `-all-prompts-llm`）会用当前选中的
 * 模型发一次极小的请求，正文固定是
 *
 *   Generate the session title from this JSON array of human messages:
 *   [{"seq":10,"text":"你好"}]
 *
 * 内核拿它**第一行**当标题（`titleFromOutput`），后面的解释会被丢掉——偶尔也会
 * 被渲染出来，于是用户看到一段「数组里只有一条消息，标题只能落在问候本身」的
 * 元讨论。这类请求不是对话，套上「转发的对话记录、回答最后一条用户消息」那层
 * 桥接前言只会让它开始分析任务本身。
 *
 * 所以这里做两件事：认出这类请求，换成「只输出一行标题」的直给指令；再把模型
 * 爱加的「会话标题：」「**」之类前缀剥掉。
 */

/** 内核构造标题提示词时的固定前缀，逐字取自 asar。 */
export const TITLE_MARKER = 'Generate the session title from this JSON array of human messages:'

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (block && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n')
}

/**
 * 是不是标题请求。只看最后一条 user 消息：内核保证这类请求只有一条消息。
 * @returns {{payload: string} | null} `payload` 就是那串 `[{"seq":…}]`。
 */
export function readTitleRequest(messages) {
  if (!Array.isArray(messages)) return null
  let last = null
  for (const message of messages) if (message?.role === 'user') last = message
  if (!last) return null
  const text = textOfContent(last.content)
  const at = text.indexOf(TITLE_MARKER)
  if (at < 0) return null
  const payload = text.slice(at + TITLE_MARKER.length).trim()
  if (!payload.startsWith('[')) return null
  return { payload }
}

/** 给标题请求用的任务正文：一句要求 + 原样的消息数组。 */
export function titleTask(payload) {
  return [
    '为下面的对话起一个会话标题。',
    '只输出标题本身：一行，不带引号，不带「会话标题：」「标题：」这类前缀，不要 Markdown，不要解释或复述。',
    '中文不超过 12 个字，英文不超过 6 个词。',
    '',
    payload,
  ].join('\n')
}

const EMPHASIS_LINE = /^\*{1,3}(?<inner>\S(?:.*\S)?)\*{1,3}$/u

/**
 * 模型没给出可用标题时的兜底：把请求里的第一条人类消息截一小段当标题。
 * 这比留空强——空标题会让内核把整轮对话标题变成占位符。
 */
export function fallbackTitle(payload) {
  let rows = []
  try { rows = JSON.parse(payload) } catch { return '' }
  if (!Array.isArray(rows)) return ''
  const first = rows.find((row) => typeof row?.text === 'string' && row.text.trim() !== '')
  const text = String(first?.text ?? '').replace(/\s+/gu, ' ').trim()
  if (!text) return ''
  return [...text].slice(0, 12).join('').replace(/[。．.：:；;，,]+$/u, '')
}

/**
 * 把模型的标题回答收成一行干净标题。第一行优先——与内核 `titleFromOutput` 同策略，
 * 但把内核不管的前缀、引号、结尾标点一并去掉。`payload` 用于兜底。
 */
export function cleanTitle(raw, payload) {
  let line = String(raw ?? '').split(/\r?\n/).map((item) => item.trim()).find((item) => item.length > 0) ?? ''
  line = line.replace(/^(?:会话)?标题\s*[:：]\s*/u, '').replace(/^session\s*title\s*[:：]\s*/iu, '')
  const emphasized = EMPHASIS_LINE.exec(line)?.groups?.inner
  if (emphasized !== undefined) line = emphasized
  line = line.replace(/^[*_`#>]+/u, '').replace(/[*_`#]+$/u, '')
  line = line.replace(/^["“”'‘’「」《》【】]+/u, '').replace(/["“”'‘’「」《》【】]+$/u, '')
  line = line.replace(/[。．.：:；;，,]+$/u, '').trim()
  // 整段回吐原始数组、或者干脆是空的时候，用第一条人类消息兜底
  if (line === '' || line.startsWith('[') || line.startsWith('{"seq"')) line = fallbackTitle(payload)
  if (line.length > 24) line = line.slice(0, 24).trim()
  return line
}
