/**
 * spawn.js — one cross-CLI process runner.
 *
 * Solves two Windows-specific problems the handoff already proved:
 *   1. child stdio:'pipe' is EPERM under the DSH workspace-write sandbox
 *      (named pipes blocked). We use fs.openSync file descriptors for
 *      stdin/stdout/stderr instead — same trick as the verified perch-client.
 *   2. .cmd/.bat shims cannot be spawned directly by Node on Windows; cmd.exe
 *      quoting mangles long/unicode prompt argv. We parse the npm shim and run
 *      its underlying .js entry with process.execPath, so argv stays a plain
 *      array and never goes through a shell.
 *
 * Everything is injectable: runCli() is passed into the adapter so offline
 * contract tests never spawn a real process.
 */
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync, openSync, closeSync, rmSync, mkdtempSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { runPerch, clampTask } from './perch-client.js'

/** Parse an npm global *.cmd shim into the .js file it launches. */
export function resolveNpmShim(cmdPath) {
  let text
  try { text = readFileSync(cmdPath, 'utf8') } catch { return null }
  // Typical line: "%_prog%"  "%dp0%\node_modules\...\cli.js" %*
  const m = text.match(/%dp0%[\\/]([^\s"']+\.(?:m?js|cjs))/)
  if (m) {
    const rel = m[1].replace(/[\\/]/g, '\\')
    const abs = join(dirname(cmdPath), rel)
    if (existsSync(abs)) return { execPath: process.execPath, argsPrefix: [abs], mode: 'node' }
  }
  const m2 = text.match(/(node_modules[\\/][^\s"']+\.(?:m?js|cjs))/)
  if (m2) {
    const abs = join(dirname(cmdPath), m2[1].replace(/[\\/]/g, '\\'))
    if (existsSync(abs)) return { execPath: process.execPath, argsPrefix: [abs], mode: 'node' }
  }
  return null
}

/** Build the real (execPath, argv, env) for one driver invocation. */
export function buildLaunch({ driver, bin, task, model }) {
  const desc = driver.buildArgs({ task, model, bin })
  const env = { ...process.env, ...(desc.env || {}) }
  let execPath = desc.cmd
  let argv = desc.argv
  if (/\.m?js$/i.test(desc.cmd)) {
    execPath = process.execPath; argv = [desc.cmd, ...desc.argv]
  } else if (/\.(cmd|bat)$/i.test(desc.cmd)) {
    const shim = resolveNpmShim(desc.cmd)
    if (shim) { execPath = shim.execPath; argv = [...shim.argsPrefix, ...desc.argv] }
    else { argv = ['/d', '/s', '/c', desc.cmd, ...desc.argv]; execPath = process.env.COMSPEC || 'cmd.exe' }
  }
  return { execPath, argv, stdinData: desc.stdinData || '', env }
}

function decodeStdout(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.slice(2).toString('utf16le')
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.slice(3).toString('utf8')
  return buf.toString('utf8')
}

/** Run one process with fd stdio; resolve { stdout, stderr, exitCode }. */
export let spawnObserver = null
export function setSpawnObserver(fn) { spawnObserver = fn }

export function runProcess({ execPath, argv, stdinData, env, timeoutMs = 120000, signal }) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cli-hub-'))
  const inPath = join(dir, 'stdin.txt'), outPath = join(dir, 'stdout.bin'), errPath = join(dir, 'stderr.bin')
  try { writeFileSync(inPath, stdinData ?? '') } catch (e) { return Promise.reject(e) }
  const startedAt = Date.now()
  return new Promise((resolve, reject) => {
    let inFd, outFd, errFd
    try { inFd = openSync(inPath, 'r'); outFd = openSync(outPath, 'w'); errFd = openSync(errPath, 'w') }
    catch (e) {
      for (const fd of [inFd, outFd, errFd]) { try { closeSync(fd) } catch {} }
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
      reject(e); return
    }
    let child
    try {
      child = spawn(execPath, argv, { env, windowsHide: true, stdio: [inFd, outFd, errFd] })
      try { spawnObserver?.({ phase: 'start', execPath, argv: [...argv], at: startedAt }) } catch {}
      child.on?.('close', code => { try { spawnObserver?.({ phase: 'exit', execPath, argv: [...argv], code, ms: Date.now() - startedAt }) } catch {} })
    } catch (e) {
      for (const fd of [inFd, outFd, errFd]) { try { closeSync(fd) } catch {} }
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
      reject(e); return
    }
    let settled = false
    const finish = (fn, value) => {
      if (settled) return; settled = true
      for (const fd of [inFd, outFd, errFd]) { try { closeSync(fd) } catch {} }
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
      fn(value)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch {}
      finish(reject, Object.assign(new Error(`CLI 超时（${timeoutMs} ms）`), { code: 'CLI_TIMEOUT' }))
    }, timeoutMs)
    const onAbort = () => {
      try { child.kill() } catch {}
      finish(reject, Object.assign(new Error('请求已取消'), { code: 'ABORTED', failure: { message: '请求已取消', code: 'ABORTED' } }))
    }
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }) }
    child.on('error', (e) => { clearTimeout(timer); finish(reject, e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      let stdout = '', stderr = ''
      try { stdout = decodeStdout(readFileSync(outPath)); stderr = readFileSync(errPath, 'utf8') } catch (e) {
        finish(reject, new Error(`读取 CLI 输出失败：${e.message}`)); return
      }
      finish(resolve, { stdout, stderr, exitCode: code ?? -1 })
    })
  })
}

/**
 * One CLI call. Perch goes through the already-verified backend; others go
 * through buildLaunch/runProcess and the driver's own parseOutput().
 */
export async function runCli({ driver, bin, task, model, config, signal }) {
  const timeoutMs = Number(config.timeoutMs) || 120000
  if (driver.usePerchClient) {
    const r = await runPerch({ task, model, config, signal })
    return { ...r, raw: '' }
  }
  const launch = buildLaunch({ driver, bin, task: clampTask(task), model })
  const { stdout, stderr, exitCode } = await runProcess({ ...launch, timeoutMs, signal })
  let parsed
  try { parsed = driver.parseOutput(stdout) }
  catch (e) { parsed = { ok: false, assistantText: '', error: `输出解析异常：${e.message}`, status: 'parse-error' } }
  if (!parsed.ok && !parsed.error && stderr.trim()) parsed.error = `stderr 尾部：${stderr.slice(-300)}`
  return { ...parsed, exitCode, raw: stdout }
}
