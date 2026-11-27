/**
 * CodeArts（华为云）渠道的最小实现。
 *
 * 三块互相独立的能力：
 *   1. OAuth：浏览器授权码 / refresh_token → STS 临时凭据。DPoP 用 node:crypto 签 ES256，
 *      不引第三方库（原插件用 jose，这里是重写）。
 *   2. 请求签名：SDK-HMAC-SHA256，AK/SK 直签，不派生密钥——与华为 Go SDK 一致。
 *   3. 业务调用：chat（SSE）、模型目录、积分。
 *
 * ⚠️ 两个已实测的坑：
 *   - 聊天请求**不能**带 `maas_type: benefit` 头，网关会对它 404（APIG.0101）；
 *     旧插件只在 SSE 报文出现 BENEFIT_NOT_FOUND 时回退，HTTP 层 404 走不到。
 *   - 模型目录必须带 `Agent-Type` 头，缺了报 TM.00001001。
 */
import { createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, sign as cryptoSign, randomBytes } from 'node:crypto'

export const STS_TOKEN_ENDPOINT = 'https://sts.cn-north-4.myhuaweicloud.com/v1/oauth2/tokens'
export const CLIENT_ID = 'codearts-agent'
export const GRANT_AUTHORIZATION_CODE = 'authorization_code'
export const GRANT_REFRESH_TOKEN = 'refresh_token'
export const SNAP_BASE = 'https://snap-access.cn-north-4.myhuaweicloud.com'
export const CHAT_PATH = '/api/v2/chat/completions'
export const MODELS_PATH = '/v1/model/builtin'
/** 套餐与积分：`/snap-manager/v1/statistics/plugin` 同时下发 package 与 metrics。 */
export const PACKAGE_INFO_PATH = '/snap-manager/v1/statistics/plugin'
/** 运营活动（每日登录签到挂在里面）：按 channel 列出口径。 */
export const OPS_DELIVERY_PATH = '/v1/ops/delivery'
export const OPS_CLAIM_PATH = '/v1/ops/claim'
export const OPS_CONFIRM_PATH = '/v1/ops/confirm'
export const OPS_CHANNEL = 'IDE'
export const DAILY_CHECKIN_TYPE = 'USER_LOGIN'
const SNAP_EXTRA = { 'Agent-Type': 'PromptCenter', 'X-Language': 'zh-cn' }
export const LOGIN_BASE = 'https://devcloud.cn-north-4.huaweicloud.com/doer/redirect'

const b64url = buf => Buffer.from(buf).toString('base64url')
const sha256hex = buf => createHash('sha256').update(buf).digest('hex')

/** 从私钥 JWK 还原出可以直接签 DPoP 的密钥对。 */
function keyPairFromJwk(jwk) {
  const privateKey = createPrivateKey({ key: jwk, format: 'jwk' })
  const publicKey = createPublicKey(privateKey)
  const pub = publicKey.export({ format: 'jwk' })
  return { privateKey, publicJwk: { kty: pub.kty, crv: pub.crv, x: pub.x, y: pub.y } }
}

