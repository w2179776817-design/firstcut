import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

const app = fileURLToPath(new URL('..', import.meta.url))
const official = 'https://api.openai.com/v1'
const custom = 'https://synthetic-images.invalid/v1'
const terra = 'gpt-6.2-sol'
const legacyKey = 'synthetic-old-key'
const envKey = 'synthetic-environment-key'
const operatorKey = 'synthetic-operator-key'
const imageKey = 'synthetic-image-key'

// Each process imports config exactly once with only its own synthetic environment.
const probe = `
  import net from 'node:net'
  import tls from 'node:tls'
  import dgram from 'node:dgram'
  import { syncBuiltinESMExports } from 'node:module'
  const deny = () => { throw new Error('unexpected network call in config fixture') }
  globalThis.fetch = net.Socket.prototype.connect = tls.connect = dgram.createSocket = deny
  syncBuiltinESMExports()
  const { operatorLanguageModel, operatorImageModel, loadSettings } = await import('./server/src/config.ts')
  console.log(JSON.stringify({ language: operatorLanguageModel(), image: operatorImageModel(), video: loadSettings().xyq }))
`

function old(baseUrl) {
  return { llm: { provider: 'openai_compatible', baseUrl, apiKey: legacyKey }, image: { model: 'gpt-image-2' } }
}

async function readConfig(t, { legacy, operator, env = {}, useLegacy = false, raw } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'video-operator-config-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const data = join(root, 'data')
  await mkdir(data)
  const settings = join(data, 'settings.json')
  const dedicated = join(root, 'operator.json')
  if (legacy !== undefined) await writeFile(settings, JSON.stringify(legacy), { mode: 0o600 })
  if (operator !== undefined || raw !== undefined) await writeFile(dedicated, raw ?? JSON.stringify(operator), { mode: 0o600 })
  const configPath = useLegacy ? settings : (operator !== undefined || raw !== undefined ? dedicated : undefined)
  const proc = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', probe], {
    cwd: app, timeout: 10000, encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin', HOME: root, TMPDIR: root, STUDIO_DATA_DIR: data, TSX_DISABLE_CACHE: '1',
      ...(configPath ? { STUDIO_OPERATOR_CONFIG: configPath } : {}), ...env,
    },
  })
  if (proc.error) throw proc.error
  if (raw !== undefined) return proc
  assert.equal(proc.status, 0, proc.stderr)
  return JSON.parse(proc.stdout)
}

test('defaults ignore the legacy data file until an operator explicitly selects it', async t => {
  const legacy = old(official + '/')
  legacy.xyq = { videoModel: 'old-test-model' }
  const defaults = await readConfig(t, { legacy })
  assert.deepEqual(defaults.language, { model: terra, baseUrl: official, apiKey: '' })
  assert.deepEqual(defaults.image, { model: 'gpt-image-2', baseUrl: official, apiKey: '' })
  assert.equal(defaults.video.videoModel, 'seedance2.0_fast_vision')
  const migrated = await readConfig(t, { legacy, useLegacy: true })
  assert.deepEqual(migrated.language, { model: terra, baseUrl: official, apiKey: legacyKey })
  assert.equal(migrated.image.baseUrl, official)
  assert.equal(migrated.image.apiKey, legacyKey)
})

test('legacy credentials stay at their explicit matching destination', async t => {
  const migrated = await readConfig(t, { legacy: old(custom), useLegacy: true })
  assert.equal(migrated.language.apiKey, '')
  assert.deepEqual(migrated.image, { model: 'gpt-image-2', baseUrl: custom, apiKey: legacyKey })
  for (const value of [undefined, '', '  ']) {
    const unbound = await readConfig(t, { legacy: old(value), useLegacy: true })
    assert.equal(unbound.language.apiKey, '')
    assert.equal(unbound.image.baseUrl, official)
    assert.equal(unbound.image.apiKey, '')
  }
  const reassigned = await readConfig(t, { operator: { ...old(custom), image: { baseUrl: official } } })
  assert.equal(reassigned.image.apiKey, '')
})

