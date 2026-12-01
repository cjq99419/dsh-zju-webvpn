/**
 * Host half of the ZJU WebVPN model bridge.
 *
 * The department's model services are only reachable from the campus network.
 * ZJU publishes them through its Wangruida (wengine) WebVPN at
 * https://webvpn.zju.edu.cn, which rewrites a target URL into
 *
 *     {webvpn}/{scheme}[-{port}]/{hex(iv)}{hex(aes-cfb(host))}{path}
 *
 * and authenticates the caller with the `wengine_vpn_ticket...` cookie.
 *
 * Nothing about the services ships with this package. The panel collects a
 * list of them — each with its own base URL, API key and model ids — and keeps
 * them in local state (`~/.dsh/zju-webvpn/service.json` plus one
 * `ZJU_WEBVPN_KEY_<ID>` credential per service).
 *
 * This host half:
 *   1. runs the WebVPN sign-in (`/do-login`, `/do-confirm-login`,
 *      `/do-second-login`) and keeps the ticket plus the per-session
 *      wrdvpnKey / wrdvpnIV,
 *   2. serves the panel's JSON API on the DSH web server under
 *      `/zju-webvpn/api/*` (same origin as the GUI, no CORS),
 *   3. runs one loopback-only OpenAI-compatible relay that routes
 *      `/s/<service>/v1/...` to that service through the WebVPN, and
 *   4. registers one pi-ai provider per service, but only with models whose
 *      ping succeeded.
 */
import { createCipheriv } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

/** Wangruida's documented default key/iv, used until /user/info reports the real pair. */
const DEFAULT_WRDPVN_KEY_IV = 'wrdvpnisthebest!'
const TICKET_PREFIX = 'wengine_vpn_ticket'
const PASSWORD_CREDENTIAL = 'ZJU_WEBVPN_PASSWORD'
const KEY_REF_PREFIX = 'ZJU_WEBVPN_KEY_'
const LEGACY_KEY_CREDENTIALS = ['ZJU_WEBVPN_UPSTREAM_KEY', 'ZJU_WEBVPN_API_KEY']
const PROVIDER_BASE = 'zju-webvpn'
const API_PREFIX = '/zju-webvpn/api'
const PORT_TRIES = 20
const WEBVPN_TIMEOUT_MS = 20_000
/** Time to first byte from a model service, and the longest silence allowed mid-stream. */
const FIRST_BYTE_TIMEOUT_MS = Number(process.env.DSH_ZJU_FIRST_BYTE_TIMEOUT_MS ?? 120_000)
const STREAM_IDLE_TIMEOUT_MS = Number(process.env.DSH_ZJU_STREAM_IDLE_TIMEOUT_MS ?? 120_000)
/** Written into the provider entry when a model leaves them blank. */
const DEFAULT_CONTEXT_WINDOW = Number(process.env.DSH_ZJU_CONTEXT_WINDOW ?? 131_072)
const DEFAULT_MAX_TOKENS = Number(process.env.DSH_ZJU_MAX_TOKENS ?? 8_192)
/** A ping that has not answered by then is treated as unreachable. */
const VERIFY_TIMEOUT_MS = Number(process.env.DSH_ZJU_VERIFY_TIMEOUT_MS ?? 5_000)

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te',
  'trailer', 'transfer-encoding', 'upgrade', 'content-encoding', 'content-length',
])

function aesCfbHex(keyText, ivText, plainText) {
  const key = Buffer.from(keyText, 'utf8')
  const iv = Buffer.from(ivText, 'utf8')
  const cipher = createCipheriv(`aes-${key.length * 8}-cfb`, key, iv)
  const encrypted = Buffer.concat([cipher.update(Buffer.from(plainText, 'utf8')), cipher.final()])
  return iv.toString('hex') + encrypted.toString('hex')
}

function inputValue(html, name) {
  for (const tag of html.match(/<input[^>]*>/g) ?? []) {
    if (!tag.includes(`name="${name}"`)) continue
    const value = tag.match(/value="([^"]*)"/)
    if (value) return value[1]
  }
  return undefined
}

function parseCookies(response) {
  const raw = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie') ?? ''].filter(Boolean)
  const pairs = []
  for (const line of raw) {
    const first = String(line).split(';')[0] ?? ''
    const eq = first.indexOf('=')
    if (eq > 0) pairs.push([first.slice(0, eq).trim(), first.slice(eq + 1).trim()])
  }
  return pairs
}

