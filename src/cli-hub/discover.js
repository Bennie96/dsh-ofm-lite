/**
 * discover.js — "自动检索本机 CLI" layer.
 *
 * For each driver in registry.js we look for an executable (PATH, config
 * override, the driver's defaultBin), then probe `<bin> --version`. A CLI is
 * reported as available when either the version probe succeeds OR the binary
 * file simply exists (Perch's .cmd shim does not answer --version reliably).
 * "Found on disk" is deliberately NOT the same as "can produce a model result":
 * the catalog labels that distinction (see FLAG_ONLY in registry.js).
 *
 * Everything is injectable through `exec` so offline tests never spawn.
 */
import { existsSync } from 'node:fs'
import { join, delimiter } from 'node:path'
import { DRIVERS } from './registry.js'
import { runProcess, resolveNpmShim } from './spawn.js'

/** Candidate paths for one driver, in priority order. */
export function candidatePaths(driver, config = {}) {
  const out = []
  const overrides = config.binOverrides || {}
  if (overrides[driver.id]) out.push(String(overrides[driver.id]))
  if (config[`${driver.id}Bin`]) out.push(String(config[`${driver.id}Bin`]))
  if (driver.id === 'perch' && config.perchCmd) out.push(String(config.perchCmd))
  if (driver.defaultBin) out.push(String(driver.defaultBin))
  const pathDirs = (process.env.PATH || '').split(delimiter).filter(Boolean)
  for (const name of driver.bins || []) {
    for (const dir of pathDirs) {
      for (const ext of (process.platform === 'win32' ? ['.cmd', '.exe', '.bat', ''] : [''])) {
        out.push(join(dir, name + ext))
      }
    }
  }
  return [...new Set(out)]
}

/** Turn a possibly-.cmd binary into (execPath, argv) without a shell. */
export function probeLaunch(bin, args = ['--version']) {
  if (/\.m?js$/i.test(bin)) return { execPath: process.execPath, argv: [bin, ...args] }
  if (/\.(cmd|bat)$/i.test(bin)) {
    const shim = resolveNpmShim(bin)
    if (shim) return { execPath: shim.execPath, argv: [...shim.argsPrefix, ...args] }
    return { execPath: process.env.COMSPEC || 'cmd.exe', argv: ['/d', '/s', '/c', bin, ...args] }
  }
  return { execPath: bin, argv: args }
}

/** One version probe. Returns a short version string or ''. */
export async function probeVersion(bin, versionArgs, exec, versionParse) {
  const launch = probeLaunch(bin, versionArgs || ['--version'])
  const run = exec || ((l) => runProcess({ ...l, stdinData: '', env: process.env, timeoutMs: 8000 }))
  try {
    const r = await run(launch)
    const text = `${r.stdout || ''}\n${r.stderr || ''}`.trim()
    if (!text) return ''
    // 有专门解析器的（比如 perch 要从 status 里刮版本号），先让它试。
    if (typeof versionParse === 'function') {
      const parsed = versionParse(text)
      if (parsed) return String(parsed).slice(0, 120)
    }
    return text.split(/\r?\n/).find((l) => l.trim())?.trim().slice(0, 120) || ''
  } catch { return '' }
}

/**
 * Probe every driver. Pure with respect to the process table when `exec` is
 * supplied; `existsSync` reads are the only host effect by default.
 * @returns {Promise<Array<{id,label,bin,version,available,probe,reason}>>}
 */
export async function discoverClis(options = {}) {
  const config = options.config || {}
  const drivers = options.drivers || DRIVERS
  const out = []
  for (const driver of drivers) {
    const paths = candidatePaths(driver, config)
    let found = ''
    let version = ''
    let probe = 'none'
    let reason = `PATH 与默认路径都找不到 ${driver.bins.join(' / ')}`
    for (const bin of paths) {
      if (!bin || !existsSync(bin)) continue
      found = bin
      probe = 'exists'
      version = await probeVersion(bin, driver.versionArgs, options.exec, driver.versionParse)
      if (version) probe = 'version'
      reason = version ? `版本探测成功：${version}` : '可执行文件存在，--version 未返回（仍列为可选）'
      break
    }
    out.push({
      id: driver.id, label: driver.label, bin: found || driver.defaultBin || (driver.bins[0] || ''),
      version, available: !!found, probe, reason,
    })
  }
  return out
}

/**
 * 手动选取层：决定哪些 CLI 出现在模型目录里。
 * - config.enabledClis  (array, 非空) → 只放行这些 id（即使没探测到，也列出，便于手动指定）
 * - config.disabledClis (array)       → 从中排除
 * - 两者都不给                        → 所有 available 的
 * 返回 { selected:Map<id,entry>, entries:全量 }，附 `reason` 说明选取依据。
 */
export function selectClis(config = {}, entries = []) {
  const byId = new Map(entries.map((e) => [e.id, e]))
  const disabled = new Set(Array.isArray(config.disabledClis) ? config.disabledClis : [])
  let ids, rule
  if (Array.isArray(config.enabledClis) && config.enabledClis.length) {
    ids = config.enabledClis.filter((id) => !disabled.has(id))
    rule = 'config.enabledClis 白名单'
  } else {
    ids = entries.filter((e) => e.available && !disabled.has(e.id)).map((e) => e.id)
    rule = '自动检索到的全部可用 CLI'
  }
  const selected = new Map()
  for (const id of ids) {
    const entry = byId.get(id)
    if (entry) selected.set(id, entry)
    else selected.set(id, { id, label: id, bin: '', version: '', available: false, probe: 'manual', reason: 'config.enabledClis 手动指定，本机未探测到' })
  }
  return { selected, entries, rule }
}
