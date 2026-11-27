/**
 * registry.js — declarative driver table for every CLI the hub can bridge.
 *
 * Borrowed from f25h-233/dsh-cli-switch's "one adapter per CLI" provider layer,
 * but kept as PURE DATA + PURE FUNCTIONS: buildArgs() and parseOutput() never
 * spawn anything, so they are unit-testable offline. Execution lives in
 * spawn.js / perch-client.js.
 *
 * Wire reality (verified on this machine 2026-11-14 via `<cli> --help`):
 *   perch    : perch run <task> --json --model <pin> --effort ... --mode ...   (真机跑通)
 *   claude   : claude -p --output-format json --no-session-persistence         (--help 确认)
 *   codex    : codex exec --json --skip-git-repo-check -                        (--help 确认)
 *   opencode : opencode run --format json --standalone <message>                (--help 确认)
 *   gemini   : gemini -p <prompt> -o json -m <model>                            (--help 确认)
 * All flags below came from those real --help outputs, not from memory. Only
 * perch has been verified end-to-end on this box; the other four are "flag-
 * verified, result-unverified" and are labelled so in the catalog description.
 */
import { DEFAULT_MODELS } from './perch-client.js'

export const ROUTE = 'cli-hub'
export const ROUTE_LABEL = 'CLI Hub (自动检索 / 手动选取)'

/** model id = "<cliId>::<modelId>". '::' avoids clashing with opencode's provider/model slash. */
export const SEP = '::'
export const encodeModelId = (cliId, modelId) => `${cliId}${SEP}${modelId}`
export function decodeModelId(id) {
  const i = String(id ?? '').indexOf(SEP)
  if (i < 0) return null
  return { cliId: id.slice(0, i), modelId: id.slice(i + SEP.length) }
}

const VERIFIED = '本机真机验证 ok=true（2026-11-08/10）'
const FLAG_ONLY = 'headless 参数已按 --help 核对，本机未逐家真机出结果'

/** Loose JSON extraction: strip BOM, take first {...}, tolerate UTF-16LE BOM output. */
export function parseJsonLoose(raw) {
  let s = raw
  if (s.length && s.charCodeAt(0) === 0xfeff) s = s.slice(1)
  const i = s.indexOf('{')
  if (i < 0) return null
  try { return JSON.parse(s.slice(i, s.lastIndexOf('}') + 1)) } catch { return null }
}

/** Pull the assistant text out of CLI-specific JSON/JSONL, tolerantly. */
function textFrom(value) {
  if (value == null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'object') {
    for (const key of ['assistantText', 'result', 'response', 'text', 'content', 'message']) {
      if (typeof value[key] === 'string' && value[key].trim()) return value[key]
    }
    if (Array.isArray(value.parts)) {
      const t = value.parts.filter((p) => p && (p.type === 'text' || p.type === 'step-finish') && typeof p.text === 'string').map((p) => p.text).join('')
      if (t.trim()) return t
    }
  }
  return ''
}

/**
 * codex --json emits JSONL events. Collect the last agent_message text.
 * Falls back to any line that carries a text field.
 */
function parseCodexJsonl(raw) {
  let last = ''
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim()
    if (!t.startsWith('{')) continue
    let j
    try { j = JSON.parse(t) } catch { continue }
    const item = j.item ?? j
    if ((item.type === 'agent_message' || j.type === 'item.completed') && typeof (item.text ?? item.content) === 'string') {
      last = item.text ?? item.content
    } else if (typeof j.text === 'string' && j.text.trim()) last = j.text
  }
  return last
}