/** DPoP 证明：头部带公钥，负载绑定方法与目标地址。 */
function signDpop(keyPair, htm, htu) {
  const header = { alg: 'ES256', typ: 'dpop+jwt', jwk: keyPair.publicJwk }
  const payload = { htm, htu, iat: Math.floor(Date.now() / 1000), jti: randomBytes(32).toString('hex') }
  const data = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`
  // ES256 要 r||s 的定长拼接，不能是 DER
  const signature = cryptoSign('sha256', Buffer.from(data), { key: keyPair.privateKey, dsaEncoding: 'ieee-p1363' })
  return `${data}.${b64url(signature)}`
}

export class RefreshTokenExpiredError extends Error {
  constructor(message) {
    super(message)
    this.name = 'RefreshTokenExpiredError'
  }
}

async function requestToken(form, jwk, fetchImpl = fetch) {
  const keyPair = keyPairFromJwk(jwk)
  const dpop = signDpop(keyPair, 'POST', STS_TOKEN_ENDPOINT)
  let response
  try {
    response = await fetchImpl(STS_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { DPoP: dpop, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(60_000),
    })
  } catch (error) {
    throw new Error(`CodeArts 令牌请求网络错误：${String(error)}`)
  }
  let data = null
  try { data = await response.json() } catch { data = null }
  if (!response.ok || !data?.credentials) {
    const message = `CodeArts 令牌请求失败：${response.status}${data ? ` ${JSON.stringify(data)}` : ''}`
    const code = String(data?.error_code ?? '')
    if (data?.error === 'invalid_grant' || code.includes('ExpiredRefreshToken')) {
      throw new RefreshTokenExpiredError(message)
    }
    throw new Error(message)
  }
  return data
}

/** 拿 refresh_token 换一批新的 STS 凭据。凭据里的 code_verifier 与 jwk 必须原样复用。 */
export async function refreshCredential(credential, fetchImpl = fetch) {
  if (!credential?.refresh_token) throw new Error('CodeArts 凭据缺少 refresh_token')
  if (!credential?.dpop_private_key_jwk) throw new Error('CodeArts 凭据缺少 DPoP 私钥')
  const token = await requestToken({
    client_id: CLIENT_ID,
    code_verifier: credential.code_verifier ?? '',
    grant_type: GRANT_REFRESH_TOKEN,
    refresh_token: credential.refresh_token,
  }, credential.dpop_private_key_jwk, fetchImpl)
  return credentialFromToken(token, credential.code_verifier, credential.dpop_private_key_jwk)
}

/** 浏览器回调里拿到的 code 换首批凭据。 */
export async function exchangeAuthorizationCode({ code, codeVerifier, redirectUri, jwk, fetchImpl = fetch }) {
  const token = await requestToken({
    client_id: CLIENT_ID,
    code,
    code_verifier: codeVerifier,
    grant_type: GRANT_AUTHORIZATION_CODE,
    redirect_uri: redirectUri,
  }, jwk, fetchImpl)
  return credentialFromToken(token, codeVerifier, jwk)
}

function credentialFromToken(token, codeVerifier, jwk) {
  const c = token.credentials ?? {}
  return {
    access_key_id: c.access_key_id ?? '',
    secret_access_key: c.secret_access_key ?? '',
    security_token: c.security_token ?? '',
    expires_at: c.expiration ?? '',
    refresh_token: token.refresh_token,
    code_verifier: codeVerifier,
    dpop_private_key_jwk: jwk,
  }
}

export function isExpired(credential, slackMs = 5 * 60 * 1000) {
  const at = Date.parse(credential?.expires_at ?? '')
  if (!Number.isFinite(at)) return false
  return Date.now() + slackMs >= at
}

/**
 * SDK-HMAC-SHA256。华为这一版不派生签名密钥：直接用 SK 对 StringToSign 做一次 HMAC。
 * URI 必须以 / 结尾，规范化头按字典序排，x-security-token 参与签名。
 */
export function signRequest(credential, { method, url, body = '', extra = {} }) {
  const parsed = new URL(url)
  let uri = parsed.pathname
  if (!uri.endsWith('/')) uri += '/'
  const query = parsed.search.slice(1)
  const dateStamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
  const payloadHash = sha256hex(body)
  const headers = new Map()
  headers.set('host', parsed.host)
  headers.set('x-sdk-date', dateStamp)
  headers.set('x-sdk-content-sha256', payloadHash)
  headers.set('x-security-token', credential.security_token ?? '')
  for (const [k, v] of Object.entries(extra)) headers.set(k.toLowerCase(), String(v))
  if (String(method).toUpperCase() !== 'GET') headers.set('content-type', 'application/json')
  const signed = [...headers.keys()].sort()
  const canonical = [
    String(method).toUpperCase(), uri, query,
    signed.map(k => `${k}:${headers.get(k) ?? ''}`).join('\n'),
    '', signed.join(';'), payloadHash,
  ].join('\n')
  const stringToSign = `SDK-HMAC-SHA256\n${dateStamp}\n${sha256hex(canonical)}`
  const signature = createHmac('sha256', credential.secret_access_key).update(stringToSign).digest('hex')
  const out = new Headers()
  for (const [k, v] of headers) out.set(k, v)
  out.set('Authorization', `SDK-HMAC-SHA256 Access=${credential.access_key_id},SignedHeaders=${signed.join(';')},Signature=${signature}`)
  return out
}

/** 一次已签名的请求。调用方负责传 body 与额外的业务头。 */
async function signedFetch(credential, { method, url, body = '', extra = {}, fetchImpl = fetch, signal }) {
  const headers = signRequest(credential, { method, url, body, extra })
  return fetchImpl(url, { method, headers, body: body === '' ? undefined : body, signal: signal ?? AbortSignal.timeout(120_000) })
}

export async function listModels(credential, { fetchImpl = fetch, signal } = {}) {
  const url = `${SNAP_BASE}${MODELS_PATH}`
  // Agent-Type 不是自由文本：目录接口认 PromptCenter，缺了或不认都报 TM.00001001
  const response = await signedFetch(credential, {
    method: 'GET', url, extra: { 'Agent-Type': 'PromptCenter', 'X-Language': 'zh-cn' }, fetchImpl, signal,
  })
  if (!response.ok) throw new Error(`CodeArts 模型目录失败：${response.status} ${await response.text().catch(() => '')}`)
  const data = await response.json().catch(() => null)
  const list = data?.builtinModels ?? data?.models ?? data?.data ?? []
  return Array.isArray(list) ? list : []
}

/**
 * 聊天。默认开流；回来的是 OpenAI 形状的 SSE，但**不带** maas_type 头。
 * 返回 { status, text(), stream() } 交给上层转成 LlmAdapter 需要的增量。
 */
export async function chat(credential, { model, messages, stream = true, maxTokens, extraBody = {} }, { fetchImpl = fetch, signal } = {}) {
  const url = `${SNAP_BASE}${CHAT_PATH}`
  const body = JSON.stringify({ model, messages, stream, ...maxTokens ? { max_tokens: maxTokens } : {}, ...extraBody })
  const response = await signedFetch(credential, {
    method: 'POST', url, body,
    extra: { lang: 'en' },
    fetchImpl, signal,
  })
  return response
}

/** 把 SSE 逐块喂给 onDelta；reasoning_content 也算增量，上层决定怎么显示。 */
export async function readSse(response, onDelta, onReasoning) {
  if (!response.body) return
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let cut = buffer.indexOf('\n\n')
    while (cut !== -1) {
      const frame = buffer.slice(0, cut)
      buffer = buffer.slice(cut + 2)
      for (const line of frame.split('\n')) {
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '[DONE]') return
        try {
          const chunk = JSON.parse(payload)
          const delta = chunk?.choices?.[0]?.delta ?? {}
          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content !== '') onReasoning?.(delta.reasoning_content)
          if (typeof delta.content === 'string' && delta.content !== '') onDelta(delta.content)
        } catch { /* 心跳或非 JSON 帧，忽略 */ }
      }
      cut = buffer.indexOf('\n\n')
    }
  }
}

/* ────────────────────────────── 套餐 / 积分 / 签到 ──────────────────────────────
 *
 * 这三样都走 snap-access 的已签名接口，和聊天同一个 ak/sk/security_token，
 * 但必须带上 `Agent-Type: PromptCenter`（华为这个网关按它分流，缺了报 TM.00001001）。
 * 响应一律是 { code, message, data } 信封：code !== 0 就是业务失败，不能当成功解析。
 */

const num = (src, key) => {
  const v = src?.[key]
  if (typeof v === 'number' && Number.isFinite(v)) return v
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v)
    if (Number.isFinite(n)) return n
  }
  return 0
}
const str = (src, key) => (typeof src?.[key] === 'string' ? src[key] : '')
const bool = (src, key) => {
  const v = src?.[key]
  if (typeof v === 'boolean') return v
  if (typeof v === 'string') return v.trim().toLowerCase() === 'true'
  return false
}
const ident = (src, key) => {
  const v = src?.[key]
  if (typeof v === 'string') return v
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return ''
}
const record = (src, key) => (typeof src?.[key] === 'object' && src?.[key] !== null && !Array.isArray(src[key]) ? src[key] : {})

const CREDIT_LABELS = {
  usageTotalPackageCredit: '总积分包',
  usageBasicPackageCredit: '基础积分包',
  usageOnDemandPackageCredit: '按需积分包',
  usageBonusPackageCredit: '赠送积分包',
}

/** 一次已签名的 snap 请求，返回解开的信封。 */
async function snapRequest(credential, { method, path, body, fetchImpl = fetch, signal }) {
  const url = `${SNAP_BASE}${path}`
  let response
  try {
    response = await signedFetch(credential, { method, url, body, extra: SNAP_EXTRA, fetchImpl, signal })
  } catch (error) {
    return { ok: false, code: -1, message: `网络错误：${error instanceof Error ? error.message : String(error)}` }
  }
  const text = await response.text().catch(() => '')
  if (!response.ok) {
    let detail = text.trim().slice(0, 200)
    try {
      const parsed = JSON.parse(text)
      detail = [parsed?.error_code, parsed?.error_msg].filter(Boolean).join(' ') || detail
    } catch { /* 非 JSON 就原样截断 */ }
    return { ok: false, code: response.status, message: detail || `HTTP ${response.status}` }
  }
  let parsed
  try { parsed = JSON.parse(text) } catch {
    return { ok: false, code: -1, message: '响应不是 JSON' }
  }
  if (typeof parsed !== 'object' || parsed === null) return { ok: false, code: -1, message: '响应不是对象' }
  const code = parsed.code
  if (typeof code === 'number') {
    if (code !== 0) return { ok: false, code, message: str(parsed, 'message') || str(parsed, 'msg') || `业务码 ${code}` }
    const data = parsed.data
    return typeof data === 'object' && data !== null ? { ok: true, code, data } : { ok: false, code, message: '响应缺少 data' }
  }
  return { ok: true, code: 0, data: parsed }
}

/** 解析 metrics 里的积分包。字段名按 name 白名单取，避免把 Token 用量当积分。 */
function parseCredits(metrics) {
  if (!Array.isArray(metrics)) return undefined
  const packages = []
  let totalRemain
  let saw = false
  for (const item of metrics) {
    if (typeof item !== 'object' || item === null) continue
    const label = CREDIT_LABELS[str(item, 'name')]
    if (label === undefined) continue
    saw = true
    const total = num(item, 'package_credit_amount')
    const used = num(item, 'package_credit_used')
    const remaining = num(item, 'package_credit_remain')
    if (str(item, 'name') === 'usageTotalPackageCredit') totalRemain = remaining
    if (total <= 0 && remaining <= 0) continue
    packages.push({ name: label, remaining, total, used, active: true })
  }
  if (!saw) return undefined
  const total = Math.round((totalRemain ?? packages.reduce((sum, p) => sum + p.remaining, 0)) * 100) / 100
  return { total, packages }
}

/** 套餐信息 + 积分余额。签到资格要靠 isCreditPackage 判断。 */
export async function fetchPackageInfo(credential, { fetchImpl = fetch, signal } = {}) {
  const result = await snapRequest(credential, { method: 'GET', path: PACKAGE_INFO_PATH, fetchImpl, signal })
  if (!result.ok) return result
  const pkg = record(result.data, 'package')
  const nameCn = str(pkg, 'package_name_cn')
  return {
    ok: true,
    info: {
      isCreditPackage: bool(pkg, 'is_credit_package'),
      isTokenPackage: bool(pkg, 'is_token_package'),
      specCode: str(pkg, 'spec_code'),
      packageName: nameCn !== '' ? nameCn : str(pkg, 'package_name_en'),
      packageStatus: str(pkg, 'status'),
      credit: parseCredits(result.data?.metrics),
    },
  }
}

/** 运营活动列表（含每日登录签到）。 */
export async function fetchActivities(credential, { fetchImpl = fetch, signal } = {}) {
  const result = await snapRequest(credential, {
    method: 'GET', path: `${OPS_DELIVERY_PATH}?channel=${OPS_CHANNEL}`, fetchImpl, signal,
  })
  if (!result.ok) return result
  const items = result.data?.items
  if (!Array.isArray(items)) return { ok: false, code: -1, message: '响应缺少 items' }
  return {
    ok: true,
    activities: items.filter(i => typeof i === 'object' && i !== null && !Array.isArray(i)).map(item => ({
      // 实测 campaignId 可能是数字 1，必须转成字符串再比对
      campaignId: ident(item, 'campaignId'),
      type: str(item, 'type'),
      title: str(item, 'title'),
      claimable: bool(item, 'claimable'),
      status: str(item, 'status'),
      amount: num(item, 'benefitAmount') || num(item, 'amount') || num(item, 'creditAmount'),
    })),
  }
}

const CLAIMED_STATUSES = ['CLAIMED', 'CONFIRMED', 'CONSUMED']

/**
 * 签到状态：合并套餐信息与活动列表。
 * 返回 `eligible=false` 时 UI 应说明原因（Token 计费账号不在积分活动范围）。
 */
export async function fetchCheckinStatus(credential, { fetchImpl = fetch, signal } = {}) {
  const info = await fetchPackageInfo(credential, { fetchImpl, signal })
  if (!info.ok) return { ok: false, message: info.message }
  const activities = await fetchActivities(credential, { fetchImpl, signal })
  if (!activities.ok) return { ok: false, message: activities.message }
  const activity = activities.activities.find(a => a.type === DAILY_CHECKIN_TYPE)
  const eligible = info.info.isCreditPackage
  return {
    ok: true,
    eligible,
    reason: eligible ? '' : (info.info.isTokenPackage ? 'Token 计费账号，不在积分活动范围' : '非积分计费账号，不在积分活动范围'),
    activity: activity
      ? {
        title: activity.title, status: activity.status, claimable: activity.claimable,
        claimed: CLAIMED_STATUSES.includes(activity.status), amount: activity.amount,
      }
      : null,
    credit: info.info.credit,
    packageName: info.info.packageName,
  }
}

/** 领每日签到：先查活动，再 claim，拿到 benefitId 后 confirm 才算完成。 */
export async function claimDailyCheckin(credential, { fetchImpl = fetch, signal } = {}) {
  const info = await fetchPackageInfo(credential, { fetchImpl, signal })
  if (!info.ok) return { kind: 'failed', message: `账户信息查询失败：${info.message}` }
  if (!info.info.isCreditPackage) {
    return { kind: 'inactive', message: info.info.isTokenPackage ? 'Token 计费账号，不在积分活动范围' : '非积分计费账号，不在积分活动范围' }
  }
  const activities = await fetchActivities(credential, { fetchImpl, signal })
  if (!activities.ok) return { kind: 'failed', message: `活动列表查询失败：${activities.message}` }
  const activity = activities.activities.find(a => a.type === DAILY_CHECKIN_TYPE)
  if (!activity) return { kind: 'inactive', message: '未找到每日签到活动' }
  if (!activity.claimable) {
    return CLAIMED_STATUSES.includes(activity.status)
      ? { kind: 'already-claimed', message: '今天已领取' }
      : { kind: 'inactive', message: `当前不可领取（status=${activity.status}）` }
  }
  if (activity.campaignId === '') return { kind: 'failed', message: '活动缺少 campaignId，无法领取' }
  const claim = await snapRequest(credential, {
    method: 'POST', path: OPS_CLAIM_PATH,
    body: JSON.stringify({ campaignId: activity.campaignId, channel: OPS_CHANNEL }),
    fetchImpl, signal,
  })
  if (!claim.ok) return { kind: 'failed', code: claim.code, message: claim.message }
  const benefitId = claim.data?.id
  if (benefitId !== null && benefitId !== undefined) {
    await snapRequest(credential, {
      method: 'POST', path: OPS_CONFIRM_PATH,
      body: JSON.stringify({ campaignId: activity.campaignId }),
      fetchImpl, signal,
    })
  }
  const gain = num(claim.data, 'benefitAmount') || num(claim.data, 'credit') || num(claim.data, 'credits') || num(claim.data, 'creditAmount') || num(claim.data, 'amount')
  return { kind: 'claimed', credit: gain > 0 ? gain : activity.amount }
}

/** PKCE + DPoP 密钥，登录流程开始时生成一次。 */
export function newLoginMaterial() {
  const codeVerifier = randomBytes(48).toString('base64url')
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = pair.privateKey.export({ format: 'jwk' })
  return { codeVerifier, codeChallenge, jwk }
}
