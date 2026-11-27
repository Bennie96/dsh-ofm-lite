/**
 * 让 Node 的 fetch 会走系统代理。
 *
 * Node 的 fetch（undici）只认 HTTP(S)_PROXY 环境变量，不读 Windows 的「Internet 设置」。
 * 这台机器上代理是开在系统设置里的（127.0.0.1:7890），于是访问 Google 那几个域名一律
 * `fetch failed`，而国内的渠道直连没事——同一份代码两种结果，很容易被误判成账号问题。
 *
 * 这里做的是窄口子：只给 Google / OpenAI / Anthropic 这些确实被墙的域名套代理，
 * 国内的（豆包、火山、阿里、飞书……）保持直连，免得平白多绕一圈。
 */
import { createRequire } from 'node:module'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

/** 需要出网的域名：命中就走代理，其余一律直连。 */
const PROXY_HOSTS = /(^|\.)(google|googleapis|gstatic|googleusercontent|youtube|ggpht|openai|anthropic|claude)\./i

let installed = false
let agent = null
let proxyUrl = ''
let proxySource = ''

function readWindowsProxy() {
  return new Promise(resolve => {
    execFile('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { windowsHide: true }, (error, stdout) => {
      if (error || !stdout) { resolve(''); return }
      const enabled = /ProxyEnable\s+REG_DWORD\s+0x1/i.test(stdout)
      if (!enabled) { resolve(''); return }
      const match = /ProxyServer\s+REG_SZ\s+(\S+)/i.exec(stdout)
      if (!match) { resolve(''); return }
      let server = match[1].trim()
      // 形如 "http=127.0.0.1:7890;https=127.0.0.1:7890" 时取 https 那一段
      const parts = server.split(';').map(part => part.trim()).filter(Boolean)
      if (parts.length > 1) {
        const https = parts.find(part => part.toLowerCase().startsWith('https='))
        const http = parts.find(part => part.toLowerCase().startsWith('http='))
        server = (https ?? http ?? parts[0]).split('=').pop()
      } else {
        server = parts[0].split('=').pop()
      }
      resolve(server ? `http://${server}` : '')
    })
  })
}

/** 依次找 undici：插件自带的 → DSH 宿主 profile 里的。宿主那份一定在，免得为此装依赖。 */
function resolveUndici(log) {
  const requireLocal = createRequire(import.meta.url)
  try { return requireLocal('undici') } catch { /* 没有就往下找 */ }
  const home = process.env.USERPROFILE ?? ''
  const candidates = ['desktop', 'web', 'cli'].map(name => join(home, '.dsh', 'profiles', name, 'node_modules', 'undici'))
  for (const dir of candidates) {
    if (!existsSync(dir)) continue
    try { return createRequire(join(dir, '..', '..', 'package.json'))('undici') } catch { /* 继续 */ }
  }
  log?.('our-free-model: 没找到 undici，代理改写跳过（Google 系渠道会 fetch failed）')
  return null
}

/**
 * 装上代理改写。重复调用是幂等的；已经装过就只更新代理地址。
 * 返回 { installed, proxyUrl, source } 供面板显示。
 */
export async function installProxyFetch({ log = () => {}, proxyUrl: explicit = '' } = {}) {
  const envProxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || ''
  const found = String(explicit || envProxy || (await readWindowsProxy()) || '').trim()
  proxySource = explicit ? 'settings' : envProxy ? 'env' : found ? 'system' : 'none'

  if (!found) {
    return { installed, proxyUrl, source: 'none' }
  }
  if (installed && found === proxyUrl) return { installed, proxyUrl, source: proxySource }

  const undici = resolveUndici(log)
  if (!undici?.ProxyAgent || !undici?.fetch) return { installed: false, proxyUrl: '', source: 'none' }

  try {
    agent = new undici.ProxyAgent(found)
    proxyUrl = found
  } catch (error) {
    log?.(`our-free-model: 代理地址无效（${found}）：${error?.message ?? error}`)
    return { installed: false, proxyUrl: '', source: 'none' }
  }

  if (!installed) {
    const realFetch = globalThis.fetch
    globalThis.fetch = (input, init) => {
      let host = ''
      try {
        host = new URL(typeof input === 'string' ? input : input?.url ?? String(input)).hostname
      } catch { host = '' }
      if (host && PROXY_HOSTS.test(host)) {
        return undici.fetch(typeof input === 'string' ? input : String(input?.url ?? input), { ...init, dispatcher: agent })
      }
      return realFetch(input, init)
    }
    installed = true
  } else {
    // 地址换了：上面的闭包读的是模块变量 agent，直接换掉即可
  }
  log?.(`our-free-model: 出网代理已接管（${proxyUrl}，来源 ${proxySource}）`)
  return { installed, proxyUrl, source: proxySource }
}

/** 面板显示用：当前是否接管、走哪个地址。 */
export function proxyStatus() {
  return { installed, proxyUrl, source: proxySource }
}
