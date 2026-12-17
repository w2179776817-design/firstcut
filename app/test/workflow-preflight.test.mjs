import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { after, test } from 'node:test'
import Fastify from 'fastify'
import multipart from '@fastify/multipart'
import sharp from 'sharp'

const temp = await mkdtemp(join(tmpdir(), 'studio-preflight-'))
// node --test gives this file its own process. The fixture inherits no deployment settings.
const runnerContext = process.env.NODE_TEST_CONTEXT
process.env = {
  ...(runnerContext ? { NODE_TEST_CONTEXT: runnerContext } : {}),
  HOME: temp, STUDIO_DATA_DIR: join(temp, 'data'), STUDIO_OFFLINE: '0',
  WORKFLOW_STUB: '0', XYQ_CLI: '/bin/false', PATH: '/usr/bin:/bin',
}
let requests = 0
const rejectedBody = 'untrusted-upstream-detail-fixture'
globalThis.fetch = async () => {
  requests++
  return new Response(rejectedBody, { status: 401 })
}
const { registerWorkflow } = await import('../server/src/workflow.ts')
const app = Fastify()
await app.register(multipart)
await registerWorkflow(app)
after(async () => { await app.close(); await rm(temp, { recursive: true, force: true }) })

const root = '/api/workflow'
const post = (url, payload) => app.inject({ method: 'POST', url, payload })
function success(response) {
  assert.equal(response.statusCode, 200, response.body)
  return response.json()
}
async function upload(owner) {
  const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#aabbcc' } }).png().toBuffer()
  const boundary = 'preflight-fixture-boundary'
  const response = await app.inject({
    method: 'POST', url: owner + '/assets', headers: { 'content-type': 'multipart/form-data; boundary=' + boundary },
    payload: Buffer.concat([
      Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="fixture.png"\r\nContent-Type: image/png\r\n\r\n'),
      image, Buffer.from('\r\n--' + boundary + '--\r\n'),
    ]),
  })
  return success(response).assets[0].id
}

test('missing operator configuration preserves the reusable preview and existing start receipts', async () => {
  const id = success(await post(root + '/projects', { title: 'synthetic project' })).id
  const owner = root + '/projects/' + id
  const asset = await upload(owner)
  const preview = success(await post(owner + '/preview', { prompt: '合成测试', assetIds: [asset] }))
  const confirmation = { token: preview.token, confirmed: true }
  const record = join(process.env.STUDIO_DATA_DIR, 'workflow-v2', 'projects', id, 'container.json')
  const productions = join(process.env.STUDIO_DATA_DIR, 'projects')
  const initial = await readFile(record, 'utf8')
  const blocked = await post(owner + '/start', confirmation)
  assert.equal(blocked.statusCode, 503)
  assert.deepEqual(blocked.json(), { error: '语言服务尚未配置，请稍后再试' })
  assert.equal(requests, 0)
  assert.deepEqual(await readdir(productions), [])
  assert.equal(await readFile(record, 'utf8'), initial)

  process.env.STUDIO_OFFLINE = '1'
  const started = success(await post(owner + '/start', confirmation))
  assert.equal(started.runs.length, 1)
  const productionId = started.runs[0].productionProjectId
  assert.ok(productionId)
  // Wait for the explicitly started offline review gate before changing mode.
  const path = join(productions, productionId, 'project.json')
  let stage
  for (let i = 0; i < 200; i++) {
    stage = JSON.parse(await readFile(path, 'utf8')).stage
    if (stage === 'concepts' || stage === 'error') break
    await delay(10)
  }
  assert.equal(stage, 'concepts')
  process.env.STUDIO_OFFLINE = '0'
  const replayed = success(await post(owner + '/start', confirmation))
  assert.deepEqual(replayed.runs.map(run => run.productionProjectId), [productionId])
  assert.deepEqual(await readdir(productions), [productionId])
  assert.equal(requests, 0)
})

test('model denial returns the fixed operator message without storing upstream details', async () => {
  const work = root + '/work/' + success(await post(root + '/work', {})).id
  const message = { text: 'synthetic prompt', assetIds: [], requestId: 'denied-fixture' }
  const missing = await post(work + '/messages', message)
  assert.equal(missing.statusCode, 503)
  assert.equal(requests, 0)

  process.env.OPENAI_API_KEY = 'fake-test-credential-1'
  const denied = await post(work + '/messages', message)
  assert.equal(requests, 1)
  assert.equal(denied.statusCode, 503)
  assert.deepEqual(denied.json(), { error: '工作室暂时无法使用已配置的语言模型，请联系管理员。' })
  const state = success(await app.inject({ url: work }))
  assert.deepEqual(state.messages, [])
  assert.deepEqual(state.drafts, [])
  assert.ok(!denied.body.includes(rejectedBody) && !denied.body.includes(process.env.OPENAI_API_KEY))
})
