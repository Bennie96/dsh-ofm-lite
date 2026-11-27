/**
 * channel-pack-update.js — 只更新「渠道节点配置」这一块。
 *
 * 七家渠道的实现全在 vendor/channel-pack/pack.js（上游打的单文件 bundle，
 * 自带账号池与 RPC 调度），我们这版插件只在这上面挂自己的 UI 和路由。上游改了渠道
 * 定义（新模型、新产品、新的调用约定）时，没必要整包替换本插件，换掉这几个文件就行。
 *
 * 版本从哪来：上游的发版顺序是 GitHub Release → npm，中间可能隔几个小时甚至漏发。
 * 早期这里只问 npm 的 dist-tags.latest，结果上游 2.8.9 已经发了、npm 还挂着 2.8.5，
 * 「检查更新」就永远只报 2.8.5。现在三个源都问，取解析得出的最高稳定版本：
 *   - jsDelivr 的 GitHub 版本索引（国内可达，和上游 tag 同步）
 *   - GitHub releases 页面（跟随 /releases/latest 的重定向取 tag）
 *   - npm registry（npmmirror 优先，npmjs 兜底；闭源网络里它是最后的退路）
 * 装的时候按版本来源选通道：npm 有对应版本就下 tarball（带 integrity），
 * 否则按版本从 jsDelivr / raw.githubusercontent 逐文件取。
 *
 * 边界：
 *   - 只接受 vendor/channel-pack 下的白名单文件（pack.js / qoder-auth-wasm.wasm /
 *     NOTICE.md / LICENSE），压缩包里其它路径一律不解出来；
 *   - 装之前把现有目录整体备份到 ~/.dsh/our-free-model/_state/backup/，失败可回退；
 *   - 不假装能热更新：pack 是宿主启动时 import 的，装完必须重启 DSH 才生效，界面照实说。
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { resolveDshHome, DATA_DIR_NAME } from './store.js'
import { compareVersions, parseVersion } from './semver.js'

const PACKAGE_NAME = '@ebony-vinyl/dsh-our-free-model'
const GITHUB_REPO = 'Ebony-Vinyl/dsh-our-free-model'
const PACK_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'vendor', 'channel-pack')
const ALLOWED = ['pack.js', 'qoder-auth-wasm.wasm', 'NOTICE.md', 'LICENSE']
const NPM_REGISTRIES = [
  `https://registry.npmmirror.com/${PACKAGE_NAME.replace('/', '%2f')}`,
  `https://registry.npmjs.org/${PACKAGE_NAME.replace('/', '%2f')}`,
]
const JSDELIVR_INDEX = `https://data.jsdelivr.com/v1/package/gh/${GITHUB_REPO}`
const GITHUB_RELEASES_ATOM = `https://github.com/${GITHUB_REPO}/releases.atom`
const USER_AGENT = 'dsh-ofm-lite'

function statePath() {
  return path.join(resolveDshHome(), DATA_DIR_NAME, 'channel-pack-update.json')
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(statePath(), 'utf8'))
  } catch {
    return {}
  }
}

function writeState(next) {
  const file = statePath()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`)
}

function fingerprintOf(file) {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex').slice(0, 16)
  } catch {
    return ''
  }
}

export function channelPackStatus() {
  const state = readState()
  return {
    localVersion: state.upstreamVersion ?? '',
    localFingerprint: fingerprintOf(path.join(PACK_DIR, 'pack.js')),
    upstreamVersion: state.seenVersion ?? state.upstreamVersion ?? '',
    checkedAt: state.checkedAt ?? 0,
    pendingRestart: state.pendingRestart === true,
    source: state.source ?? '',
    probeErrors: state.probeErrors ?? [],
    packDir: PACK_DIR,
  }
}

async function fetchJson(url, timeoutMs = 15000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

async function fetchBuffer(url, timeoutMs = 60000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'user-agent': USER_AGENT } })
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status })
    return Buffer.from(await res.arrayBuffer())
  } finally {
    clearTimeout(timer)
  }
}

async function fetchText(url, timeoutMs = 20000) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { accept: 'application/atom+xml,text/html;q=0.9,*/*;q=0.8', 'user-agent': USER_AGENT },
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.text()
  } finally {
    clearTimeout(timer)
  }
}

/** 只要正式版：预发布（-macos-unofficial 这类）不参与渠道包更新。 */
function stableVersion(value) {
  const trimmed = String(value ?? '').trim().replace(/^v/, '')
  const parsed = parseVersion(trimmed)
  return parsed === null || parsed.pre !== null ? '' : trimmed
}

function highest(versions) {
  const stable = versions.map(stableVersion).filter(v => v !== '')
  if (stable.length === 0) return ''
  return stable.sort(compareVersions)[stable.length - 1]
}

/**
 * npm：dist-tags 常常落后于 versions（上游发了新版却没动 latest），
 * 所以把 versions 里最高的稳定版和 latest 一起比，取高的那条。
 */
