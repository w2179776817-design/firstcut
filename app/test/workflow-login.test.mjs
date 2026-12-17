import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Fastify from 'fastify'
import staticFiles from '@fastify/static'
import bundledFfmpeg from 'ffmpeg-static'
import { createLoginLimiter, registerStudioAuth, studioAccessPolicy } from '../server/src/studioAuth.ts'

const password = 'fake-test-credential-1'

function fixture(t, env, options, logger = false) {
  const policy = studioAccessPolicy('127.0.0.1', env)
  const app = Fastify({ trustProxy: policy.trustProxy, logger })
  t.after(() => app.close())
  registerStudioAuth(app, password, policy, options)
  app.get('/api/private', async () => ({ ok: true }))
  return app
}

const login = (app, headers, supplied = password, remoteAddress = '127.0.0.1') =>
  app.inject({ method: 'POST', url: '/api/login', remoteAddress, headers, payload: { password: supplied } })

const proxyHeaders = (client = '192.0.2.10') => ({
  host: 'studio.example.test', 'x-forwarded-for': client, 'x-forwarded-proto': 'https',
})

test('production issues Secure cookies only over the configured HTTPS proxy and retires old sessions', async t => {
  assert.throws(() => registerStudioAuth(Fastify(), '', studioAccessPolicy('127.0.0.1', {NODE_ENV:'production'})), /STUDIO_PASSWORD/)
  const app = fixture(t, { NODE_ENV:'production', STUDIO_TRUST_LOOPBACK_PROXY:'1' })
  const headers = proxyHeaders()
  for (const response of [
    await login(app, { host: headers.host }),
    await login(app, headers, password, '192.0.2.11'),
  ]) {
    assert.equal(response.statusCode, 403)
    assert.equal(response.headers['set-cookie'], undefined)
  }
  const unconfigured = fixture(t, { NODE_ENV:'production' })
  assert.equal((await login(unconfigured, headers)).statusCode, 403)

  const oldToken = createHash('sha256').update('studio:' + password).digest('hex')
  const oldSession = await app.inject({ url:'/api/private', remoteAddress:'127.0.0.1',
    headers:{...headers,cookie:'studio=' + oldToken} })
  assert.equal(oldSession.statusCode, 401)

  const accepted = await login(app, headers)
  assert.equal(accepted.statusCode, 200)
  assert.equal(accepted.headers['cache-control'], 'no-store')
  const cookie = accepted.headers['set-cookie']
  assert.match(cookie, /;\s*Secure(?:;|$)/)
  assert.match(cookie, /;\s*HttpOnly(?:;|$)/)
  assert.match(cookie, /;\s*SameSite=Lax(?:;|$)/)
  const authenticated = await app.inject({ url:'/api/private', remoteAddress:'127.0.0.1',
    headers:{...headers,cookie:cookie.split(';')[0]} })
  assert.equal(authenticated.statusCode, 200)
})

test('independent sessions survive restart, logout revokes only the current session and expiry is enforced by the server', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-login-sessions-'))
  t.after(() => rm(dir, {recursive:true, force:true}))
  const sessionFile = join(dir, 'sessions.json')
  const env = {NODE_ENV:'production', STUDIO_TRUST_LOOPBACK_PROXY:'1'}
  let time = 1_700_000_000_000
  const options = {sessionFile, now:() => time}
  const headers = proxyHeaders()
  let app = fixture(t, env, options)
  async function openSession() {
    const result = await login(app, headers)
    assert.equal(result.statusCode, 200)
    assert.match(result.headers['set-cookie'], /Max-Age=7776000(?:;|$)/)
    return result.headers['set-cookie'].split(';')[0]
  }
  const read = async cookie => (await app.inject({url:'/api/private', headers:{...headers, cookie}})).statusCode
  const a = await openSession()
  const b = await openSession()
  assert.notEqual(a, b)
  const stored = await readFile(sessionFile, 'utf8')
  assert.equal((await stat(sessionFile)).mode & 0o777, 0o600)
  for (const cookie of [a,b]) assert.equal(stored.includes(cookie.slice('studio='.length)), false)

  await app.close()
  app = fixture(t, env, options)
  assert.equal(await read(a), 200)
  assert.equal(await read(b), 200)
  const logout = await app.inject({method:'POST', url:'/api/logout', headers:{...headers, cookie:a}})
  assert.equal(logout.statusCode, 200)
  assert.match(logout.headers['set-cookie'], /Max-Age=0(?:;|$)/)
  assert.match(logout.headers['set-cookie'], /; Secure(?:;|$)/)
  assert.equal(await read(a), 401)
  assert.equal(await read(b), 200)
  await app.close()
  app = fixture(t, env, options)
  time += 7_776_000_000 - 1
  assert.equal(await read(a), 401)
  assert.equal(await read(b), 200)
  time++
  assert.equal(await read(b), 401)
})

