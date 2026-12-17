import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { BlockList, isIP } from 'node:net'
import type { FastifyInstance, FastifyRequest, onRequestAsyncHookHandler } from 'fastify'
import { readJson, writeJson } from './store.js'

const loopbackAddresses = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const isLoopback = (address?: string) => address !== undefined && loopbackAddresses.has(address)
const loopbackNetworks = new BlockList()
loopbackNetworks.addSubnet('127.0.0.0', 8, 'ipv4')
loopbackNetworks.addAddress('::1', 'ipv6')

function localAddress(address = '') {
  const family = isIP(address)
  return family !== 0 && loopbackNetworks.check(address, family === 6 ? 'ipv6' : 'ipv4')
}

export function studioAccessPolicy(host: string, env: NodeJS.ProcessEnv = process.env) {
  const bindHost = host.toLowerCase() === 'localhost' ? '127.0.0.1' : host
  const localHttpPreview = env.STUDIO_LOCAL_HTTP_PREVIEW === '1'
  if (localHttpPreview && !localAddress(bindHost)) throw new Error('本地 HTTP 预览必须监听回环地址。')
  const secureProduction = env.NODE_ENV === 'production' && !localHttpPreview
  const trustProxy = secureProduction && env.STUDIO_TRUST_LOOPBACK_PROXY === '1'
    ? (address: string, hop: number) => hop === 0 && isLoopback(address)
    : false
  return { bindHost, localHttpPreview, secureProduction, trustProxy, passwordRequired: secureProduction || !localAddress(bindHost) }
}

type LoginResult = { status: 'accepted' | 'incorrect' } | { status: 'limited'; retryAfter: number }
type AttemptWindow = { failures: number; expiresAt: number }

export function createLoginLimiter({
  maxFailures = 5, windowMs = 15 * 60_000, maxClients = 4096, now = () => performance.now(),
} = {}) {
  const clients = new Map<string, AttemptWindow>()
  let nextCleanup = 0
  return (address: string, passwordMatches: () => boolean): LoginResult => {
    const time = now()
    if (time >= nextCleanup) {
      for (const [client, window] of clients) {
        if (window.expiresAt <= time) clients.delete(client)
      }
      nextCleanup = time + Math.min(windowMs, 60_000)
    }
    const previous = clients.get(address)
    const active = previous && previous.expiresAt > time ? previous : undefined
    if (previous && !active) clients.delete(address)
    if (active && active.failures >= maxFailures) {
      return { status: 'limited', retryAfter: Math.max(1, Math.ceil((active.expiresAt - time) / 1000)) }
    }
    if (!active && clients.size >= maxClients) {
      return { status: 'limited', retryAfter: Math.max(1, Math.ceil((nextCleanup - time) / 1000)) }
    }
    if (passwordMatches()) {
      clients.delete(address)
      return { status: 'accepted' }
    }
    clients.set(address, { failures: (active?.failures ?? 0) + 1, expiresAt: active?.expiresAt ?? time + windowMs })
    return { status: 'incorrect' }
  }
}

function loginAddress(req: FastifyRequest) {
  const address = isIP(req.ip) ? req.ip : req.raw.socket.remoteAddress ?? 'unknown'
  return address.replace(/^::ffff:(?=\d+\.)/i, '')
}

function allowedTransport(req: FastifyRequest, policy: ReturnType<typeof studioAccessPolicy>) {
  if (policy.localHttpPreview) {
    return localAddress(req.raw.socket.remoteAddress) &&
      (req.hostname.toLowerCase() === 'localhost' || localAddress(req.hostname.replace(/^\[|\]$/g, ''))) &&
      !Object.keys(req.headers).some(name => name === 'forwarded' || name.startsWith('x-forwarded-'))
  }
  return !policy.secureProduction || req.protocol === 'https'
}

const sessionSeconds = 90 * 24 * 60 * 60

function loadSessions(file: string, log: FastifyInstance['log']) {
  let rows: unknown
  try { rows = readJson<unknown>(file) }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return new Map<string, number>()
    if (!(error instanceof SyntaxError)) throw new Error(`无法读取会话记录（${code ?? 'I/O'}），请检查业务目录及权限。`)
  }
  const validEntry = (row: unknown): row is [string, number] =>
    Array.isArray(row) && row.length === 2 && typeof row[0] === 'string' && /^[a-f0-9]{64}$/.test(row[0]) &&
    Number.isSafeInteger(row[1]) && row[1] > 0 && row[1] <= 8.64e15
  if (Array.isArray(rows) && rows.every(validEntry)) {
    const sessions = new Map<string, number>(rows)
    if (sessions.size === rows.length) return sessions
  }
  log.warn('会话记录损坏，已有会话已失效，请重新登录。')
  return new Map<string, number>()
}