async function probeNpm() {
  const errors = []
  for (const url of NPM_REGISTRIES) {
    try {
      const meta = await fetchJson(url)
      const fromVersions = highest(Object.keys(meta?.versions ?? {}))
      const tagged = stableVersion(meta?.['dist-tags']?.latest)
      const version = fromVersions !== '' && (tagged === '' || compareVersions(fromVersions, tagged) >= 0) ? fromVersions : tagged
      if (version === '') throw new Error('元数据里没有稳定版本')
      const dist = meta?.versions?.[version]?.dist
      if (!dist?.tarball) throw new Error(`元数据里 ${version} 没有 tarball`)
      return { version, source: 'npm', tarball: dist.tarball, integrity: dist.integrity ?? '', registry: url }
    } catch (error) {
      errors.push(`npm ${url}: ${error?.message ?? error}`)
    }
  }
  throw new Error(errors.join(' | '))
}

/** jsDelivr 的 GitHub 索引：镜像国内可达，版本跟着 tag 走，不需要 GitHub API 的配额。 */
async function probeJsdelivr() {
  const data = await fetchJson(JSDELIVR_INDEX)
  const version = highest(Array.isArray(data?.versions) ? data.versions : [])
  if (version === '') throw new Error('索引里没有稳定版本')
  return {
    version,
    source: 'jsdelivr',
    registry: JSDELIVR_INDEX,
    bases: [`https://cdn.jsdelivr.net/gh/${GITHUB_REPO}@${version}/vendor/channel-pack`],
  }
}

/**
 * GitHub 的 releases.atom：条目里的 tag 就是发版顺序，不占 API 配额。
 * 不用 `/releases/latest` —— 上游把 `2.8.9-macos-unofficial` 标成了 latest，
 * 那个跳转只说明「最近一次发布的 release」，不等于插件正式版。
 */
async function probeGithubRelease() {
  const xml = await fetchText(GITHUB_RELEASES_ATOM, 7000)
  const tags = [...xml.matchAll(/<id>tag:github\.com,2008:Repository\/[^<]*\/([^<]+)<\/id>/g)]
    .map(match => decodeURIComponent(match[1]))
  const version = highest(tags)
  if (version === '') throw new Error('atom 里没有稳定版本')
  return {
    version,
    source: 'github',
    registry: GITHUB_RELEASES_ATOM,
    bases: [
      `https://cdn.jsdelivr.net/gh/${GITHUB_REPO}@${version}/vendor/channel-pack`,
      `https://raw.githubusercontent.com/${GITHUB_REPO}/v${version}/vendor/channel-pack`,
    ],
  }
}

/**
 * 探测上游最新版本。三个源并行问，取最高的版本；同版本时按数组顺序保留先到的那条
 * （jsDelivr → GitHub → npm），下载通道跟着它走。并行是为了让不可达的源只花掉
 * 自己那份超时，而不是把整次检查拖到界面的 30 秒上限。
 */
async function probeUpstream() {
  const probes = [probeJsdelivr, probeGithubRelease, probeNpm]
  const settled = await Promise.allSettled(probes.map(probe => probe()))
  const found = []
  const errors = []
  for (const result of settled) {
    if (result.status === 'fulfilled') found.push(result.value)
    else errors.push(String(result.reason?.message ?? result.reason))
  }
  if (found.length === 0) throw new Error(`三个源都拿不到上游版本（${errors.join(' | ')}）`)
  const best = found.reduce((left, right) => compareVersions(right.version, left.version) > 0 ? right : left)
  return { ...best, sources: found.map(item => `${item.source}:${item.version}`), errors: errors.slice(0, 4) }
}

export async function channelPackCheck() {
  const state = readState()
  const upstream = await probeUpstream()
  const next = {
    ...state,
    seenVersion: upstream.version,
    seenTarball: upstream.tarball ?? '',
    seenIntegrity: upstream.integrity ?? '',
    source: upstream.source,
    sources: upstream.sources,
    probeErrors: upstream.errors ?? [],
    checkedAt: Date.now(),
  }
  writeState(next)
  const local = state.upstreamVersion ?? ''
  // 没有版本记录（老状态文件或手工拷贝的 pack）时，用上次装完留下的 pack.js 摘要判断，
  // 免得「全新安装 + 没记录」永远显示可更新。
  const localFingerprint = fingerprintOf(path.join(PACK_DIR, 'pack.js'))
  const recorded = state.files?.['pack.js'] ?? ''
  const outdated = local === ''
    ? (recorded === '' ? true : recorded !== localFingerprint)
    : compareVersions(local, upstream.version) < 0
  return {
    ...channelPackStatus(),
    upstreamVersion: upstream.version,
    upstreamSource: upstream.source,
    sources: upstream.sources,
    tarball: upstream.tarball ?? '',
    outdated,
  }
}

function tarCommand() {
  if (process.platform === 'win32') {
    const sys = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    if (fs.existsSync(sys)) return sys
  }
  return 'tar'
}

