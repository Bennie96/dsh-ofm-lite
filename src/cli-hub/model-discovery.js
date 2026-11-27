/**
 * model-discovery.js — 让 CLI 自报它到底能跑哪些模型。
 *
 * 逐家实测过的能力（2026-11-18，本机）：
 *   opencode : `opencode models` 直接打印 `provider/model` 清单 —— 唯一一家给完整目录的
 *   perch    : 没有列模型的命令；`perch --help` 的 `--model a|b|c` 就是官方档位
 *   claude   : 没有列模型的命令；真实模型名在 ~/.claude/settings.json 的
 *              ANTHROPIC_DEFAULT_{SONNET,OPUS,HAIKU}_MODEL 里
 *   codex    : 没有列模型的命令；在用的模型写在 ~/.codex/config.toml 的 model
 *   gemini   : 两者都没有，只能保留内置表
 *
 * 发现结果永远与内置表、手动补充合并，不做替换：某家探测失败时用户手里的行不能消失。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { buildLaunch, runProcess } from './spawn.js'

const HOME = homedir()

/** 用 spawn.js 同一套 Windows shim 逻辑跑一条查询命令。 */
async function runQuery(bin, argv, timeoutMs = 15000) {
  const launch = buildLaunch({
    driver: { buildArgs: () => ({ cmd: bin, argv, stdinData: '', env: {} }) },
    bin, task: '', model: null,
  })
  const { stdout, stderr, exitCode } = await runProcess({ ...launch, timeoutMs })
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode }
}

/** `opencode models` 一行一个 `provider/model`。 */
async function discoverOpencode(bin, timeoutMs) {
  const { stdout } = await runQuery(bin, ['models'], timeoutMs)
  const rows = []
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim()
    // 跳过提示行、空行；模型 id 形如 opencode/deepseek-v4.1-flash
    if (!line || /^[^\w]/.test(line) || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._:-]+$/.test(line)) continue
    const [provider, slug] = [line.slice(0, line.indexOf('/')), line.slice(line.indexOf('/') + 1)]
    rows.push({ id: line, pin: line, name: `${slug}（${provider}）`, note: 'opencode models 自报' })
  }
  return rows
}

/** `perch --help` 里 `--model standard|standard 1m|pro|pro 1m` 是官方档位。 */
async function discoverPerch(bin, timeoutMs) {
  const { stdout } = await runQuery(bin, ['--help'], timeoutMs)
  const line = stdout.split(/\r?\n/).find((l) => l.includes('--model '))
  if (!line) return []
  const after = line.slice(line.indexOf('--model ') + '--model '.length)
  const tiers = after.split(']')[0].split('|').map((s) => s.trim()).filter(Boolean)
  return tiers.map((tier) => ({
    id: tier, pin: tier,
    name: `Perch ${tier.replace(/\b1m\b/i, '1M').replace(/^\w/, (c) => c.toUpperCase())}`,
    note: 'perch --help 自报档位',
  }))
}

/** claude 的真实模型名在 settings.json 的环境变量里（没有列举命令）。 */
function discoverClaude() {
  const path = join(HOME, '.claude', 'settings.json')
  if (!existsSync(path)) return []
  let conf
  try { conf = JSON.parse(readFileSync(path, 'utf8')) } catch { return [] }
  const env = conf?.env ?? {}
  const rows = []
  const push = (key, label) => {
    const value = env[key]
    if (typeof value !== 'string' || !value.trim()) return
    rows.push({ id: value.trim(), pin: value.trim(), name: `${label}（${value.trim()}）`, note: '取自 ~/.claude/settings.json' })
  }
  push('ANTHROPIC_DEFAULT_SONNET_MODEL', 'Claude Sonnet')
  push('ANTHROPIC_DEFAULT_OPUS_MODEL', 'Claude Opus')
  push('ANTHROPIC_DEFAULT_HAIKU_MODEL', 'Claude Haiku')
  if (typeof conf?.model === 'string' && conf.model.trim()) {
    rows.push({ id: conf.model.trim(), pin: conf.model.trim(), name: `Claude 默认模型（${conf.model.trim()}）`, note: 'settings.json model' })
  }
  return rows
}

/** codex 在用的模型写在 ~/.codex/config.toml 的 model = "..."。 */
function discoverCodex() {
  const path = join(HOME, '.codex', 'config.toml')
  if (!existsSync(path)) return []
  let text
  try { text = readFileSync(path, 'utf8') } catch { return [] }
  const rows = []
  const top = text.match(/^\s*model\s*=\s*"([^"]+)"/m)
  if (top && top[1].trim()) rows.push({ id: top[1].trim(), pin: top[1].trim(), name: `Codex 当前模型（${top[1].trim()}）`, note: '取自 ~/.codex/config.toml' })
  return rows
}

/**
 * 某一家 CLI 的自报模型。失败或没有能力时返回空数组，交给内置表兜底。
 * @returns {Promise<{rows:Array, source:string, error?:string}>}
 */
export async function discoverModels(cliId, { bin, timeoutMs = 15000 } = {}) {
  try {
    if (cliId === 'opencode') {
      if (!bin) return { rows: [], source: 'opencode models', error: '没有可执行路径' }
      return { rows: await discoverOpencode(bin, timeoutMs), source: 'opencode models' }
    }
    if (cliId === 'perch') {
      if (!bin) return { rows: [], source: 'perch --help', error: '没有可执行路径' }
      return { rows: await discoverPerch(bin, timeoutMs), source: 'perch --help' }
    }
    if (cliId === 'claude') return { rows: discoverClaude(), source: '~/.claude/settings.json' }
    if (cliId === 'codex') return { rows: discoverCodex(), source: '~/.codex/config.toml' }
    return { rows: [], source: '', error: '这家 CLI 没有列举模型的命令' }
  } catch (error) {
    return { rows: [], source: '', error: String(error?.message ?? error) }
  }
}
