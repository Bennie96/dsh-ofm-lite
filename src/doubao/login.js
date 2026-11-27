/**
 * 浏览器扫码登录：起一个专用 Chromium 窗口指向豆包登录页，扫码完成后用 CDP
 * 的 Storage.getCookies 一次取全部 cookie。
 *
 * 为什么不读客户端的 cookie 库：豆包客户端运行时对 `Network\Cookies` 持独占锁，
 * 而且值是 DPAPI 加密的，进程外读不出来。浏览器这边是我们自己起的进程，
 * 抓的就是刚登录的那一刻，不存在「拿到一份旧副本」的问题。
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { quotaRaw, bodyError } from './client.js'

const CHROMIUM_CANDIDATES = [
  join(process.env.ProgramFiles ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  join(process.env['ProgramFiles(x86)'] ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  join(process.env.ProgramFiles ?? '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  join(process.env['ProgramFiles(x86)'] ?? '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
].filter(Boolean)

const LOGIN_URL = 'https://www.doubao.com/chat/'
/** 只留登录态用得上的这几枚，别把埋点、主题、语言这些也塞进凭据。 */
const KEEP_NAMES = [
  'sessionid', 'sessionid_ss', 'uid_tt', 'uid_tt_ss', 'sid_tt', 'sid_guard',
  'ttwid', 'passport_csrf_token', 'passport_csrf_token_default', 's_v_web_id', 'msToken',
]
/** 缺了这几个，服务端就认不出用户，会回 user invalid / user_id=0。 */
const REQUIRED = ['sessionid', 'uid_tt', 'uid_tt_ss', 'sid_tt', 'ttwid']

export function findChromium() {
  for (const path of CHROMIUM_CANDIDATES) if (existsSync(path)) return path
  return ''
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** 一次 CDP 往返：连上浏览器级 WebSocket，发一条命令，收结果。 */
export function cdpCall(wsUrl, method, params = {}, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl)
    const timer = setTimeout(() => { socket.close(); reject(new Error('CDP 超时')) }, timeoutMs)
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, method, params }))
    socket.onerror = event => { clearTimeout(timer); reject(new Error(`CDP 连接失败：${event?.message ?? 'unknown'}`)) }
    socket.onmessage = raw => {
      let message
      try { message = JSON.parse(String(raw.data)) } catch { return }
      if (message.id !== 1) return
      clearTimeout(timer)
      socket.close()
      if (message.error) reject(new Error(message.error.message ?? 'CDP 报错'))
      else resolve(message.result)
    }
  })
}