export const DRIVERS = [
  {
    id: 'perch',
    label: 'Perch AI',
    bins: ['perch'],
    defaultBin: 'D:\\AI-Models\\Perch\\perch.cmd',
    // perch 不认 --version（会打「未知的交互式标志」再吐一遍用法），但 `perch status`
    // 首行就是 “Perch CLI 2.4.126 · 已以 xx 登录”，版本从这里取才可靠。
    versionArgs: ['status'],
    versionParse: (text) => (String(text).match(/Perch CLI\s+([0-9][\w.\-]*)/i)?.[1] ?? ''),
    promptVia: 'argv',
    usePerchClient: true, // the already-verified backend in perch-client.js
    models: DEFAULT_MODELS.map((m) => ({ ...m, note: VERIFIED })),
    buildArgs() { return null }, // handled by runPerch()
    parseOutput(raw) {
      const j = parseJsonLoose(raw)
      if (!j) return { ok: false, assistantText: '', error: 'perch 输出里没有 JSON 对象', status: 'parse-error' }
      return {
        ok: j.ok === true,
        assistantText: textFrom(j),
        error: typeof j.error === 'string' ? j.error : undefined,
        status: String(j.status ?? ''),
      }
    },
  },
  {
    id: 'claude',
    label: 'Claude Code',
    bins: ['claude'],
    defaultBin: '',
    versionArgs: ['--version'],
    promptVia: 'stdin',
    models: [
      { id: 'sonnet', pin: 'sonnet', name: 'Claude Sonnet', note: FLAG_ONLY },
      { id: 'opus', pin: 'opus', name: 'Claude Opus', note: FLAG_ONLY },
      { id: 'haiku', pin: 'haiku', name: 'Claude Haiku', note: FLAG_ONLY },
    ],
    buildArgs({ task, model, bin }) {
      // -p reads the prompt from stdin; json = single result object.
      // --disallowedTools keeps claude from executing tools itself: the whole
      // point of the tool chain is that DSH owns the tool list and executes them.
      return {
        cmd: bin,
        argv: ['-p', '--output-format', 'json', '--no-session-persistence',
          '--disallowedTools', 'Bash', 'Edit', 'Write', 'Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch',
          ...(model ? ['--model', model] : [])],
        stdinData: task,
        env: {},
      }
    },
    parseOutput(raw) {
      const j = parseJsonLoose(raw)
      if (!j) return { ok: false, assistantText: '', error: 'claude 输出里没有 JSON 对象', status: 'parse-error' }
      return {
        ok: j.is_error !== true,
        assistantText: textFrom(j),
        error: j.is_error ? (j.result || j.error || 'claude 返回错误') : undefined,
        status: j.is_error ? 'error' : 'ok',
      }
    },
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    bins: ['codex'],
    defaultBin: '',
    versionArgs: ['--version'],
    promptVia: 'stdin',
    models: [
      { id: 'default', pin: 'default', name: 'Codex (默认模型)', note: FLAG_ONLY },
      { id: 'gpt-5', pin: 'gpt-5', name: 'Codex GPT-5', note: FLAG_ONLY },
      { id: 'o3', pin: 'o3', name: 'Codex o3', note: FLAG_ONLY },
    ],
    buildArgs({ task, model, bin }) {
      // 'exec -' reads the prompt from stdin; --json emits JSONL events.
      return {
        cmd: bin,
        argv: ['exec', '--json', '--skip-git-repo-check', ...(model && model !== 'default' ? ['--model', model] : []), '-'],
        stdinData: task,
        env: {},
      }
    },
    parseOutput(raw) {
      const text = parseCodexJsonl(raw)
      if (text.trim()) return { ok: true, assistantText: text, status: 'ok' }
      const j = parseJsonLoose(raw)
      if (j && textFrom(j).trim()) return { ok: true, assistantText: textFrom(j), status: 'ok' }
      return { ok: false, assistantText: '', error: 'codex JSONL 里没有 agent_message', status: 'parse-error' }
    },
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    bins: ['opencode'],
    defaultBin: '',
    versionArgs: ['--version'],
    promptVia: 'argv',
    models: [
      // OpenCode's real catalog is `opencode models`; we do not run it here.
      // Add concrete provider/model ids through config.extraModels.
      { id: 'default', pin: 'default', name: 'OpenCode (默认模型)', note: `${FLAG_ONLY}；真实目录用 opencode models 查后填 extraModels` },
    ],
    buildArgs({ task, model, bin }) {
      return {
        cmd: bin,
        argv: ['run', '--format', 'json', '--standalone', ...(model && model !== 'default' ? ['--model', model] : []), task],
        stdinData: '',
        env: { OPENCODE_AUTO_SHARE: '0' },
      }
    },
    parseOutput(raw) {
      const j = parseJsonLoose(raw)
      if (j) {
        const t = textFrom(j)
        if (t.trim()) return { ok: true, assistantText: t, status: 'ok' }
      }
      // Some builds print plain text even with --format json.
      const flat = raw.replace(/\u0000/g, '').trim()
      if (flat) return { ok: true, assistantText: flat, status: 'ok' }
      return { ok: false, assistantText: '', error: 'opencode 输出为空', status: 'parse-error' }
    },
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    bins: ['gemini'],
    defaultBin: '',
    versionArgs: ['--version'],
    promptVia: 'argv',
    models: [
      { id: 'gemini-2.5-pro', pin: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', note: FLAG_ONLY },
      { id: 'gemini-2.5-flash', pin: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', note: FLAG_ONLY },
    ],
    buildArgs({ task, model, bin }) {
      return {
        cmd: bin,
        argv: ['-p', task, '-o', 'json', ...(model ? ['-m', model] : [])],
        stdinData: '',
        env: {},
      }
    },
    parseOutput(raw) {
      const j = parseJsonLoose(raw)
      if (j) {
        const t = textFrom(j)
        if (t.trim()) return { ok: true, assistantText: t, status: 'ok' }
      }
      const flat = raw.replace(/\u0000/g, '').trim()
      if (flat) return { ok: true, assistantText: flat, status: 'ok' }
      return { ok: false, assistantText: '', error: 'gemini 输出为空', status: 'parse-error' }
    },
  },
]

export const DRIVER_BY_ID = Object.fromEntries(DRIVERS.map((d) => [d.id, d]))

/** Extra models from config are merged into a driver's catalog at runtime. */
export function modelsFor(driver, extraModels) {
  const extra = (extraModels || []).filter((m) => m.cli === driver.id).map((m) => ({
    id: m.id, pin: m.pin ?? m.id, name: m.name ?? m.id,
    description: m.description, contextWindow: m.contextWindow, maxTokens: m.maxTokens,
    note: 'config.extraModels 手动补充',
  }))
  return [...driver.models, ...extra]
}
