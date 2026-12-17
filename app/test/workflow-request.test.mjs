import assert from 'node:assert/strict'
import { afterEach, beforeEach, test } from 'node:test'
import { api, AuthError, connectionLost, NetworkError, req } from '../web/src/api.ts'
import { uploadInBatches } from '../web/src/uploads.ts'
import { musicUploadLimits } from '../shared/uploadLimits.ts'

beforeEach(() => { globalThis.window = new EventTarget() })
afterEach(() => { delete globalThis.window })

test('a truncated success body never acknowledges a write or replays it', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('{"ok":'))
  await assert.rejects(req('POST', '/confirm', {}), /先刷新核对结果/)
  assert.equal(fetch.mock.callCount(), 1)
})

test('invalid JSON on a 401 still asks for authentication', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 401 }))
  await assert.rejects(api.health(), AuthError)
})

test('a stalled JSON read or write releases on its own deadline without replay', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const fetch = t.mock.method(globalThis, 'fetch', (_url, { signal }) =>
    new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))))
  for (const [method, milliseconds] of [['GET', 30_000], ['POST', 180_000]]) {
    const result = assert.rejects(req(method, '/test'), NetworkError)
    t.mock.timers.tick(milliseconds)
    await result
  }
  assert.equal(fetch.mock.callCount(), 2)
})

test('screen cancellation does not mark the network offline', async t => {
  const controller = new AbortController()
  let offlineEvents = 0
  window.addEventListener(connectionLost, () => { offlineEvents++ })
  t.mock.method(globalThis, 'fetch', (_url, { signal }) =>
    new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))))
  const result = assert.rejects(req('GET', '/owner', undefined, { signal: controller.signal }), { name: 'AbortError' })
  controller.abort()
  await result
  assert.equal(offlineEvents, 0)
})

test('the browser skips oversize music and still sends valid files', async () => {
  const valid = { name: 'small.wav', size: 2048 }
  const tooLarge = { name: 'oversize.wav', size: musicUploadLimits.fileSize + 1 }
  const result = await uploadInBatches([tooLarge, valid], async files => {
    assert.deepEqual(files, [valid])
    return { assets: ['saved'] }
  }, musicUploadLimits)
  assert.deepEqual(result.assets, ['saved'])
  assert.match(result.summary, /oversize.wav · 每份最多 300 MiB/)
})