/** 解包里只取白名单那几个文件，其余路径不出压缩包。 */
function extractPack(tgz, into) {
  const result = spawnSync(tarCommand(), ['-xzf', tgz, '-C', into, `package/vendor/channel-pack`], {
    encoding: 'utf8',
    windowsHide: true,
  })
  if (result.error) throw new Error(`解包失败（tar 不可用）：${result.error.message}`)
  if (result.status !== 0) throw new Error(`解包失败：${(result.stderr ?? '').slice(0, 200)}`)
  const src = path.join(into, 'package', 'vendor', 'channel-pack')
  if (!fs.existsSync(src)) throw new Error('压缩包里没有 vendor/channel-pack')
  const picked = {}
  for (const name of ALLOWED) {
    const file = path.join(src, name)
    if (fs.existsSync(file)) picked[name] = file
  }
  if (!picked['pack.js']) throw new Error('压缩包里缺 pack.js')
  return picked
}

/** 按版本逐文件取：pack.js 必须有，附属文件缺了只跳过，不整单失败。 */
async function downloadPack(bases, into) {
  const errors = []
  for (const base of bases) {
    try {
      const picked = {}
      for (const name of ALLOWED) {
        try {
          const buffer = await fetchBuffer(`${base}/${name}`, name === 'pack.js' ? 120000 : 30000)
          const file = path.join(into, name)
          fs.writeFileSync(file, buffer)
          picked[name] = file
        } catch (error) {
          if (name === 'pack.js') throw error
        }
      }
      if (picked['pack.js']) return picked
      throw new Error('没有取到 pack.js')
    } catch (error) {
      errors.push(`${base}: ${error?.message ?? error}`)
    }
  }
  throw new Error(`按版本取渠道包失败（${errors.join(' | ')}）`)
}

async function fetchFromUpstream(upstream, workDir) {
  // npm 里真有这个版本才走 tarball：它带 integrity，且解包路径固定。
  if (upstream.source === 'npm' && upstream.tarball) {
    const tgz = path.join(workDir, 'pack.tgz')
    const res = await fetch(upstream.tarball, { headers: { 'user-agent': USER_AGENT } })
    if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`)
    fs.writeFileSync(tgz, Buffer.from(await res.arrayBuffer()))
    return extractPack(tgz, workDir)
  }
  const bases = upstream.bases ?? [
    `https://cdn.jsdelivr.net/gh/${GITHUB_REPO}@${upstream.version}/vendor/channel-pack`,
    `https://raw.githubusercontent.com/${GITHUB_REPO}/v${upstream.version}/vendor/channel-pack`,
  ]
  return downloadPack(bases, workDir)
}

function looksLikePack(file) {
  const text = fs.readFileSync(file, 'utf8')
  if (text.length < 500_000) return false
  return text.includes('createChannelFetch') && text.includes('export {')
}

export async function channelPackApply() {
  const state = readState()
  const upstream = await probeUpstream()
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-pack-'))
  try {
    const picked = await fetchFromUpstream(upstream, workDir)
    if (!looksLikePack(picked['pack.js'])) throw new Error('拿到的 pack.js 不像渠道 bundle（缺 createChannelFetch 或体量不对）')

    // 先备份再覆盖：出问题把目录整个换回来就行。
    const backupDir = path.join(resolveDshHome(), DATA_DIR_NAME, '_state', 'backup', `channel-pack-${Date.now()}`)
    fs.mkdirSync(backupDir, { recursive: true })
    for (const name of fs.readdirSync(PACK_DIR)) {
      fs.copyFileSync(path.join(PACK_DIR, name), path.join(backupDir, name))
    }

    const written = []
    const digests = {}
    for (const name of ALLOWED) {
      if (!picked[name]) continue
      fs.copyFileSync(picked[name], path.join(PACK_DIR, name))
      written.push(name)
      digests[name] = createHash('sha256').update(fs.readFileSync(picked[name])).digest('hex')
    }

    writeState({
      ...state,
      upstreamVersion: upstream.version,
      seenVersion: upstream.version,
      seenTarball: upstream.tarball ?? '',
      seenIntegrity: upstream.integrity ?? '',
      source: upstream.source,
      sources: upstream.sources,
      probeErrors: upstream.errors ?? [],
      files: digests,
      checkedAt: Date.now(),
      updatedAt: Date.now(),
      pendingRestart: true,
      backupDir,
    })

    return {
      ok: true,
      version: upstream.version,
      source: upstream.source,
      files: written,
      backupDir,
      restartRequired: true,
      status: channelPackStatus(),
    }
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }) } catch { /* 临时目录清不掉不影响结果 */ }
  }
}

/** 宿主启动时调用：如果上次装完没重启过，把标记落回 false。 */
export function channelPackMarkLoaded() {
  const state = readState()
  if (state.pendingRestart === true) writeState({ ...state, pendingRestart: false })
}