test('a corrupt session table discards every old session and a new login repairs it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-damaged-sessions-'))
  t.after(() => rm(dir, {recursive:true, force:true}))
  const options = {sessionFile:join(dir, 'sessions.json')}
  let app = fixture(t, {}, options)
  for (const damage of [
    () => '{private-marker',
    () => '{}',
    rows => JSON.stringify([...rows, ['private-marker', Date.now()]]),
    rows => JSON.stringify([...rows, ['a'.repeat(64), 'private-marker']]),
    rows => JSON.stringify([...rows, ['a'.repeat(64), -1]]),
    rows => JSON.stringify([...rows, ...rows]),
  ]) {
    const issued = await login(app, {})
    assert.equal(issued.statusCode, 200)
    const cookie = issued.headers['set-cookie'].split(';')[0]
    const rows = JSON.parse(await readFile(options.sessionFile, 'utf8'))
    await app.close()
    await writeFile(options.sessionFile, damage(rows))
    const messages = []
    app = fixture(t, {}, options, {level:'warn', stream:{write(line) { messages.push(JSON.parse(line).msg) }}})
    assert.deepEqual(messages, ['会话记录损坏，已有会话已失效，请重新登录。'])
    assert.equal((await app.inject({url:'/api/private', headers:{cookie}})).statusCode, 401)
    const fresh = await login(app, {})
    assert.equal(fresh.statusCode, 200)
    assert.equal(JSON.parse(await readFile(options.sessionFile, 'utf8')).length, 1)
    assert.equal((await app.inject({url:'/api/private', headers:{cookie:fresh.headers['set-cookie'].split(';')[0]}})).statusCode, 200)
  }
})

test('session I/O failures remain visible and a failed write never acknowledges login or logout', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'studio-session-io-'))
  t.after(() => rm(dir, {recursive:true, force:true}))
  const options = {sessionFile:join(dir, 'sessions.json')}
  const app = fixture(t, {}, options)
  const issued = await login(app, {})
  const cookie = issued.headers['set-cookie'].split(';')[0]
  const saved = await readFile(options.sessionFile, 'utf8')
  assert.throws(() => fixture(t, {}, {sessionFile:join(options.sessionFile, 'inaccessible')}), /无法读取会话记录.*ENOTDIR/)
  const { chmod } = await import('node:fs/promises')
  await chmod(dir, 0o500)
  try {
    const failedLogin = await login(app, {})
    const failedLogout = await app.inject({method:'POST', url:'/api/logout', headers:{cookie}})
    for (const response of [failedLogin, failedLogout]) {
      assert.equal(response.statusCode, 503)
      assert.match(response.json().message, /会话暂时无法保存/)
      assert.equal(response.headers['set-cookie'], undefined)
    }
  } finally {
    await chmod(dir, 0o700)
  }
  assert.equal(await readFile(options.sessionFile, 'utf8'), saved)
  assert.equal((await app.inject({url:'/api/private', headers:{cookie}})).statusCode, 200)
})

test('password-free startup is limited to local development and explicit local preview', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-local-session-'))
  t.after(() => rm(root, {recursive:true, force:true}))
  const sessionFile = join(root, 'sessions.json')
  for (const env of [{}, {NODE_ENV:'production'}, {STUDIO_LOCAL_HTTP_PREVIEW:'1'},
    {NODE_ENV:'production', STUDIO_LOCAL_HTTP_PREVIEW:'1'}]) {
    for (const host of ['0.0.0.0', '::', '192.0.2.1']) {
      const create = () => registerStudioAuth(Fastify(), '', studioAccessPolicy(host, env), {sessionFile})
      assert.throws(create, /STUDIO_PASSWORD|回环地址/)
    }
  }
  const app = Fastify()
  t.after(() => app.close())
  registerStudioAuth(app, '', studioAccessPolicy('127.0.0.1', {}), {sessionFile})
  app.get('/api/private', async () => ({ok:true}))
  assert.equal((await app.inject('/api/private')).statusCode, 200)
  assert.equal((await login(app, {})).headers['set-cookie'], undefined)
  assert.equal((await app.inject({method:'POST', url:'/api/logout'})).statusCode, 200)
  await assert.rejects(stat(sessionFile), {code:'ENOENT'})
})

