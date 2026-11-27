#!/usr/bin/env node
/**
 * 上传前自检：扫源码目录，拦住会被一起推上 GitHub 的凭据、日志、设备指纹。
 * 用法：node scripts/check-public-safe.mjs
 * 退出码 0=干净，1=发现问题（按输出逐条处理）。
 */
import { readdirSync, statSync, readFileSync, existsSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SKIP_DIRS = new Set(['node_modules', '.git', 'history', 'doubao-browser-profile'])
// debug.log 被运行中的 DSH 占用无法移走，但 .gitignore 已排除；这里同样视为已排除。
const SKIP_FILES = new Set(['check-public-safe.mjs', 'debug.log'])

const TEXT_EXT = new Set(['.js', '.mjs', '.cjs', '.json', '.md', '.yml', '.yaml', '.txt', '.ts'])
const issues = []

// 需要踢出的文件名/目录名模式（与 .gitignore 对应）
const NAME_PATTERNS = [
  [/\.log$/i, '日志文件'],
  [/^\.credentials/i, '凭据文件'],
  [/cookie\.json$/i, 'cookie 文件'],
  [/fingerprint\.json$/i, '浏览器指纹文件'],
  [/\.dpapi$/i, 'DPAPI 密封凭据'],
  [/^_state$/i, '运行状态目录'],
]

// 内容里不能出现的真实凭据/指纹串
const CONTENT_PATTERNS = [
  [/sessionid=[A-Za-z0-9_-]{20,}/i, '疑似真实 sessionid 值'],
  [/uid_tt=[A-Za-z0-9_-]{20,}/i, '疑似真实 uid_tt 值'],
  [/sid_tt=[A-Za-z0-9_-]{20,}/i, '疑似真实 sid_tt 值'],
  [/ttwid=[A-Za-z0-9_%-]{20,}/i, '疑似真实 ttwid 值'],
  [/device_id['"]?\s*[:=]\s*['"]\d{15,}['"]/i, '硬编码设备指纹'],
]

function walk(dir) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const rel = relative(ROOT, full).replace(/\\/g, '/')
    let st
    try { st = statSync(full) } catch { continue }

    if (st.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue
      let flagged = false
      for (const [re, label] of NAME_PATTERNS) {
        if (re.test(name)) { issues.push(`${rel}/  [${label}]`); flagged = true }
      }
      if (!flagged) walk(full)
      continue
    }

    if (SKIP_FILES.has(name)) continue
    for (const [re, label] of NAME_PATTERNS) {
      if (re.test(name)) issues.push(`${rel}  [${label}]`)
    }
    const ext = name.slice(name.lastIndexOf('.')).toLowerCase()
    if (!TEXT_EXT.has(ext)) continue
    let text
    try { text = readFileSync(full, 'utf8') } catch { continue }
    for (const [re, label] of CONTENT_PATTERNS) {
      const hit = text.match(re)
      if (hit) issues.push(`${rel}  [${label}] → ${String(hit[0]).slice(0, 60)}`)
    }
  }
}

walk(ROOT)

// .gitignore 必须存在，否则上面的排除对 git 不生效
if (!existsSync(join(ROOT, '.gitignore'))) {
  issues.push('.gitignore 缺失 —— 凭据/日志排除规则不会生效')
}

if (issues.length) {
  console.error(`上传前自检未通过，${issues.length} 项：`)
  for (const item of issues) console.error('  - ' + item)
  console.error('\n处理：删掉这些文件，或确认是误报后用注释说明；不要 git add -f 强推。')
  process.exit(1)
}
console.log('上传前自检通过：未发现凭据、日志或硬编码设备指纹。')
