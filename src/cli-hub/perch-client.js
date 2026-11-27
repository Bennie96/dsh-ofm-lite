/**
 * perch-client.js — the already end-to-end-verified `perch run` backend.
 *
 * Copied verbatim in behaviour from the delivered dsh-perch-adapter (2026-11-10
 * real-machine run, ok=true), with one addition: DEFAULT_MODELS is exported so
 * registry.js can build the Perch part of the catalog. Everything here is the
 * proven path: node launcher + fd-stdio (pipes are EPERM under workspace-write),
 * state redirection into a writable fake home, credential copy deleted on exit,
 * UTF-16LE BOM decode, argv sanitisation.
 *
 * It does NOT call Perch's private internal HTTP endpoints.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, copyFileSync, rmSync, openSync, closeSync, readFileSync, writeFileSync, appendFileSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'

/** 只留最近 N 份任务留档，别让诊断自己把磁盘撑爆。 */
function pruneDir(dir, keep) {
  try {
    const files = readdirSync(dir)
      .map(name => ({ name, at: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at)
    for (const file of files.slice(keep)) unlinkSync(join(dir, file.name))
  } catch { /* 清理失败不影响主流程 */ }
}
import { fileURLToPath } from 'node:url'

const PKG_DIR = dirname(fileURLToPath(import.meta.url))

export const DEFAULT_MODELS = [
  { id: 'deepseek-flash-starter', pin: 'deepseek-flash-starter', name: 'DeepSeek V4.1 Flash 1017 (Starter)', contextWindow: 262144, maxTokens: 8192, description: 'Perch · Starter 免费车道 · 本机实测 ok=true' },
  { id: 'glm-5.3-flash-starter', pin: 'glm-5.3-flash-starter', name: 'GLM 5.3 Flash (Starter)', contextWindow: 262144, maxTokens: 8192, description: 'Perch · Starter 免费车道 · 本机实测 ok=true' },
  { id: 'deepseek-v4.1-flash-1017', pin: 'DeepSeek V4.1 Flash 1017', name: 'DeepSeek V4.1 Flash (1017)', contextWindow: 262144, maxTokens: 8192, description: 'Perch · 本机实测 ok=true（真实任务）' },
  { id: 'qwen-3.8-max', pin: 'Qwen 3.8 Max', name: 'Qwen 3.8 Max', contextWindow: 262144, maxTokens: 8192, description: 'Perch · Starter 限流（实测 provider_limit），需 Pro' },
  { id: 'glm-5.3-flash', pin: 'GLM 5.3 Flash', name: 'GLM 5.3 Flash', contextWindow: 262144, maxTokens: 8192, description: 'Perch · 非 starter，实测回落 BYOK 池失败' },
]

function homeDir() { return process.env.USERPROFILE || process.env.HOME || '' }

export function resolvePerchBin(perchCmd) {
  if (/\.m?js$/i.test(perchCmd) || /bin[\\/]perch$/i.test(perchCmd)) return perchCmd
  return join(dirname(perchCmd), 'node_modules', 'perchai-cli', 'bin', 'perch')
}

function perchEnv(stateRoot) {
  const dir = join(stateRoot, 'home', '.perch')
  return {
    PERCH_HOME: dir, PERCH_CLI_AUTH_DIR: dir, PERCH_CLI_SETTINGS_DIR: dir,
    PERCH_CLI_STATE_DIR: join(dir, 'threads'), PERCH_CLI_SPLASH_DIR: dir,
    PERCH_CLI_CONSENT_DIR: dir, PERCH_CLI_GRANTS_DIR: dir, PERCH_CLI_TELEMETRY_DIR: dir,
    PERCH_UPDATE_CACHE_FILE: join(dir, 'update-check.json'), PERCH_BACKGROUND_TASK_DIR: dir,
    PERCH_CLI_HISTORY: '0', PERCH_NO_TELEMETRY: '1', PERCH_NO_UPDATE_NOTIFIER: '1',
    PERCH_CLI_PLAIN: '1', PERCH_CLI_HEAP_REEXEC: '1', CI: '1',
  }
}

/**
 * `perch run "<task>"` 走的是**命令行参数**，Windows 的 CreateProcess 上限 32767 字符，
 * 所以这个上限不是随手定的：20000 时对话正文会被整段挖掉，模型看到的是「中间省略 N 字」
 * 的断章，答出来的自然全是废话。现在抬到 28000，并且改成**保尾部**（见 clampBody）。
 */
const MAX_TASK_CHARS = 28000
export function sanitizeArg(text) {
  return String(text ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
}
export function clampTask(text, limit = MAX_TASK_CHARS) {
  const s = sanitizeArg(text)
  if (s.length <= limit) return s
  return clampBody(s, limit, '更早的内容')
}

/**
 * 超长时保留**尾部**而不是头尾各留一截：对话的最近几轮在尾部，挖掉中间会把
 * 「刚才在讨论什么」直接切断；早期内容本来就最可省。
 */
export function clampBody(text, limit, what = '更早的对话') {
  const s = sanitizeArg(text)
  if (s.length <= limit) return s
  const keep = Math.max(200, limit - 40)
  const dropped = s.length - keep
  return `…（${what}已省略 ${dropped} 字）…\n${s.slice(-keep)}`
}

/** Shared prompt builder. Now also renders tool-call / tool-result blocks. */
export function messagesToPrompt(messages, options = {}) {
  if (!Array.isArray(messages)) return ''
  const forwardSystem = options.forwardSystemPrompt === true
  const parts = []
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue
    const role = m.role ?? 'user'
    let text = ''
    const content = m.content
    if (typeof content === 'string') text = content
    else if (Array.isArray(content)) {
      text = content.map((b) => {
        if (!b) return ''
        if (typeof b.text === 'string') return b.text
        if (b.type === 'tool-call' || b.type === 'tool_use') return `[已请求工具 ${b.name ?? ''}(${typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? {})})]`
        return ''
      }).filter(Boolean).join('\n')
    }
    if (!text) continue
    if (role === 'system' || role === 'developer') { if (forwardSystem) parts.push(`[系统指令]\n${text}`) }
    else if (role === 'assistant') parts.push(`[上一轮回答]\n${text}`)
    else if (role === 'tool') parts.push(`[工具结果]\n${text}`)
    else parts.push(text)
  }
  const body = parts.join('\n\n').trim()
  if (!body) return ''
  const preamble = options.preamble ?? ''
  const limit = Number(options.maxTaskChars) || MAX_TASK_CHARS
  // 工具协议那一段不能截——它就是协议本身；先给它留位置，剩下的额度全给对话。
  const budget = Math.max(1500, limit - sanitizeArg(preamble).length - 20)
  const kept = clampBody(body, budget)
  return preamble ? `${preamble}\n\n${kept}` : kept
}

function parseJsonLoose(text) {
  let s = text
  if (s.length && s.charCodeAt(0) === 0xfeff) s = s.slice(1)
  const i = s.indexOf('{')
  if (i < 0) throw new Error('perch run 输出中没有找到 JSON 对象')
  return JSON.parse(s.slice(i, s.lastIndexOf('}') + 1))
}

/**
 * Run one task through the Perch CLI. Same signature the hub adapter calls.
 * @returns {Promise<{ok:boolean,status:string,assistantText:string,error?:string,exitCode:number}>}
 */
export async function runPerch({ task, model, config, signal }) {
  const perchCmd = config.perchCmd || 'D:\\AI-Models\\Perch\\perch.cmd'
  const perchBin = config.perchBin || resolvePerchBin(perchCmd)
  const realAuth = config.realAuth || join(homeDir(), '.perch', 'cli-auth-session.json')
  const stateRoot = config.stateDir || join(PKG_DIR, '..', '_state')
  const timeoutMs = Number(config.timeoutMs) || 120000
  const effort = config.effort || 'off'
  const mode = config.mode || 'ask'

  if (!existsSync(perchBin)) throw new Error(`找不到 Perch CLI 启动器：${perchBin}`)
  if (!existsSync(realAuth)) throw new Error(`找不到 Perch 登录态：${realAuth}（先在普通 cmd 里跑 perch login）`)

  const dir = join(stateRoot, 'home', '.perch')
  const probe = join(stateRoot, 'probe')
  mkdirSync(dir, { recursive: true }); mkdirSync(join(dir, 'threads'), { recursive: true }); mkdirSync(probe, { recursive: true })
  // 每次调用一条新 thread，这些线程文件会跟着任务体积长（一份几十 KB），只留最近的。
  pruneDir(join(dir, 'threads'), 40)
  const credCopy = join(dir, 'cli-auth-session.json')
  copyFileSync(realAuth, credCopy)

  const env = { ...process.env, ...perchEnv(stateRoot) }
  env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ''} --max-old-space-size=4096`.trim()
  // argv 装不下就转成附件：`perch run` 支持 --attach，实测模型能读到附件全文
  // （暗号测试通过），而它的上下文预算有 100 万 tokens 量级，所以长对话不必再截。
  //
  // 无论长短都把原始 prompt 落一份到 _state/tasks/ 并记进 tasklog.jsonl：
  // 「模型说没读到」这种问题只能靠原文对账，猜不出来。
  const attachThreshold = Number(config.maxTaskChars) || MAX_TASK_CHARS
  const taskDir = join(stateRoot, 'tasks')
  let taskArg = clampTask(task, attachThreshold)
  let taskFile = null
  try {
    mkdirSync(taskDir, { recursive: true })
    const snapshotPath = join(taskDir, `task-${Date.now()}.md`)
    writeFileSync(snapshotPath, sanitizeArg(task), 'utf8')
    const isLong = String(task ?? '').length > attachThreshold
    if (isLong) taskFile = snapshotPath
    appendFileSync(join(stateRoot, 'tasklog.jsonl'), `${JSON.stringify({
      at: new Date().toISOString(), model, chars: String(task ?? '').length, attach: isLong,
      file: basename(snapshotPath),
    })}\n`)
    pruneDir(taskDir, 20)
  } catch { /* 留档失败不该拦住这次调用 */ }
  if (taskFile !== null) {
    taskArg = `本轮任务、对话上下文和工具协议全部在附件 ${basename(taskFile)} 里。先读这个文件，再严格按其中的约定作答；不要在回复里复述文件路径。`
  }
  // 每次调用都开一条独立 thread：perch 默认按 cwd 复用 `cli-cwd-<hash>`，那样所有
  // 调用都往同一条旧会话里追加——之前被截断的 prompt、旧附件引用全都留着，模型于是
  // 以为「这次什么都没转发过来」。我们的 task 每次都自带完整对话，不需要它的记忆。
  const newThreadId = () => `dsh-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

  const attempt = (threadId) => {
    const stamp = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const args = ['run', taskArg, '--json', '--model', sanitizeArg(model), '--effort', effort, '--mode', mode, '--thread', threadId, '--cwd', probe, ...taskFile ? ['--attach', taskFile] : []]
    const outPath = join(stateRoot, `out-${stamp}.bin`)
    const errPath = join(stateRoot, `err-${stamp}.bin`)

    const cleanup = () => {
      // 任务留档（_state/tasks）故意不删：出问题时要拿它对账，由 pruneDir 控制数量。
      for (const p of [credCopy, outPath, errPath]) { try { rmSync(p, { force: true }) } catch { /* best effort */ } }
    }
    return new Promise((resolve, reject) => {
    let outFd, errFd
    try { outFd = openSync(outPath, 'w'); errFd = openSync(errPath, 'w') }
    catch (e) { cleanup(); reject(e); return }
    let child
    try {
      child = spawn(process.execPath, [perchBin, ...args], { env, windowsHide: true, stdio: ['ignore', outFd, errFd] })
    } catch (e) {
      try { closeSync(outFd) } catch {} ; try { closeSync(errFd) } catch {}
      cleanup(); reject(new Error(`perch run 启动失败：${e.message}`)); return
    }
    let settled = false
    const finish = (fn, value) => {
      if (settled) return; settled = true
      try { closeSync(outFd) } catch {} ; try { closeSync(errFd) } catch {}
      cleanup(); fn(value)
    }
    const timer = setTimeout(() => { try { child.kill() } catch {} ; finish(reject, new Error(`perch run 超时（${timeoutMs} ms）`)) }, timeoutMs)
    const onAbort = () => { try { child.kill() } catch {} ; finish(reject, Object.assign(new Error('请求已取消'), { code: 'ABORTED', failure: { message: '请求已取消', code: 'ABORTED' } })) }
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }) }
    child.on('error', (e) => { clearTimeout(timer); finish(reject, e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      let raw, errText
      try { raw = readFileSync(outPath); errText = readFileSync(errPath, 'utf8') }
      catch (e) { finish(reject, new Error(`读取 perch run 输出失败：${e.message}`)); return }
      const text = (raw[0] === 0xff && raw[1] === 0xfe) ? raw.slice(2).toString('utf16le') : raw.toString('utf8')
      let j
      try { j = parseJsonLoose(text) }
      catch (e) {
        const said = text.trim().slice(0, 300) || '(stdout 为空)'
        const err = new Error(`perch run 没有输出 JSON（${e.message}）；stdout 开头：${said}；stderr 尾部：${errText.slice(-300)}`)
        err.code = 'PERCH_NO_JSON'
        finish(reject, err)
        return
      }
      finish(resolve, {
        ok: j.ok === true, status: String(j.status ?? ''),
        assistantText: typeof j.assistantText === 'string' ? j.assistantText : '',
        error: typeof j.error === 'string' ? j.error : undefined, exitCode: code ?? -1,
      })
    })
    })
  }

  try {
    return await attempt(newThreadId())
  } catch (error) {
    // perch 偶发只吐一句提示就退出、压根没输出 JSON。换条 thread 再来一次，
    // 别让一次抖动把整轮对话打成 CLI_HUB_ERROR。
    if (error?.code === 'PERCH_NO_JSON' && !signal?.aborted) return attempt(newThreadId())
    throw error
  }
}