test('local binds and HTTP preview recognize numeric loopback without extending proxy trust', async t => {
  const preview = {NODE_ENV:'production', STUDIO_LOCAL_HTTP_PREVIEW:'1'}
  for (const host of ['localhost', '127.0.0.2', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.2']) {
    assert.equal(studioAccessPolicy(host, {}).passwordRequired, false, host)
    const policy = studioAccessPolicy(host, preview)
    assert.equal(policy.bindHost, host === 'localhost' ? '127.0.0.1' : host)
    const app = Fastify()
    t.after(() => app.close())
    registerStudioAuth(app, '', policy)
    const authority = host.includes(':') ? '[' + host + ']' : host
    assert.equal((await login(app, {host:authority}, '', policy.bindHost)).statusCode, 200)
    assert.equal((await login(app, {host:'example.test'}, '', policy.bindHost)).statusCode, 403)
  }
  const proxy = studioAccessPolicy('127.0.0.1', {NODE_ENV:'production', STUDIO_TRUST_LOOPBACK_PROXY:'1'})
  assert.equal(proxy.trustProxy('127.0.0.2', 0), false)
  assert.equal(proxy.trustProxy('127.0.0.1', 0), true)
})

test('five failed logins limit just that client and existing sessions stay usable', async t => {
  const app = fixture(t, { NODE_ENV:'production', STUDIO_TRUST_LOOPBACK_PROXY:'1' })
  const headers = proxyHeaders()
  const accepted = await login(app, headers)
  const cookie = accepted.headers['set-cookie'].split(';')[0]
  for (let attempt = 0; attempt < 5; attempt++) {
    const failure = await login(app, headers, 'incorrect')
    assert.equal(failure.statusCode, 401)
    assert.equal(failure.headers['set-cookie'], undefined)
  }
  const limited = await login(app, headers)
  assert.equal(limited.statusCode, 429)
  assert.equal(limited.headers['cache-control'], 'no-store')
  assert.equal(limited.headers['set-cookie'], undefined)
  assert.ok(Number(limited.headers['retry-after']) > 0 && Number(limited.headers['retry-after']) <= 900)
  assert.equal((await login(app, proxyHeaders('192.0.2.11'))).statusCode, 200)
  assert.equal((await app.inject({ url:'/api/private', remoteAddress:'127.0.0.1',
    headers:{...headers,cookie} })).statusCode, 200)
})

test('login window expires, clears on success and bounds the number of clients', () => {
  let time = 0
  const attempt = createLoginLimiter({ maxFailures:2, windowMs:2000, maxClients:1, now:()=>time })
  assert.equal(attempt('a', () => false).status, 'incorrect')
  assert.equal(attempt('b', () => assert.fail('client slot capacity exceeded')).status, 'limited')
  assert.equal(attempt('a', () => true).status, 'accepted')
  assert.equal(attempt('b', () => false).status, 'incorrect')
  assert.equal(attempt('b', () => false).status, 'incorrect')
  time = 1001
  assert.deepEqual(attempt('b', () => assert.fail('password checked while limited')), { status:'limited', retryAfter:1 })
  time = 2000
  assert.equal(attempt('b', () => true).status, 'accepted')
})

test('explicit local HTTP preview keeps a working loopback login', async t => {
  const env = { NODE_ENV:'production', STUDIO_LOCAL_HTTP_PREVIEW:'1' }
  assert.throws(() => studioAccessPolicy('0.0.0.0', env), /回环地址/)
  const app = fixture(t, env)
  const local = await login(app, { host:'127.0.0.1:8799' })
  assert.equal(local.statusCode, 200)
  assert.doesNotMatch(local.headers['set-cookie'], /;\s*Secure(?:;|$)/)
  assert.equal((await login(app, proxyHeaders())).statusCode, 403)
})

test('the new HTTPS session authorizes media range requests and the full video download', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-login-media-'))
  const savedDataDir = process.env.STUDIO_DATA_DIR
  process.env.STUDIO_DATA_DIR = root
  t.after(async () => {
    if (savedDataDir === undefined) delete process.env.STUDIO_DATA_DIR
    else process.env.STUDIO_DATA_DIR = savedDataDir
    await rm(root, {recursive:true,force:true})
  })
  const { DATA_DIR, dirs } = await import('../server/src/config.ts')
  const { registerFileRoutes } = await import('../server/src/scopedFiles.ts')
  const id = 'local-video'
  const folder = join(dirs.assets, id)
  const path = join(folder, 'clip.mp4')
  const relative = 'assets/' + id + '/clip.mp4'
  await mkdir(folder)
  execFileSync(process.env.FFMPEG_PATH || bundledFfmpeg, ['-hide_banner','-loglevel','error','-f','lavfi',
    '-i','color=c=blue:s=64x64:r=24','-t','0.25','-c:v','libx264','-pix_fmt','yuv420p',path], { timeout:8000 })
  const bytes = await readFile(path)
  await writeFile(join(folder, 'asset.json'), JSON.stringify({id,kind:'video',file:relative,originalName:'clip.mp4'}))
  const app = fixture(t, { NODE_ENV:'production', STUDIO_TRUST_LOOPBACK_PROXY:'1' })
  await app.register(staticFiles, { root: DATA_DIR, serve: false })
  registerFileRoutes(app)

  const headers = proxyHeaders()
  const media = '/files/' + relative
  const get = (extra = {}) => app.inject({ url:media, remoteAddress:'127.0.0.1', headers:{...headers,...extra} })
  assert.equal((await get({range:'bytes=0-127'})).statusCode, 401)
  const signedIn = await login(app, headers)
  assert.equal(signedIn.statusCode, 200)
  const cookie = signedIn.headers['set-cookie'].split(';')[0]
  const range = await get({cookie,range:'bytes=0-127'})
  assert.equal(range.statusCode, 206)
  assert.equal(range.headers['content-range'], 'bytes 0-127/' + bytes.length)
  assert.deepEqual(range.rawPayload, bytes.subarray(0,128))
  const full = await get({cookie})
  assert.equal(full.statusCode, 200)
  assert.match(full.headers['content-type'], /^video\/mp4\b/)
  assert.deepEqual(full.rawPayload, bytes)
})