export function registerStudioAuth(app: FastifyInstance, password: string, policy: ReturnType<typeof studioAccessPolicy>,
  { sessionFile, now = Date.now }: { sessionFile?: string; now?: () => number } = {}) {
  if (policy.passwordRequired && !password.trim()) throw new Error('生产服务或非回环监听须配置 STUDIO_PASSWORD。')
  const digest = (value: string) => createHash('sha256').update('studio:' + value).digest()
  const expected = password ? digest(password) : undefined
  // Bind stored identifiers to the password and transport policy. The disk record alone cannot be used as a cookie.
  const identifier = (token: string) => createHmac('sha256', password)
    .update(policy.secureProduction ? 'https:' : 'local:').update(token).digest('hex')
  const currentId = (cookie?: string) => {
    const match = /(?:^|;\s*)studio=([A-Za-z0-9_-]{43})(?=;|$)/.exec(cookie ?? '')
    return match ? identifier(match[1]) : ''
  }
  let sessions = expected && sessionFile ? loadSessions(sessionFile, app.log) : new Map<string, number>()
  function sessionActive(cookie?: string) {
    const id = currentId(cookie)
    if (!id) return false
    const expiresAt = sessions.get(id)
    return typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > now()
  }
  function updateSessions(id: string, expiresAt?: number) {
    const time = now()
    const next = new Map([...sessions].filter(([, expiry]) => expiry > time))
    if (expiresAt === undefined) next.delete(id)
    else next.set(id, expiresAt)
    if (sessionFile) {
      try { writeJson(sessionFile, [...next], 0o600, true) }
      catch { throw Object.assign(new Error('会话暂时无法保存，请稍后重试。'), {statusCode:503}) }
    }
    sessions = next
  }
  const cookie = (token: string, age: number) =>
    'studio=' + token + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + age + (policy.secureProduction ? '; Secure' : '')
  const checkLogin = createLoginLimiter()
  const loginPath = '/api/login'

  const requireTransport: onRequestAsyncHookHandler = async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    if (!allowedTransport(req, policy)) return reply.code(403).send({ error: '请通过工作室的 HTTPS 地址访问。' })
  }
  const requireSession: onRequestAsyncHookHandler = async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store')
    if (!allowedTransport(req, policy)) return reply.code(403).send({ error: '请通过工作室的 HTTPS 地址访问。' })
    if (expected && !sessionActive(req.headers.cookie))
      return reply.code(401).send({ error: '请先输入密码' })
  }

  app.addHook('onRoute', route => {
    if (!/^\/(?:api|files)(?:\/|$)/.test(route.url)) return
    if (route.url === loginPath && route.method === 'POST') return
    const hooks = route.onRequest
    route.onRequest = [requireSession, ...(!hooks ? [] : Array.isArray(hooks) ? hooks : [hooks])]
  })

  app.post<{ Body: { password?: unknown } }>(loginPath, { bodyLimit: 16 * 1024, onRequest: requireTransport }, async (req, reply) => {
    const supplied = req.body?.password
    if (expected) {
      const attempt = checkLogin(loginAddress(req), () => typeof supplied === 'string' && timingSafeEqual(digest(supplied), expected))
      if (attempt.status === 'limited')
        return reply.header('Retry-After', attempt.retryAfter).code(429).send({ error: '登录尝试过多，请稍后再试。' })
      if (attempt.status === 'incorrect') return reply.code(401).send({ error: '密码不对' })
      const token = randomBytes(32).toString('base64url')
      updateSessions(identifier(token), now() + sessionSeconds * 1000)
      reply.header('Set-Cookie', cookie(token, sessionSeconds))
    }
    return { ok: true }
  })

  app.post('/api/logout', async (req, reply) => {
    if (expected) updateSessions(currentId(req.headers.cookie))
    reply.header('Set-Cookie', cookie('', 0))
    return { ok: true }
  })
}