/** Accept the announcement's full endpoint as well as the bare version root. */
export function normalizeBaseUrl(value) {
  return String(value ?? '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/completions$/i, '')
    .replace(/\/+$/, '')
}

export function providerIdFor(serviceId) {
  const suffix = String(serviceId).replace(/^svc/, '')
  return suffix === '1' ? PROVIDER_BASE : `${PROVIDER_BASE}-${suffix}`
}

export function keyRefFor(serviceId) {
  return `${KEY_REF_PREFIX}${String(serviceId).toUpperCase()}`
}

function normalizeModel(entry) {
  if (typeof entry === 'string') return { id: entry.trim(), contextWindow: 0, maxTokens: 0, input: ['text'] }
  const id = String(entry?.id ?? entry?.model ?? '').trim()
  const input = Array.isArray(entry?.input)
    ? [...new Set(entry.input.map(String).filter((value) => value === 'text' || value === 'image'))]
    : ['text']
  return {
    id,
    contextWindow: Number(entry?.contextWindow) || 0,
    maxTokens: Number(entry?.maxTokens) || 0,
    input: input.length ? input : ['text'],
  }
}

export function createBridge(ctx, config = {}) {
  const log = (message) => {
    try {
      if (typeof ctx.logger?.info === 'function') ctx.logger.info(message)
      else console.log(message)
    } catch { /* ignore */ }
  }

  const state = {
    webvpnBaseUrl: String(config.webvpnBaseUrl ?? 'https://webvpn.zju.edu.cn').replace(/\/+$/, ''),
    relayPort: Number(config.relayPort ?? 18799),
    /** [{ id, targetBaseUrl, models: [{ id, contextWindow, maxTokens, input }] }] */
    services: [],
    registeredProviders: [],
    adapterHandle: null,
    session: null,          // { username, ticket, urlKey, urlIv, loggedInAt }
    pending: null,          // in-flight sign-in awaiting confirmation or a code
    cookies: new Map(),
    lastError: null,
    relayPortActual: null,
    server: null,
    username: String(config.username ?? ''),
    passwordSaved: false,
    sessionExpired: false,
    restoreFailed: false,
    /** "serviceId::model" -> { ok, ms, error } */
    verified: new Map(),
    /** serviceId -> whether an API key is stored for it */
    keyPresence: {},
    lastHeartbeat: 0,
    heartbeatTimer: null,
  }

  // ---------------------------------------------------------------- storage --
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const stateDir = join(dshHome, 'zju-webvpn')
  const stateFile = join(stateDir, 'session.json')
  const servicesFile = join(stateDir, 'service.json')

  function loadSession() {
    try {
      if (!existsSync(stateFile)) return
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8'))
      if (parsed && typeof parsed.username === 'string' && parsed.username) state.username = parsed.username
      if (parsed && typeof parsed.ticket === 'string' && parsed.ticket) {
        state.session = {
          username: String(parsed.username ?? ''),
          ticket: parsed.ticket,
          urlKey: String(parsed.urlKey ?? DEFAULT_WRDPVN_KEY_IV),
          urlIv: String(parsed.urlIv ?? DEFAULT_WRDPVN_KEY_IV),
          loggedInAt: Number(parsed.loggedInAt ?? 0),
        }
        state.cookies.set('wengine_vpn_ticketwebvpn_zju_edu_cn', parsed.ticket)
      }
    } catch (error) {
      log(`[zju-webvpn] could not read session: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function saveSession() {
    try {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 })
      writeFileSync(stateFile, JSON.stringify({
        username: state.session?.username || state.username || '',
        ...(state.session ?? {}),
      }, null, 2), { mode: 0o600 })
    } catch (error) {
      log(`[zju-webvpn] could not persist session: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function loadServices() {
    try {
      if (!existsSync(servicesFile)) return
      const parsed = JSON.parse(readFileSync(servicesFile, 'utf8'))
      const rows = Array.isArray(parsed?.services)
        ? parsed.services
        : (parsed?.targetBaseUrl ? [{ ...parsed, id: 'svc1' }] : [])
      const seen = new Set()
      state.services = rows.map((row, index) => {
        const models = []
        for (const entry of Array.isArray(row?.models) ? row.models : []) {
          const model = normalizeModel(entry)
          if (!model.id || seen.has(`${index}:${model.id}`)) continue
          seen.add(`${index}:${model.id}`)
          if (!model.contextWindow) model.contextWindow = Number(row?.contextWindow) || 0
          if (!model.maxTokens) model.maxTokens = Number(row?.maxTokens) || 0
          models.push(model)
        }
        return {
          id: String(row?.id ?? `svc${index + 1}`),
          targetBaseUrl: normalizeBaseUrl(row?.targetBaseUrl),
          models,
          registered: Array.isArray(row?.registered)
            ? row.registered.map(String).filter((id) => models.some((model) => model.id === id))
            : [],
        }
      }).filter((row) => row.targetBaseUrl)
      state.registeredProviders = Array.isArray(parsed?.registeredProviders)
        ? parsed.registeredProviders.map(String)
        : []
    } catch (error) {
      log(`[zju-webvpn] could not read service parameters: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function saveServices() {
    try {
      mkdirSync(stateDir, { recursive: true, mode: 0o700 })
      writeFileSync(servicesFile, JSON.stringify({
        services: state.services,
        registeredProviders: state.registeredProviders,
      }, null, 2), { mode: 0o600 })
    } catch (error) {
      log(`[zju-webvpn] could not persist service parameters: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // ------------------------------------------------------------ credentials --
  const credentials = () => {
    try { return ctx.get('credentials') } catch { return undefined }
  }

  async function resolveCredential(ref) {
    const service = credentials()
    if (!service) return undefined
    try {
      const resolved = await service.resolve(ref)
      const value = typeof resolved === 'string' ? resolved : resolved?.value
      return typeof value === 'string' && value ? value : undefined
    } catch { return undefined }
  }

  async function storeCredential(ref, value) {
    const service = credentials()
    if (!service || !value) return false
    try {
      await service.set(ref, value)
      return true
    } catch (error) {
      log(`[zju-webvpn] could not store ${ref}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  async function removeCredential(ref) {
    const service = credentials()
    if (!service) return false
    try {
      if (typeof service.unset === 'function') await service.unset(ref)
      return true
    } catch (error) {
      log(`[zju-webvpn] could not remove ${ref}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  async function clearCredential(ref) {
    const service = credentials()
    if (!service) return false
    try {
      await service.unset(ref)
      return true
    } catch { return false }
  }

  const storedPassword = () => resolveCredential(PASSWORD_CREDENTIAL)
  const rememberPassword = (password) => storeCredential(PASSWORD_CREDENTIAL, password)
  const serviceKey = (service) => resolveCredential(keyRefFor(service.id))

  // ------------------------------------------------------------- networking --
  function cookieHeader() {
    return [...state.cookies.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
  }

  function rememberCookies(response) {
    for (const [name, value] of parseCookies(response)) {
      if (value === '') state.cookies.delete(name)
      else state.cookies.set(name, value)
    }
    return [...state.cookies.entries()].find(([name]) => name.startsWith(TICKET_PREFIX))?.[1]
  }

  async function withTimeout(promise, ms) {
    let timer
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('WebVPN 请求超时')), ms)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  async function webvpnFetch(path, init = {}) {
    const headers = { ...(init.headers ?? {}) }
    const cookie = cookieHeader()
    if (cookie) headers.cookie = cookie
    const response = await withTimeout(
      fetch(`${state.webvpnBaseUrl}${path}`, { ...init, headers, redirect: 'manual' }),
      WEBVPN_TIMEOUT_MS,
    )
    rememberCookies(response)
    return response
  }

  async function postForm(path, body) {
    const response = await webvpnFetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: body ?? undefined,
    })
    const text = await response.text()
    try {
      return JSON.parse(text)
    } catch {
      throw new Error(`WebVPN 返回了非 JSON 响应（HTTP ${response.status}）`)
    }
  }

  // ------------------------------------------------------------------ login --
  async function beginLogin(username, password) {
    state.lastError = null
    state.cookies.clear()

    const loginPage = await webvpnFetch('/login', { headers: { accept: 'text/html' } })
    const html = await loginPage.text()
    const csrf = inputValue(html, '_csrf')
    const captchaId = inputValue(html, 'captcha_id') ?? ''
    const cipher = html.match(/encrypt\s*\([^,]+,\s*"([^"]+)"\s*,\s*"([^"]+)"\s*\)/)
    if (!csrf) throw new Error('无法读取 WebVPN 登录页（缺少 _csrf），登录页结构可能已变化')
    if (!cipher) throw new Error('无法读取 WebVPN 登录页的密码加密参数')

    state.pending = { username, password, csrf, captchaId, key: cipher[1], iv: cipher[2], phone: '' }

    const payload = await postForm('/do-login', new URLSearchParams({
      _csrf: csrf,
      auth_type: 'local',
      username,
      sms_code: '',
      password: aesCfbHex(cipher[1], cipher[2], password),
      captcha: '',
      needCaptcha: 'false',
      captcha_id: captchaId,
    }))
    return interpretLogin(payload)
  }

  function interpretLogin(payload) {
    if (payload?.success) return finishLogin()
    switch (payload?.error) {
      case 'NEED_CONFIRM':
        return { status: 'need-confirm', message: payload.message ?? '该账号已经登录，继续登录将踢掉其他已登录账号' }
      case 'NEED_TWO_STEP': {
        const phone = String(payload.phone ?? '')
        if (state.pending) state.pending.phone = phone
        return {
          status: 'need-sms',
          phone,
          maskedPhone: phone.length >= 11 ? `${phone.slice(0, 3)}****${phone.slice(7)}` : phone,
        }
      }
      case 'NEED_TWO_STEP_TOTP':
        return { status: 'need-totp' }
      default:
        throw new Error(`${String(payload?.error ?? 'ERROR')}：${String(payload?.message ?? '登录失败')}`)
    }
  }

  async function confirmLogin() {
    if (!state.pending) throw new Error('没有待确认的登录，请重新输入账号密码')
    const payload = await postForm('/do-confirm-login', null)
    return interpretLogin(payload ?? { success: true })
  }

  async function submitSecondFactor(code) {
    if (!state.pending) throw new Error('没有等待验证码的登录，请重新输入账号密码')
    if (!/^\d{4,8}$/.test(String(code ?? ''))) throw new Error('请输入收到的数字验证码')
    const payload = await postForm('/do-second-login', new URLSearchParams({
      username: state.pending.username,
      code: String(code),
    }))
    return interpretLogin(payload)
  }

  async function resendSms() {
    if (!state.pending) throw new Error('没有等待验证码的登录')
    const payload = await postForm('/send-sms/', new URLSearchParams({
      username: state.pending.username,
      auth_type: 'local',
    }))
    if (!payload?.success) throw new Error(String(payload?.message ?? '验证码发送失败'))
    return true
  }

  async function loginWithTicket(raw) {
    state.lastError = null
    state.cookies.clear()
    const text = String(raw ?? '').trim()
    if (!text) throw new Error('请粘贴 ticket cookie')
    if (text.includes('=')) {
      for (const part of text.split(';')) {
        const eq = part.indexOf('=')
        if (eq > 0) state.cookies.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim())
      }
    } else {
      state.cookies.set('wengine_vpn_ticketwebvpn_zju_edu_cn', text)
    }
    if (![...state.cookies.keys()].some((name) => name.startsWith(TICKET_PREFIX))) {
      throw new Error('粘贴的内容里没有 wengine_vpn_ticket… cookie')
    }
    const infoResponse = await webvpnFetch('/user/info', { headers: { accept: 'application/json' } })
    if (infoResponse.status >= 300) throw new Error('ticket 无效或已过期，请在浏览器里重新登录 WebVPN 后再复制')
    const info = await infoResponse.json().catch(() => null)
    if (!info || (!info.username && !info.wrdvpnKey)) throw new Error('ticket 无效：WebVPN 没有返回账号信息')
    state.pending = { username: String(info.username ?? state.username), password: '', csrf: '', captchaId: '', key: '', iv: '' }
    return finishLogin()
  }

  async function finishLogin() {
    const pending = state.pending
    let urlKey = DEFAULT_WRDPVN_KEY_IV
    let urlIv = DEFAULT_WRDPVN_KEY_IV
    let account = pending?.username ?? state.username
    try {
      const infoResponse = await webvpnFetch('/user/info', { headers: { accept: 'application/json' } })
      const info = await infoResponse.json()
      if (typeof info?.wrdvpnKey === 'string' && info.wrdvpnKey) urlKey = info.wrdvpnKey
      if (typeof info?.wrdvpnIV === 'string' && info.wrdvpnIV) urlIv = info.wrdvpnIV
      if (typeof info?.username === 'string' && info.username) account = info.username
    } catch { /* keep the documented default key pair */ }

    const ticket = [...state.cookies.entries()].find(([name]) => name.startsWith(TICKET_PREFIX))?.[1]
    if (!ticket) throw new Error('WebVPN 登录成功但没有拿到 ticket cookie')

    state.session = { username: account, ticket, urlKey, urlIv, loggedInAt: Date.now() }
    state.username = account
    saveSession()
    if (pending?.password) state.passwordSaved = await rememberPassword(pending.password)
    state.pending = null
    state.restoreFailed = false
    log(`[zju-webvpn] signed in to WebVPN as ${account}`)
    return { status: 'signed-in' }
  }

  async function ensureSession() {
    if (state.session?.ticket) return state.session
    const password = await storedPassword()
    const username = state.session?.username || state.username
    if (!username || !password) {
      throw new Error('尚未登录 WebVPN：请在侧边栏打开「浙大内网模型」完成一次登录')
    }
    const result = await beginLogin(username, password)
    if (result.status === 'signed-in') return state.session
    if (result.status === 'need-confirm') {
      if (state.sessionExpired) {
        await confirmLogin()
        if (state.session?.ticket) {
          state.sessionExpired = false
          return state.session
        }
      }
      state.restoreFailed = true
      throw new Error('WebVPN 会话已过期，该账号在别处还有登录；请在侧边栏「浙大内网模型」里点「重新登录」')
    }
    state.restoreFailed = true
    throw new Error('自动登录需要短信/动态口令验证，请在侧边栏的「浙大内网模型」里手动完成一次登录')
  }

  // ----------------------------------------------------------- URL encoding --
  function encodeHost(hostname) {
    const key = state.session?.urlKey || DEFAULT_WRDPVN_KEY_IV
    const iv = state.session?.urlIv || DEFAULT_WRDPVN_KEY_IV
    return aesCfbHex(key, iv, hostname)
  }

  function toWebvpnUrl(targetUrl) {
    const url = new URL(targetUrl)
    const scheme = `${url.protocol.replace(':', '')}${url.port ? `-${url.port}` : ''}`
    return `${state.webvpnBaseUrl}/${scheme}/${encodeHost(url.hostname)}${url.pathname}${url.search}`
  }

  // ---------------------------------------------------------------- proxying --
  async function forward(service, method, relayPath, body, signal) {
    const suffix = relayPath.replace(/^\/v1(?=\/|$)/, '')
    const target = `${service.targetBaseUrl}${suffix}`
    const headers = {
      accept: 'text/event-stream, application/json',
      'accept-encoding': 'identity',
      cookie: cookieHeader(),
    }
    if (body && body.length) headers['content-type'] = 'application/json'
    const key = (await serviceKey(service)) || String(config.upstreamApiKey ?? '')
    if (key) headers.authorization = `Bearer ${key}`
    return fetch(toWebvpnUrl(target), {
      method,
      headers,
      body: body && body.length ? body : undefined,
      redirect: 'manual',
      signal,
    })
  }

  function isLoginRedirect(response) {
    if (response.status < 300 || response.status >= 400) return false
    return (response.headers.get('location') ?? '').includes('/login')
  }

  async function requestWithRecovery(service, method, relayPath, body, signal) {
    await ensureSession()
    let upstream = await forward(service, method, relayPath, body, signal)
    if (isLoginRedirect(upstream)) {
      await upstream.body?.cancel()
      state.sessionExpired = Boolean(state.session?.ticket)
      state.session = null
      saveSession()
      await ensureSession()
      upstream = await forward(service, method, relayPath, body, signal)
    }
    return upstream
  }

  /** Resolve the relay path to a service: `/s/<id>/v1/...`, or legacy `/v1/...`. */
  function routeService(path) {
    const match = path.match(/^\/s\/([^/]+)(\/v1(?:\/.*)?)$/)
    if (match) {
      const service = state.services.find((entry) => entry.id === match[1])
      return service ? { service, relayPath: match[2] } : { service: null, relayPath: match[2] }
    }
    if (path === '/v1' || path.startsWith('/v1/')) {
      return { service: state.services[0] ?? null, relayPath: path }
    }
    return { service: null, relayPath: path }
  }

  async function proxy(req, res, body, service, relayPath) {
    const controller = new AbortController()
    let timeoutKind = ''
    const firstByteMs = Number(config.requestTimeoutMs ?? FIRST_BYTE_TIMEOUT_MS)
    const idleMs = Number(config.streamIdleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS)
    const firstByte = setTimeout(() => { timeoutKind = 'first-byte'; controller.abort() }, firstByteMs)
    const onClose = () => controller.abort()
    res.on('close', onClose)

    let upstream
    try {
      upstream = await requestWithRecovery(service, req.method ?? 'GET', relayPath, body, controller.signal)
    } catch (error) {
      clearTimeout(firstByte)
      res.off('close', onClose)
      state.lastError = error instanceof Error ? error.message : String(error)
      if (timeoutKind === 'first-byte') {
        return json(res, 504, { error: { message: `模型服务 ${Math.round(firstByteMs / 1000)} 秒没有响应`, type: 'webvpn_timeout' } })
      }
      const notSignedIn = /尚未登录|重新登录|自动登录需要|自动登录/.test(state.lastError)
      return json(res, notSignedIn ? 401 : 502, {
        error: {
          message: notSignedIn ? state.lastError : `WebVPN 转发失败：${state.lastError}`,
          type: notSignedIn ? 'webvpn_not_signed_in' : 'webvpn_proxy_error',
        },
      })
    }
    clearTimeout(firstByte)

    if (isLoginRedirect(upstream)) {
      res.off('close', onClose)
      state.session = null
      saveSession()
      return json(res, 401, { error: { message: 'WebVPN 会话已过期，请重新登录', type: 'webvpn_session_expired' } })
    }

    const outHeaders = {}
    upstream.headers.forEach((value, name) => {
      if (!HOP_BY_HOP.has(name.toLowerCase())) outHeaders[name] = value
    })
    if (!outHeaders['content-type']) outHeaders['content-type'] = 'application/json'
    res.writeHead(upstream.status, outHeaders)
    res.flushHeaders?.()
    res.socket?.setNoDelay?.(true)
    if (!upstream.body) {
      res.off('close', onClose)
      return res.end()
    }

    const reader = upstream.body.getReader()
    let idle = null
    const armIdle = () => {
      clearTimeout(idle)
      idle = setTimeout(() => { timeoutKind = 'idle'; controller.abort() }, idleMs)
    }
    armIdle()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        armIdle()
        if (value && value.length && !res.write(Buffer.from(value))) {
          await new Promise((resolve) => res.once('drain', resolve))
        }
      }
    } catch { /* aborted by the client, a timeout, or a broken upstream */ }
    finally {
      clearTimeout(idle)
      res.off('close', onClose)
      try { res.end() } catch { /* ignore */ }
    }
  }

  /**
   * Ask the WebVPN for the account once in a while. It keeps an idle session
   * warm and, when the ticket is already dead, re-signs in before the next
   * model call has to.
   */
  async function heartbeat() {
    if (!state.session?.ticket) return
    try {
      const response = await webvpnFetch('/user/info', { headers: { accept: 'application/json' } })
      if (response.status < 300) {
        await response.text()
        state.lastHeartbeat = Date.now()
        return
      }
      await response.body?.cancel()
      if (!isLoginRedirect(response)) return
      state.sessionExpired = true
      state.session = null
      saveSession()
      await ensureSession()
      state.lastHeartbeat = Date.now()
      log('[zju-webvpn] session refreshed by heartbeat')
    } catch (error) {
      log(`[zju-webvpn] heartbeat failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function startHeartbeat() {
    const period = Number(config.keepAliveMs ?? 4 * 60_000)
    if (!(period > 0)) return
    clearInterval(state.heartbeatTimer)
    state.heartbeatTimer = setInterval(() => { void heartbeat() }, period)
    if (typeof state.heartbeatTimer?.unref === 'function') state.heartbeatTimer.unref()
  }

  // ------------------------------------------------------------ verification --
  function verdictOf(serviceId, model) {
    return state.verified.get(`${serviceId}::${model}`)
  }

  function verifiedModelsOf(service) {
    return service.models.filter((model) =>
      verdictOf(service.id, model.id)?.ok || service.registered.includes(model.id))
  }

  async function verifyModels(serviceIds, onlyModel) {
    const targets = state.services.filter((service) => !serviceIds?.length || serviceIds.includes(service.id))
    if (!targets.length) throw new Error('先在面板里填好内网服务和模型 ID')
    await ensureSession()
    const results = []
    for (const service of targets) {
      const models = onlyModel ? service.models.filter((model) => model.id === onlyModel) : service.models
      for (const model of models) {
        const key = `${service.id}::${model.id}`
        state.verified.delete(key)
        const started = Date.now()
        const pingTimeout = Number(config.verifyTimeoutMs ?? VERIFY_TIMEOUT_MS)
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), pingTimeout)
        try {
          const response = await requestWithRecovery(service, 'POST', '/v1/chat/completions', Buffer.from(JSON.stringify({
            model: model.id,
            messages: [{ role: 'user', content: 'ping' }],
            max_tokens: 16,
            stream: false,
          })), controller.signal)
          const text = await response.text()
          if (isLoginRedirect(response)) throw new Error('WebVPN 会话已过期，请重新登录')
          if (!response.ok) throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`)
          let parsed
          try { parsed = JSON.parse(text) } catch { throw new Error('响应不是 JSON') }
          if (!Array.isArray(parsed?.choices)) throw new Error('响应里没有 choices')
          const result = { ok: true, ms: Date.now() - started, error: '' }
          state.verified.set(key, result)
          results.push({ service: service.id, id: model.id, ...result })
        } catch (error) {
          const message = controller.signal.aborted
            ? `测试超时（${Math.round(pingTimeout / 1000)} 秒）：WebVPN 或该地址没有响应`
            : error instanceof Error ? error.message : String(error)
          const result = { ok: false, ms: Date.now() - started, error: message }
          state.verified.set(key, result)
          results.push({ service: service.id, id: model.id, ...result })
        } finally {
          clearTimeout(timer)
        }
      }
    }
    return results
  }

  // ----------------------------------------------------------------- adapter --
  // Models are published through the `llm` service instead of the user's profile
  // config. An adapter registration belongs to this plugin's fiber, so unloading
  // the bundle withdraws the routes: nothing is left in cordis.patch.yml and no
  // provider can outlive the plugin.
  function llmService() {
    try { return ctx.get('llm') } catch { return undefined }
  }

  function routeServiceOf(providerId) {
    const service = state.services.find((entry) => providerIdFor(entry.id) === providerId)
    if (!service) throw new Error(`未知的模型提供商：${providerId}`)
    return service
  }

  function providerDisplayName(service) {
    const providerId = providerIdFor(service.id)
    return `浙大内网模型${providerId === PROVIDER_BASE ? '' : ` ${providerId.slice(PROVIDER_BASE.length + 1)}`}`
  }

  function contentText(content) {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    let text = ''
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') text += block.text
    }
    return text
  }

  function openAiBody(options) {
    const messages = []
    if (typeof options.system === 'string' && options.system.trim()) messages.push({ role: 'system', content: options.system })
    for (const message of options.messages ?? []) {
      const content = message?.content
      if (message.role === 'tool') {
        messages.push({ role: 'tool', tool_call_id: String(message.source?.callId ?? ''), content: contentText(content) })
        continue
      }
      if (message.role === 'assistant') {
        const entry = { role: 'assistant', content: contentText(content) }
        const calls = []
        for (const block of Array.isArray(content) ? content : []) {
          if (block?.type !== 'tool-call') continue
          calls.push({
            id: String(block.id ?? ''),
            type: 'function',
            function: {
              name: String(block.name ?? ''),
              arguments: typeof block.arguments === 'string' && block.arguments ? block.arguments : '{}',
            },
          })
        }
        if (calls.length) {
          entry.tool_calls = calls
          if (!entry.content) entry.content = null
        }
        messages.push(entry)
        continue
      }
      const role = message.role === 'system' || message.role === 'developer' ? 'system' : 'user'
      messages.push({ role, content: contentText(content) })
    }
    const body = { model: options.model, messages, stream: true }
    if (Number.isFinite(options.maxTokens) && options.maxTokens > 0) body.max_tokens = options.maxTokens
    if (typeof options.temperature === 'number') body.temperature = options.temperature
    if (Array.isArray(options.stop) && options.stop.length) body.stop = options.stop
    const tools = (Array.isArray(options.tools) ? options.tools : []).filter((tool) => typeof tool?.name === 'string' && tool.name)
    if (tools.length) {
      body.tools = tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: typeof tool.description === 'string' ? tool.description : '',
          parameters: tool.parameters ?? { type: 'object', properties: {} },
        },
      }))
      body.tool_choice = 'auto'
    }
    return body
  }

  function reasonOf(finishReason) {
    const raw = String(finishReason ?? '')
    if (raw === 'tool_calls' || raw === 'function_call') return { kind: 'tool-calls' }
    if (raw === 'length') return { kind: 'max-tokens' }
    return { kind: 'stop' }
  }

  // OpenAI chat-completions SSE -> the harness StreamChunk protocol: one
  // block-start per content block, its deltas, one block-end, then usage and a
  // single terminal finish chunk.
  async function* parseOpenAiStream(response) {
    const blocks = new Map()
    const order = []
    let nextIndex = 0
    let reason
    const usage = { inputTokens: 0, outputTokens: 0 }

    const startBlock = (key, kind) => {
      const block = { key, index: nextIndex++, kind, text: '', closed: false, call: null }
      blocks.set(key, block)
      order.push(block)
      return block
    }
    const closeBlock = (block) => {
      block.closed = true
      if (block.kind === 'text') return { type: 'block-end', index: block.index, block: { type: 'text', text: block.text } }
      if (block.kind === 'reasoning') return { type: 'block-end', index: block.index, block: { type: 'reasoning', text: block.text } }
      return {
        type: 'block-end',
        index: block.index,
        block: { type: 'tool-call', id: block.call.id, name: block.call.name, arguments: block.call.arguments || '{}' },
      }
    }

    const decoder = new TextDecoder()
    let buffer = ''
    let finished = false
    for await (const raw of response.body) {
      buffer += decoder.decode(raw, { stream: true })
      let newline
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, '').trim()
        buffer = buffer.slice(newline + 1)
        if (!line || line.startsWith(':')) continue
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '[DONE]') { finished = true; break }
        let event
        try { event = JSON.parse(payload) } catch { continue }
        if (event?.error) throw new Error(String(event.error.message ?? event.error))
        if (event?.usage) {
          usage.inputTokens = Number(event.usage.prompt_tokens ?? usage.inputTokens) || 0
          usage.outputTokens = Number(event.usage.completion_tokens ?? usage.outputTokens) || 0
        }
        const choice = Array.isArray(event?.choices) ? event.choices[0] : undefined
        const delta = choice?.delta ?? {}
        const reasoning = typeof delta.reasoning_content === 'string'
          ? delta.reasoning_content
          : (typeof delta.reasoning === 'string' ? delta.reasoning : '')
        if (reasoning) {
          let block = blocks.get('reasoning')
          if (!block) {
            block = startBlock('reasoning', 'reasoning')
            yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
          }
          block.text += reasoning
          yield { type: 'reasoning-delta', index: block.index, text: reasoning }
        }
        if (typeof delta.content === 'string' && delta.content) {
          let block = blocks.get('text')
          if (!block) {
            block = startBlock('text', 'text')
            yield { type: 'block-start', index: block.index, blockType: 'text' }
          }
          block.text += delta.content
          yield { type: 'text-delta', index: block.index, text: delta.content }
        }
        for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
          const callKey = `call-${call.index ?? 0}`
          let block = blocks.get(callKey)
          if (!block) {
            block = startBlock(callKey, 'tool-call')
            block.call = { id: String(call.id ?? `call_${callKey}`), name: String(call.function?.name ?? ''), arguments: '' }
            yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
            yield { type: 'tool-call-delta', index: block.index, id: block.call.id, name: block.call.name, argumentsDelta: '' }
          }
          if (call.id) block.call.id = String(call.id)
          if (call.function?.name) block.call.name = String(call.function.name)
          const argumentsDelta = typeof call.function?.arguments === 'string' ? call.function.arguments : ''
          if (argumentsDelta) {
            block.call.arguments += argumentsDelta
            yield { type: 'tool-call-delta', index: block.index, id: block.call.id, name: block.call.name, argumentsDelta }
          }
        }
        if (choice?.finish_reason) reason = reasonOf(choice.finish_reason)
      }
      if (finished) break
    }

    if (!order.length) throw new Error('模型没有返回任何内容（响应为空）')
    for (const block of order) {
      if (!block.closed) yield closeBlock(block)
    }
    const hasToolCalls = order.some((block) => block.kind === 'tool-call')
    yield { type: 'usage', usage }
    yield { type: 'finish', reason: reason ?? (hasToolCalls ? { kind: 'tool-calls' } : { kind: 'stop' }) }
  }

  async function* streamModel(providerId, options) {
    const service = routeServiceOf(providerId)
    const entry = service.models.find((model) => model.id === options.model)
    if (!entry) throw new Error(`模型 ${options.model} 不在 ${providerId} 的列表里`)
    const body = Buffer.from(JSON.stringify(openAiBody(options)))
    const response = await requestWithRecovery(service, 'POST', '/v1/chat/completions', body, options.signal)
    if (isLoginRedirect(response)) throw new Error('WebVPN 会话已过期，请重新登录')
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      throw new Error(`上游返回 HTTP ${response.status}${text ? `：${text.slice(0, 200)}` : ''}`)
    }
    yield* parseOpenAiStream(response)
  }

  function modelInfoOf(providerId, modelId) {
    const service = routeServiceOf(providerId)
    const entry = service.models.find((model) => model.id === modelId)
    if (!entry) throw new Error(`模型 ${modelId} 不在 ${providerId} 的列表里`)
    return {
      provider: providerId,
      id: entry.id,
      name: entry.id,
      context: { contextWindow: entry.contextWindow || DEFAULT_CONTEXT_WINDOW },
      defaultMaxTokens: entry.maxTokens || DEFAULT_MAX_TOKENS,
      inputModalities: ['text'],
    }
  }

  function createAdapter() {
    return {
      providerInfo(providerId) {
        return { id: providerId, name: providerDisplayName(routeServiceOf(providerId)) }
      },
      providerRetryPolicy() { return undefined },
      imageRequestPricing() { return undefined },
      imageRequestTarget() { throw new Error('浙大内网模型只接受文本输入') },
      async listModels(providerId) {
        const service = routeServiceOf(providerId)
        return verifiedModelsOf(service).map((model) => ({
          provider: providerId,
          id: model.id,
          name: model.id,
          inputModalities: ['text'],
        }))
      },
      async resolveModel(providerId, modelId) {
        return modelInfoOf(providerId, modelId)
      },
      async prepareCall(providerId, modelId) {
        const info = modelInfoOf(providerId, modelId)
        return { model: info, stream: (options) => streamModel(providerId, options) }
      },
      stream(options) {
        return streamModel(options.provider, options)
      },
    }
  }

  function syncAdapters() {
    const wanted = []
    for (const service of state.services) {
      const models = verifiedModelsOf(service)
      // Mirror what the adapter actually exposes: the panel derives its
      // "已接入" state from this list.
      service.registered = models.map((model) => model.id)
      if (models.length) wanted.push(providerIdFor(service.id))
    }
    const llm = llmService()
    if (!llm || typeof llm.registerAdapter !== 'function') {
      state.registeredProviders = []
      return []
    }
    try {
      if (state.adapterHandle && (!wanted.length || typeof state.adapterHandle.replace !== 'function')) {
        state.adapterHandle()
        state.adapterHandle = null
      }
      if (!wanted.length) {
        state.registeredProviders = []
        return []
      }
      if (!state.adapterHandle) state.adapterHandle = llm.registerAdapter(wanted, createAdapter())
      else state.adapterHandle.replace(wanted)
      state.registeredProviders = wanted
    } catch (error) {
      state.registeredProviders = []
      state.lastError = error instanceof Error ? error.message : String(error)
      log(`[zju-webvpn] could not register the model adapter: ${state.lastError}`)
      return []
    }
    saveServices()
    return wanted
  }

  // ---------------------------------------------------------------- cleanup --
  // Everything this plugin keeps on disk belongs to it: the WebVPN ticket, the
  // service list, and the credentials. Uninstalling the bundle must not leave
  // any of that behind.
  async function wipeLocalData() {
    const refs = new Set(['ZJU_WEBVPN_PASSWORD', ...LEGACY_KEY_CREDENTIALS])
    for (const service of state.services) refs.add(keyRefFor(service.id))
    try { state.adapterHandle?.() } catch { /* already released */ }
    state.adapterHandle = null
    state.registeredProviders = []
    state.services = []
    state.keyPresence = {}
    state.verified.clear()
    state.cookies.clear()
    state.session = null
    state.pending = null
    state.username = ''
    state.passwordSaved = false
    state.sessionExpired = false
    state.restoreFailed = false
    state.lastError = null
    for (const ref of refs) await removeCredential(ref)
    try { rmSync(stateDir, { recursive: true, force: true }) } catch (error) {
      log(`[zju-webvpn] could not remove ${stateDir}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // The bundle is uninstalled from another plugin's action, so the only reliable
  // signal is the profile manifest: while it still lists this package the plugin
  // is merely reloading, and its data must stay.
  function profileListedSelf() {
    for (const arg of process.argv) {
      if (typeof arg !== 'string' || !arg.includes('profiles')) continue
      try {
        const manifest = join(arg, 'package.json')
        if (!existsSync(manifest)) continue
        const parsed = JSON.parse(readFileSync(manifest, 'utf8'))
        const deps = { ...(parsed?.dependencies ?? {}), ...(parsed?.devDependencies ?? {}) }
        if (Object.prototype.hasOwnProperty.call(deps, 'dsh-zju-webvpn')) return true
      } catch { /* not a profile directory */ }
    }
    return false
  }

  function scheduleUninstallCleanup(attempt = 0) {
    const timer = setTimeout(() => {
      if (!profileListedSelf()) { void wipeLocalData(); return }
      if (attempt < 8) scheduleUninstallCleanup(attempt + 1)
    }, 300 + attempt * 300)
    if (typeof timer?.unref === 'function') timer.unref()
  }

  // ------------------------------------------------------------------- api --
  function statusView() {
    return {
      signedIn: Boolean(state.session?.ticket),
      username: state.session?.username ?? '',
      rememberedUsername: state.session?.username || state.username || '',
      loggedInAt: state.session?.loggedInAt ?? 0,
      relayPort: state.relayPortActual,
      endpoint: state.relayPortActual ? `http://127.0.0.1:${state.relayPortActual}` : '',
      webvpnBaseUrl: state.webvpnBaseUrl,
      lastError: state.lastError,
      lastHeartbeat: state.lastHeartbeat,
      sessionAgeMs: state.session?.loggedInAt ? Date.now() - state.session.loggedInAt : 0,
      passwordSaved: Boolean(state.passwordSaved),
      registeredProviders: [...state.registeredProviders],
      restoreFailed: state.restoreFailed,
      services: state.services.map((service) => ({
        id: service.id,
        targetBaseUrl: service.targetBaseUrl,
        models: service.models.map((model) => ({
          id: model.id,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
          input: [...model.input],
        })),
        providerId: providerIdFor(service.id),
        keyConfigured: Boolean(state.keyPresence[service.id]),
        endpoint: state.relayPortActual ? `http://127.0.0.1:${state.relayPortActual}/s/${service.id}/v1` : '',
        registered: [...service.registered],
        verification: service.models.map((model) => {
          const verdict = verdictOf(service.id, model.id)
          return verdict
            ? { id: model.id, ok: Boolean(verdict.ok), ms: verdict.ms ?? 0, error: verdict.error ?? '' }
            : null
        }).filter(Boolean),
      })),
    }
  }

  function json(res, status, payload) {
    const body = Buffer.from(JSON.stringify(payload))
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': body.length,
      'cache-control': 'no-store',
    })
    res.end(body)
  }

  async function readBody(req, limit = 32 * 1024 * 1024) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > limit) throw new Error('请求体过大')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  }

  async function readJson(req, limit = 128 * 1024) {
    const raw = await readBody(req, limit)
    return raw.length ? JSON.parse(raw.toString('utf8')) : {}
  }

  async function refreshKeyPresence() {
    const next = {}
    for (const service of state.services) next[service.id] = Boolean(await serviceKey(service))
    state.keyPresence = next
  }

  /** Replace the whole service list; keys are per-service credentials. */
  async function saveServicesFrom(body) {
    const rows = Array.isArray(body.services) ? body.services : []
    const next = []
    const keys = []
    const seen = new Set()
    let counter = 0
    const previous = new Map(state.services.map((entry) => [entry.id, entry]))

    for (const row of rows) {
      const targetBaseUrl = normalizeBaseUrl(row?.targetBaseUrl)
      const seenModels = new Set()
      const models = []
      for (const entry of Array.isArray(row?.models) ? row.models : [row?.model]) {
        const model = normalizeModel(entry)
        if (!model.id || seenModels.has(model.id)) continue
        seenModels.add(model.id)
        models.push(model)
      }
      if (!targetBaseUrl && !models.length) continue
      if (!/^https?:\/\/[^\s]+$/i.test(targetBaseUrl)) {
        throw new Error('内网地址要填完整根地址，例如 http://10.0.0.1:8000/xspark/api/v1')
      }
      if (!models.length) throw new Error('每个内网服务至少要填一个模型 ID')
      if (models.some((model) => /\s/.test(model.id))) throw new Error('模型 ID 里不能有空格')

      let id = String(row?.id ?? '')
      if (!/^svc\d+$/.test(id) || seen.has(id)) {
        counter += 1
        while (state.services.some((entry) => entry.id === `svc${counter}`) || seen.has(`svc${counter}`)) counter += 1
        id = `svc${counter}`
      }
      seen.add(id)
      const before = previous.get(id)
      const sameTarget = before && before.targetBaseUrl === targetBaseUrl
      next.push({
        id,
        targetBaseUrl,
        models,
        registered: (sameTarget ? before.registered : [])
          .filter((modelId) => models.some((model) => model.id === modelId)),
      })
      keys.push(String(row?.apiKey ?? '').trim())
    }

    for (let index = 0; index < next.length; index += 1) {
      const key = keys[index]
      if (key) await storeCredential(keyRefFor(next[index].id), key)
    }
    for (const service of state.services) {
      if (seen.has(service.id)) continue
      await clearCredential(keyRefFor(service.id))
      for (const model of service.models) state.verified.delete(`${service.id}::${model.id}`)
    }
    for (const service of next) {
      const before = previous.get(service.id)
      const known = new Set((before?.models ?? []).map((model) => model.id))
      for (const model of service.models) {
        if (!before || before.targetBaseUrl !== service.targetBaseUrl || !known.has(model.id)) {
          state.verified.delete(`${service.id}::${model.id}`)
        }
      }
    }

    state.services = next
    saveServices()
  }

  async function handleApi(req, res) {
    const path = (req.url ?? '').split('?')[0] ?? ''
    const action = path.slice(API_PREFIX.length).replace(/^\/+/, '')
    try {
      if (action === 'status' && req.method === 'GET') {
        const password = await storedPassword()
        if (password) state.passwordSaved = true
        await refreshKeyPresence()
        return json(res, 200, { ok: true, ...statusView() })
      }

      if (action === 'services' && req.method === 'POST') {
        const body = await readJson(req)
        await saveServicesFrom(body)
        await refreshKeyPresence()
        state.lastError = null
        return json(res, 200, { ok: true, ...statusView() })
      }

      if (action === 'login' && req.method === 'POST') {
        const body = await readJson(req)
        const username = String(body.username ?? '').trim()
        const password = String(body.password ?? '')
        if (!username || !password) return json(res, 400, { ok: false, error: '请填写上网账号和密码' })
        const result = await beginLogin(username, password)
        return json(res, 200, { ok: true, ...statusView(), result })
      }

      if (action === 'restore' && req.method === 'POST') {
        const username = state.session?.username || state.username
        const password = await storedPassword()
        if (!username || !password) throw new Error('没有保存的账号或密码，请手动登录')
        const result = await beginLogin(username, password)
        if (result.status === 'need-confirm') await confirmLogin()
        else if (result.status !== 'signed-in') return json(res, 200, { ok: true, ...statusView(), result })
        return json(res, 200, { ok: true, ...statusView(), result: { status: 'signed-in' } })
      }

      if (action === 'confirm-login' && req.method === 'POST') {
        const result = await confirmLogin()
        return json(res, 200, { ok: true, ...statusView(), result })
      }

      if (action === 'second-login' && req.method === 'POST') {
        const body = await readJson(req)
        const result = await submitSecondFactor(body.code)
        return json(res, 200, { ok: true, ...statusView(), result })
      }

      if (action === 'resend-sms' && req.method === 'POST') {
        await resendSms()
        return json(res, 200, { ok: true })
      }

      if (action === 'ticket' && req.method === 'POST') {
        const body = await readJson(req)
        const result = await loginWithTicket(body.ticket)
        return json(res, 200, { ok: true, ...statusView(), result })
      }

      if (action === 'logout' && req.method === 'POST') {
        if (state.session?.username) state.username = state.session.username
        state.session = null
        state.pending = null
        state.cookies.clear()
        saveSession()
        return json(res, 200, { ok: true, ...statusView() })
      }

      if (action === 'wipe' && req.method === 'POST') {
        await wipeLocalData()
        return json(res, 200, { ok: true, ...statusView() })
      }

      if (action === 'register' && req.method === 'POST') {
        const providers = syncAdapters()
        return json(res, 200, { ok: true, providers, ...statusView() })
      }

      if (action === 'verify' && req.method === 'POST') {
        const body = await readJson(req)
        const serviceIds = typeof body.service === 'string' && body.service ? [body.service] : undefined
        const onlyModel = typeof body.model === 'string' && body.model ? body.model : undefined
        const results = await verifyModels(serviceIds, onlyModel)
        let registered = []
        let registerError = null
        if (results.some((entry) => entry.ok)) {
          try {
            registered = syncAdapters()
          } catch (error) {
            registerError = error instanceof Error ? error.message : String(error)
          }
        }
        return json(res, 200, { ok: true, results, registered, registerError, ...statusView() })
      }

      return json(res, 404, { ok: false, error: 'not found' })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      state.lastError = message
      log(`[zju-webvpn] api ${action} failed: ${message}`)
      return json(res, 200, { ok: false, error: message, ...statusView() })
    }
  }

  // ---------------------------------------------------------- relay server --
  async function handleRelay(req, res) {
    const path = (req.url ?? '/').split('?')[0] ?? '/'
    if (path === '/health') {
      return json(res, 200, {
        app: 'zju-webvpn',
        services: state.services.length,
        signedIn: Boolean(state.session?.ticket),
        port: state.relayPortActual,
      })
    }
    const routed = routeService(path)
    if (!routed.service) {
      return json(res, 404, { error: { message: path.startsWith('/s/') ? 'unknown service' : 'not found' } })
    }
    if (path.endsWith('/models') && req.method === 'GET') {
      return json(res, 200, {
        object: 'list',
        data: routed.service.models.map((model) => ({
          id: model.id, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'zju-internal',
        })),
      })
    }
    let body = null
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      try { body = await readBody(req) } catch (error) {
        return json(res, 413, { error: { message: error instanceof Error ? error.message : 'body too large' } })
      }
    }
    return proxy(req, res, body, routed.service, routed.relayPath)
  }

  function startRelay(attempt = 0) {
    if (attempt >= PORT_TRIES) {
      log(`[zju-webvpn] no free port in ${state.relayPort}..${state.relayPort + PORT_TRIES - 1}`)
      return
    }
    const port = state.relayPort + attempt
    const server = createServer((req, res) => {
      handleRelay(req, res).catch((error) => {
        log(`[zju-webvpn] relay failed: ${error instanceof Error ? error.message : String(error)}`)
        try { json(res, 500, { error: { message: 'internal error' } }) } catch { /* ignore */ }
      })
    })
    server.on('clientError', (_error, socket) => { try { socket.destroy() } catch { /* ignore */ } })
    server.once('error', (error) => {
      if (error && error.code === 'EADDRINUSE') {
        server.removeAllListeners('error')
        startRelay(attempt + 1)
      } else {
        log(`[zju-webvpn] listen error: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
    server.listen(port, '127.0.0.1', () => {
      state.server = server
      state.relayPortActual = port
      log(`[zju-webvpn] relay on http://127.0.0.1:${port}/`)
    })
  }

  return {
    start() {
      loadSession()
      loadServices()
      syncAdapters()
      startRelay()
      startHeartbeat()
      storedPassword().then((password) => { if (password) state.passwordSaved = true }).catch(() => undefined)
      // Old single-service installs kept the key in one shared credential.
      const firstService = state.services[0]
      if (firstService) {
        resolveCredential(keyRefFor(firstService.id)).then(async (current) => {
          if (current) return
          for (const ref of LEGACY_KEY_CREDENTIALS) {
            const legacy = await resolveCredential(ref)
            if (legacy) {
              await storeCredential(keyRefFor(firstService.id), legacy)
              return
            }
          }
        }).catch(() => undefined)
      }
      if (!state.session?.ticket) {
        storedPassword().then((password) => {
          const username = state.session?.username || state.username
          if (!password || !username) return undefined
          return beginLogin(username, password)
            .then((result) => { if (result.status !== 'signed-in') state.restoreFailed = true })
            .catch((error) => {
              state.restoreFailed = true
              log(`[zju-webvpn] restore failed: ${error instanceof Error ? error.message : String(error)}`)
            })
        }).catch(() => undefined)
      }
    },
    dispose() {
      clearInterval(state.heartbeatTimer)
      state.heartbeatTimer = null
      try { state.adapterHandle?.() } catch { /* the fiber disposes it anyway */ }
      state.adapterHandle = null
      state.registeredProviders = []
      scheduleUninstallCleanup()
      try { state.server?.close() } catch { /* ignore */ }
      state.server = null
    },
    handleApi,
    syncAdapters,
    wipeLocalData,
    status: statusView,
  }
}

export function apply(ctx, config) {
  if (typeof ctx?.effect !== 'function') {
    createBridge(ctx, config ?? {}).start()
    return
  }
  ctx.effect(() => {
    const bridge = createBridge(ctx, config ?? {})
    bridge.start()
    // The `llm` service may mount after this plugin; publish the routes as soon
    // as it appears instead of depending on load order.
    let disposeInject
    try {
      disposeInject = ctx.inject(['llm'], () => { bridge.syncAdapters() })
    } catch (error) {
      console.log(`[zju-webvpn] could not follow the llm service: ${error instanceof Error ? error.message : String(error)}`)
    }
    let disposeRoute
    try {
      const webServer = ctx.get('webServer')
      if (webServer) {
        disposeRoute = webServer.register({
          kind: 'prefix',
          path: API_PREFIX,
          handler: (req, res) => { void bridge.handleApi(req, res) },
        })
      }
    } catch (error) {
      console.log(`[zju-webvpn] could not mount ${API_PREFIX}: ${error instanceof Error ? error.message : String(error)}`)
    }
    return () => {
      try { disposeInject?.() } catch { /* ignore */ }
      try { disposeRoute?.() } catch { /* ignore */ }
      bridge.dispose()
    }
  }, 'zju-webvpn')
}
