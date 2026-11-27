/**
 * CodeArts 登录：一次性把 refresh_token 换回来。
 *
 * 流程与旧插件一致：本地起回调 → 打开华为 CodeArts 授权页 → 收 code →
 * 用 PKCE + DPoP 换 STS 凭据 → **立刻写回凭据文件**（refresh_token 一次性，
 * 丢了就得重登）。
 *
 * 用法：node login-cli.mjs [--port 53127] [--key CODEARTS_ACCOUNT_03161233]
 */
import { createServer } from 'node:http'
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync, copyFileSync, existsSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { newLoginMaterial, exchangeAuthorizationCode, refreshCredential, isExpired, listModels, chat, readSse, CLIENT_ID, LOGIN_BASE } from './codearts.js'

const CRED_FILE = 'C:/Users/96060/.dsh/.credentials.yaml'
const AUTHORIZE_BASE = 'https://codearts.huaweicloud.com/portal/authorize'
const PLUGIN_NAME = 'snap_AIIDE'
const PLUGIN_VERSION = '5.2.0'
const REDIRECT_PATH = '/oauth/callback'
const TIMEOUT_MS = 10 * 60 * 1000

const args = process.argv.slice(2)
const portArg = args.indexOf('--port')
const port = portArg >= 0 ? Number(args[portArg + 1]) : 53127
const keyArg = args.indexOf('--key')
const credentialKey = keyArg >= 0 ? args[keyArg + 1] : 'CODEARTS_ACCOUNT_03161233'

/** 写回凭据文件：先备份，再替换同一个 key 的 JSON，别动别的条目。 */
function persistCredential(key, credential) {
  if (!existsSync(CRED_FILE)) throw new Error(`凭据文件不存在：${CRED_FILE}`)
  const text = readFileSync(CRED_FILE, 'utf8')
  const pattern = new RegExp(`${key}:\\s*'([^']*)'`)
  const match = text.match(pattern)
  if (!match) throw new Error(`凭据文件里没有 ${key}`)
  copyFileSync(CRED_FILE, `${CRED_FILE}.bak-login-${Date.now()}`)
  const next = text.replace(match[0], `${key}: '${JSON.stringify(credential)}'`)
  writeFileSync(CRED_FILE, next, 'utf8')
}

function openBrowser(url) {
  try {
    const child = process.platform === 'win32'
      ? spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' })
      : spawn('xdg-open', [url], { detached: true, stdio: 'ignore' })
    child.on('error', () => { /* 沙箱里没有 cmd，交给用户手动开 */ })
    child.unref()
    return true
  } catch {
    return false
  }
}

const material = newLoginMaterial()
const ticketId = randomBytes(32).toString('hex')
const redirectUri = `http://127.0.0.1:${port}${REDIRECT_PATH}`
const authorizeUrl = `${AUTHORIZE_BASE}?theme=2&locale=zh-cn&uri_scheme=${CLIENT_ID}&client_id=${CLIENT_ID}`
  + `&port=${port}&code_challenge=${material.codeChallenge}&code_challenge_method=SHA-256`
  + `&ticket_id=${ticketId}&plugin-name=${PLUGIN_NAME}&plugin-version=${PLUGIN_VERSION}`

console.log('[login] 回调地址：', redirectUri)
console.log('[login] 授权地址：', authorizeUrl)
console.log('[login] 已尝试自动打开浏览器；没弹出来就手动复制上面的地址。')

let settled = false
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
  if (url.pathname !== REDIRECT_PATH) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found')
    return
  }
  const code = url.searchParams.get('code')
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
  if (!code) {
    res.end('<meta charset="utf-8"><p>回调里没有 code，授权可能被取消。</p>')
    console.log('[login] 回调缺少 code，等待中止')
    return
  }
  res.end('<meta charset="utf-8"><p>授权已收到，正在换取凭据，这个窗口可以关了。</p>')
  if (settled) return
  settled = true
  try {
    const credential = await exchangeAuthorizationCode({
      code, codeVerifier: material.codeVerifier, redirectUri, jwk: material.jwk,
    })
    persistCredential(credentialKey, credential)
    console.log('[login] 凭据已换到并写回，expires_at =', credential.expires_at)
    const models = await listModels(credential).catch(error => {
      console.log('[login] 模型目录失败：', String(error?.message ?? error).slice(0, 200))
      return []
    })
    console.log('[login] 模型目录：', models.length, models.slice(0, 8).map(m => m.id ?? m.name))
    const res2 = await chat(credential, {
      model: 'deepseek-v4.1-flash',
      messages: [{ role: 'user', content: '只回答两个字：收到' }],
      stream: true, maxTokens: 64,
    }).catch(error => {
      console.log('[login] 聊天失败：', String(error?.message ?? error).slice(0, 200))
      return null
    })
    if (res2) {
      let text = '', reasoning = ''
      await readSse(res2, d => { text += d }, d => { reasoning += d })
      console.log('[login] 聊天 status=', res2.status, 'content=', JSON.stringify(text.slice(0, 80)))
      console.log('[login] 思考链长度=', reasoning.length)
    }
    console.log('[login] 完成。credential expired now?', isExpired(credential))
  } catch (error) {
    console.log('[login] 换凭据失败：', String(error?.message ?? error).slice(0, 300))
  } finally {
    setTimeout(() => server.close(() => process.exit(0)), 300)
  }
})

server.listen(port, '127.0.0.1', () => {
  console.log('[login] 本地回调已就绪，等待授权…')
  if (!openBrowser(authorizeUrl)) console.log('[login] 请手动打开上面的授权地址')
})

setTimeout(() => {
  if (settled) return
  console.log('[login] 等待超时，没有收到回调')
  server.close(() => process.exit(2))
}, TIMEOUT_MS).unref?.()