test('a dedicated image service uses only its own key when its origin is custom', async t => {
  const env = { OPENAI_API_KEY: envKey }
  const operator = { ...old(official), image: { baseUrl: custom } }
  const noImageKey = await readConfig(t, { operator, env })
  assert.equal(noImageKey.language.apiKey, envKey)
  assert.equal(noImageKey.image.baseUrl, custom)
  assert.equal(noImageKey.image.apiKey, '')
  const configured = await readConfig(t, { operator: { ...operator, image: { baseUrl: custom, apiKey: imageKey } }, env })
  assert.equal(configured.language.apiKey, envKey)
  assert.equal(configured.image.apiKey, imageKey)
})

test('migrating an official language key requires a matching final language endpoint', async t => {
  const relay = 'https://relay.invalid/v1'
  const legacy = old('https://api.openai.com/')
  const envOverride = await readConfig(t, { legacy, useLegacy: true, env: { OPENAI_BASE_URL: relay } })
  const fileOverride = await readConfig(t, { operator: { ...legacy, language: { baseUrl: relay } } })
  for (const config of [envOverride, fileOverride]) {
    assert.deepEqual(config.language, { model: terra, baseUrl: relay, apiKey: '' })
    assert.deepEqual(config.image, { model: 'gpt-image-2', baseUrl: official, apiKey: legacyKey })
  }
  const explicit = await readConfig(t, { legacy, useLegacy: true, env: { OPENAI_BASE_URL: relay, OPENAI_API_KEY: envKey } })
  assert.deepEqual(explicit.language, { model: terra, baseUrl: relay, apiKey: envKey })
  const matching = await readConfig(t, { legacy, useLegacy: true, env: { OPENAI_BASE_URL: official + '/' } })
  assert.deepEqual(matching.language, { model: terra, baseUrl: official, apiKey: legacyKey })
})

test('language environment takes precedence and a model ID cannot serve as a credential', async t => {
  const operator = { language: { apiKey: operatorKey } }
  const fromFile = await readConfig(t, { operator })
  assert.deepEqual(fromFile.language, { model: terra, baseUrl: official, apiKey: operatorKey })
  const fromEnv = await readConfig(t, { operator, env: { OPENAI_API_KEY: '  ' + envKey + '  ' } })
  assert.deepEqual(fromEnv.language, { model: terra, baseUrl: official, apiKey: envKey })
  const nameOnly = await readConfig(t, { operator: { language: { apiKey: terra } } })
  assert.deepEqual(nameOnly.language, { model: terra, baseUrl: official, apiKey: '' })
  const nameInEnv = await readConfig(t, { env: { OPENAI_API_KEY: terra } })
  assert.deepEqual(nameInEnv.language, { model: terra, baseUrl: official, apiKey: '' })
})

test('language supports explicit third-party HTTPS relay baseUrl via operator file or environment', async t => {
  const relay = 'https://relay.invalid/v1'
  const fromFile = await readConfig(t, { operator: { language: { baseUrl: relay + '/', apiKey: operatorKey } } })
  assert.deepEqual(fromFile.language, { model: terra, baseUrl: relay, apiKey: operatorKey })
  assert.deepEqual(fromFile.image, { model: 'gpt-image-2', baseUrl: official, apiKey: '' })
  const fromEnv = await readConfig(t, { env: { OPENAI_BASE_URL: relay + '/', OPENAI_API_KEY: envKey } })
  assert.deepEqual(fromEnv.language, { model: terra, baseUrl: relay, apiKey: envKey })
  const sharedImage = await readConfig(t, { operator: { language: { baseUrl: relay, apiKey: operatorKey }, image: { baseUrl: relay } } })
  assert.deepEqual(sharedImage.image, { model: 'gpt-image-2', baseUrl: relay, apiKey: operatorKey })
})

test('invalid operator JSON reports an actionable error without echoing file contents', async t => {
  const marker = 'PRIVATE-SYNTHETIC-INVALID-JSON'
  const proc = await readConfig(t, { raw: '{"language":{"apiKey":' + marker + '}}' })
  assert.notEqual(proc.status, 0)
  assert.match(proc.stderr, /工作室运营配置无法载入/)
  assert.ok(!(proc.stdout + proc.stderr).includes(marker))
})