function cookieHeader(cookies) {
  // 按白名单顺序拼，值里的引号与空白清掉；这样存进凭据的串短且稳定。
  const byName = new Map(cookies.map(cookie => [cookie.name, String(cookie.value ?? '').trim().replace(/^['"]+|['"]+$/g, '')]))
  return KEEP_NAMES
    .filter(name => byName.has(name) && byName.get(name) !== '')
    .map(name => `${name}=${byName.get(name)}`)
    .join('; ')
}

function missing(cookies) {
  const names = new Set(cookies.map(cookie => cookie.name))
  return REQUIRED.filter(name => !names.has(name))
}

/** 本模块只维护一份登录中的会话状态，供面板轮询。 */
export const browserLoginState = {
  state: 'idle', // idle | pending | done | error
  startedAt: 0,
  port: 0,
  message: '',
  missing: [],
  found: 0,
  cookieTail: '',
  check: null,
}

let running = null

/** 起浏览器并开始等扫码。返回之后可以用 browserLoginState 查进度。 */
export async function startBrowserLogin({ timeoutMs = 8 * 60 * 1000, profileDir } = {}) {
  if (running) return { ok: true, already: true, port: browserLoginState.port }
  const chromium = findChromium()
  if (!chromium) throw new Error('没找到 Chrome 或 Edge，扫不了码；可以改用「粘贴 cookie」')
  const dir = profileDir || join(process.env.USERPROFILE ?? '', '.dsh', 'doubao-browser-profile')
  mkdirSync(dir, { recursive: true })
  const port = await freePort()

  Object.assign(browserLoginState, {
    state: 'pending', startedAt: Date.now(), port, message: '已打开登录窗口，请在浏览器里扫码', missing: REQUIRED, found: 0, check: null,
  })

  const child = spawn(chromium, [
    `--user-data-dir=${dir}`,
    `--remote-debugging-port=${port}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate',
    LOGIN_URL,
  ], { detached: false, stdio: 'ignore' })

  running = { child, port }

  ;(async () => {
    let wsUrl = ''
    const deadline = Date.now() + timeoutMs
    try {
      // 等浏览器把调试口开起来
      while (Date.now() < deadline && !wsUrl) {
        try {
          const response = await fetch(`http://127.0.0.1:${port}/json/version`)
          const info = await response.json()
          wsUrl = info.webSocketDebuggerUrl ?? ''
        } catch { /* 还没起来 */ }
        if (!wsUrl) await sleep(1200)
      }
      if (!wsUrl) throw new Error('浏览器调试口没开起来')

      let lastCookies = []
      while (Date.now() < deadline) {
        let cookies = []
        try {
          const result = await cdpCall(wsUrl, 'Storage.getCookies')
          cookies = (result?.cookies ?? []).filter(cookie => KEEP_NAMES.includes(cookie.name))
          lastCookies = cookies
        } catch (error) {
          if (/连接失败/.test(String(error?.message))) { await sleep(1200); continue }
          throw error
        }
        const lack = missing(cookies)
        Object.assign(browserLoginState, { found: cookies.length, missing: lack })

        if (!lack.length) {
          const header = cookieHeader(cookies)
          // 抓到不等于认：拿额度接口验一次，服务端回 200 且无业务错误才算通。
          // 但验不过也要把 cookie 存下来 —— 否则「扫了码却什么都没发生」，无从查起。
          let check
          try {
            const value = await quotaRaw(header)
            check = { status: value.status, error: bodyError(value.text) }
          } catch (error) { check = { status: 0, error: String(error?.message ?? error) } }
          browserLoginState.check = check
          browserLoginState.cookie = header
          browserLoginState.cookieTail = header.slice(-6)
          if (check.status === 200 && !check.error) {
            Object.assign(browserLoginState, { state: 'done', message: '登录成功' })
          } else {
            Object.assign(browserLoginState, {
              state: 'done',
              message: `cookie 抓到了，但服务端不认：${check.error || `HTTP ${check.status}`}`,
            })
          }
          finishBrowser()
          return
        }
        await sleep(2500)
      }
      // 超时了但至少抓到了 sessionid：照样存下来，并说清楚缺哪几枚，
      // 否则用户看到的就是「扫了码，卡片没反应」。
      const stub = lastCookies.some(cookie => cookie.name === 'sessionid')
      if (stub) {
        const header = cookieHeader(lastCookies)
        browserLoginState.cookie = header
        Object.assign(browserLoginState, {
          state: 'done',
          cookieTail: header.slice(-6),
          message: `只抓到部分 cookie（缺 ${missing(lastCookies).join('、') || '无'}），已保存，服务端可能不认`,
        })
        finishBrowser()
        return
      }
      throw new Error('等待超时，窗口已关闭')
    } catch (error) {
      Object.assign(browserLoginState, { state: 'error', message: String(error?.message ?? error) })
      finishBrowser()
    }
  })()

  return { ok: true, port, profileDir: dir, chromium }
}

function finishBrowser() {
  if (!running) return
  const { child } = running
  running = null
  try { child.kill() } catch { /* 已经退了 */ }
}

/** 面板轮询用：把状态抄一份出去（含已抓到的 cookie，成功后取走一次）。 */
export function readBrowserLogin() {
  const { cookie, ...rest } = browserLoginState
  const snapshot = { ...rest }
  if (cookie) { snapshot.cookie = cookie; browserLoginState.cookie = '' }
  return snapshot
}

export function cancelBrowserLogin() {
  finishBrowser()
  if (browserLoginState.state === 'pending') {
    Object.assign(browserLoginState, { state: 'error', message: '已取消' })
  }
  return { ok: true }
}
