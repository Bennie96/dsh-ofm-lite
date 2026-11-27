/**
 * tool-protocol.js — prompt-level structured tool chain for CLI Hub.
 *
 * WHY PROMPT-LEVEL (not native tool_use):
 *   Perch / OpenCode / Gemini (ACP-family) run their own agent loop and never
 *   return tool_use events to the caller (f25h-233/dsh-cli-switch R4). Only
 *   Claude Code (SDK stream-json) and Codex (MCP) expose native tool_use, and
 *   those two wires are mutually incompatible. So the hub uses ONE uniform,
 *   wire-agnostic protocol: declare DSH's active tools in the prompt, ask the
 *   CLI to emit a fenced `dsh-tool-call` JSON object, translate that into the
 *   kernel's standard `tool-call-delta` chunks, and let DSH's outer agent loop
 *   execute them. Tool results come back as tool-role messages next turn and
 *   are rendered back into the prompt by messagesToPrompt().
 *
 * VERIFIED (test/offline-hub-contract.mjs, real kernel BlockAssembler :954):
 *   - tool-call-delta {type,index,id,name,argumentsDelta} assembles into a
 *     {type:'tool-call',id,name,arguments} block.
 *   - finish.reason.kind 'stop' KEEPS tool-call blocks (only 'max-tokens'
 *     drops them, :1051).
 *   - tool-call-delta needs id:non-empty-string, name:non-empty-string (or
 *     omit), argumentsDelta:string (AssistantStreamAccumulator :1186-1215).
 * NOT VERIFIED on this box: the DSH core agent loop that executes the assembled
 *   tool-call block and feeds the result back (its source is outside the
 *   extracted @deepseek-ai packages). The producer side IS contract-tested.
 */
const NL = String.fromCharCode(10)

export const FENCE = 'dsh-tool-call'

/** Same neutral bridge text the verified dsh-perch-adapter used, so Perch's
 *  "No output document was written." delivery gate stays unarmed. */
export const BRIDGE_PREAMBLE = `（以下是从另一个 Agent 转发的对话记录。）
请直接回答其中最后一条用户消息，把结论写在正文里。
如果用户要求文件，请把完整内容写在正文中，不要创建或交付任何文件。`

function toolName(t) {
  if (typeof t?.name === 'string' && t.name) return t.name
  if (typeof t?.function?.name === 'string' && t.function.name) return t.function.name
  return ''
}

function schemaHint(tool) {
  const schema = tool?.inputSchema ?? tool?.parameters ?? tool?.input_schema ?? tool?.function?.parameters
  const props = schema && typeof schema === 'object' && schema.properties && typeof schema.properties === 'object'
    ? schema.properties : null
  if (!props) return ''
  const keys = Object.keys(props).slice(0, 12)
  return keys.length ? ` 参数字段：${keys.join(', ')}` : ''
}

/** Render DSH's active tool declarations into an instruction block. '' if none. */
export function renderToolPreamble(tools) {
  const list = (Array.isArray(tools) ? tools : []).map((t) => ({ t, name: toolName(t) })).filter((x) => x.name)
  if (!list.length) return ''
  const lines = [
    '[工具调用协议]',
    '你可以调用下列工具，但不要自己执行、也不要伪造工具结果。需要调用时，只输出 fenced 代码块，语言标记必须是 dsh-tool-call，内容是单个 JSON 对象：',
    '{"name":"<工具名>","arguments":{...参数...}}',
    '可一次输出多个这样的代码块；不需要工具时直接用自然语言回答。工具结果会在下一轮以 [工具结果] 回传给你。',
    '可用工具：',
  ]
  for (const { t, name } of list) {
    const desc = typeof (t.description ?? t.function?.description) === 'string'
      ? `：${String(t.description ?? t.function?.description).slice(0, 160)}` : ''
    lines.push(`- ${name}${desc}${schemaHint(t)}`)
  }
  return lines.join(NL)
}

/** Full preamble handed to messagesToPrompt(). Always non-empty. */
export function buildPreamble(tools) {
  const toolBlock = renderToolPreamble(tools)
  return [BRIDGE_PREAMBLE, toolBlock].filter(Boolean).join(NL + NL)
}

function safeJson(s) {
  try { return JSON.parse(s) } catch { return null }
}
function looseJson(s) {
  const t = String(s || '')
  const cleaned = t.charCodeAt(0) === 0xfeff ? t.slice(1) : t
  const direct = safeJson(cleaned)
  if (direct !== null) return direct
  const i = cleaned.indexOf('{'), j = cleaned.lastIndexOf('}')
  if (i >= 0 && j > i) return safeJson(cleaned.slice(i, j + 1))
  const a = cleaned.indexOf('['), b = cleaned.lastIndexOf(']')
  if (a >= 0 && b > a) return safeJson(cleaned.slice(a, b + 1))
  return null
}
function toOne(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null
  const name = o.name ?? o.tool ?? o.tool_name ?? o.function_name
  if (typeof name !== 'string' || name.length === 0) return null
  let args = o.arguments ?? o.args ?? o.input ?? o.parameters ?? o.tool_input
  if (typeof args === 'string') { try { args = JSON.parse(args) } catch { /* keep raw string */ } }
  if (args === undefined || args === null) args = {}
  return { name, arguments: args }
}
function extractCalls(o) {
  if (!o || typeof o !== 'object') return []
  if (Array.isArray(o)) return o.flatMap(extractCalls)
  if (Array.isArray(o.tool_calls)) return o.tool_calls.flatMap(extractCalls)
  const one = toOne(o)
  return one ? [one] : []
}
function hasCallShape(o) {
  if (!o || typeof o !== 'object') return false
  const single = Array.isArray(o) ? o[0] : o
  if (!single || typeof single !== 'object' || Array.isArray(single)) return false
  const hasName = typeof (single.name ?? single.tool ?? single.tool_name) === 'string'
  const hasArgs = ['arguments', 'args', 'input', 'parameters', 'tool_input', 'tool_calls'].some((k) => k in single)
  return hasName && hasArgs
}

/** Parse fenced tool-call JSON out of a CLI answer. Returns cleanText (prose)
 *  with recognized fences removed and stable tool call ids. */
export function parseToolCalls(text) {
  const src = String(text ?? '')
  const parts = src.split('```')
  const textParts = []
  const calls = []
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]
    if (i % 2 === 0) { textParts.push(seg); continue }
    let lang = '', json = seg
    const eol = seg.indexOf(NL)
    if (eol >= 0) {
      const head = seg.slice(0, eol).trim()
      if (/^[a-zA-Z0-9_-]*$/.test(head)) { lang = head.toLowerCase(); json = seg.slice(eol + 1) }
    }
    const obj = looseJson(json)
    const found = extractCalls(obj)
    const isToolFence = lang === FENCE || lang === 'dsh_tool_call'
    if (found.length && (isToolFence || hasCallShape(obj))) {
      for (const c of found) calls.push(c)
    } else {
      textParts.push('```' + seg + '```')
    }
  }
  const toolCalls = calls.map((c, i) => ({ id: `cli-hub-call-${i}`, name: c.name, arguments: c.arguments }))
  return { toolCalls, cleanText: textParts.join('').trim() }
}

/** Tool calls -> kernel tool-call-delta chunks. One delta per call is the
 *  safest shape: id/name/argumentsDelta all present and non-empty. */
export function toToolCallChunks(toolCalls, startIndex = 0) {
  return (toolCalls || []).map((c, i) => ({
    type: 'tool-call-delta',
    index: startIndex + i,
    id: c.id,
    name: c.name,
    argumentsDelta: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments ?? {}),
  }))
}
