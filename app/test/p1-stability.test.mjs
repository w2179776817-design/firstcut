import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { platform, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import Fastify from 'fastify'
import multipart from '@fastify/multipart'
import sharp from 'sharp'

const tmp = await mkdtemp(join(tmpdir(), 'studio-p1-'))
process.env.HOME = tmp
process.env.STUDIO_DATA_DIR = tmp
process.env.STUDIO_OFFLINE = '1'
delete process.env.STUDIO_OPERATOR_CONFIG
delete process.env.OPENAI_API_KEY

const { SHARED_TEMPLATES } = await import('../shared/trialTemplates.ts')
const { TEMPLATES } = await import('../server/src/templates.ts')
const { templates: webTemplates } = await import('../web/src/trial/brief.ts')
const { registerBrandMemory, saveBrandMemory } = await import('../server/src/brandMemory.ts')
const { registerWorkflow } = await import('../server/src/workflow.ts')
const { registerTrialOwners } = await import('../server/src/trialOwners.ts')
const { registerTrialPlan } = await import('../server/src/trialPlan.ts')
const { registerTrialBrief, getTrialPlanningContext } = await import('../server/src/trialBrief.ts')
const { registerTrial } = await import('../server/src/trialRoutes.ts')
const { getContainer, mediaDir, save } = await import('../server/src/workflowStore.ts')
const { readRecord, persist } = await import('../server/src/trialStore.ts')
const xyq = await import('../server/src/xyq.ts')

const app = Fastify()
await app.register(multipart, { limits: { fileSize: 64 * 1024 * 1024, files: 8 } })
registerBrandMemory(app)
await registerWorkflow(app)
registerTrialOwners(app)
registerTrialPlan(app)
await registerTrialBrief(app)
await registerTrial(app)
await app.ready()

const origFetch = globalThis.fetch
after(async () => {
  globalThis.fetch = origFetch
  await app.close()
  await rm(tmp, { recursive: true, force: true })
})

test('BUG-09: frontend and backend share one single template duration source of truth', () => {
  assert.equal(TEMPLATES.length, SHARED_TEMPLATES.length)
  assert.equal(webTemplates.length, SHARED_TEMPLATES.length)
  for (const shared of SHARED_TEMPLATES) {
    const serverTpl = TEMPLATES.find(t => t.id === shared.id)
    const clientTpl = webTemplates.find(t => t.id === shared.id)
    assert.ok(serverTpl && clientTpl)
    assert.equal(serverTpl.defaultDuration, shared.defaultDuration)
    assert.equal(clientTpl.defaultSeconds, shared.defaultDuration)
    assert.equal(serverTpl.name, clientTpl.name)
  }
})

test('RISK-03: xyq.submitVideo throws NotSubmittedError when offline instead of locking shots uncertain', async () => {
  process.env.STUDIO_OFFLINE = '1'
  await assert.rejects(
    () => xyq.submitVideo({ model: 'seedance2.0_fast_vision', prompt: '茶杯', images: [], duration: 4, ratio: '9:16', resolution: '480p' }),
    err => err instanceof xyq.NotSubmittedError,
  )
})

test('BUG-07: brand memory is injected into online trial planning context and guidance', async () => {
  saveBrandMemory({
    brand: '东忆月茶夜酒',
    slogan: '深夜微醺好去处',
    endLine: '每日 18:00 营业',
    visualTone: '暖调复古电影感',
    forbiddenClaims: '绝不提最低价',
  })
  const owner = (await app.inject({ method: 'POST', url: '/api/trial/owners/work', payload: { title: '品牌记忆联动测试' } })).json()
  process.env.STUDIO_OFFLINE = '0'
  process.env.OPENAI_API_KEY = 'fake-test-credential-1'
  let captured
  globalThis.fetch = async (_url, init) => {
    captured = JSON.parse(init.body)
    return Response.json({
      status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: JSON.stringify({ shots: [{ prompt: '暖调门头外景', assetIds: [] }] }) }] }],
    })
  }
  const res = await app.inject({
    method: 'POST', url: `/api/trial/work/${owner.id}/plan`,
    payload: { prompt: '拍个杯子', seconds: 6, ratio: '9:16', assetIds: [] },
  })
  process.env.STUDIO_OFFLINE = '1'
  assert.equal(res.statusCode, 200, res.body)
  assert.match(captured.input[0].content, /brandMemory/)
  const userObj = JSON.parse(captured.input[1].content)
  assert.equal(userObj.brandMemory.brand, '东忆月茶夜酒')
  assert.match(userObj.brandMemory.direction, /暖调复古电影感/)
  assert.match(userObj.brandMemory.direction, /绝不提最低价/)
})

test('BUG-08: direct workflow upload accepts H.265 hvc1 MP4 and real HEIC images', async () => {
  const owner = (await app.inject({ method: 'POST', url: '/api/trial/owners/projects', payload: { title: '格式兼容测试' } })).json()

  function buildMultipart(filename, mime, content) {
    const boundary = '----p1boundary' + Math.random().toString(16).slice(2)
    const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`)
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`)
    return {
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: Buffer.concat([head, content, tail]),
    }
  }

  // H.265 hvc1 MP4 header
  const hvc1Buf = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x76, 0x63, 0x31, 0, 0, 0, 0, 0x68, 0x76, 0x63, 0x31, 0x69, 0x73, 0x6f, 0x6d])
  const mp4Form = buildMultipart('iphone_clip.mp4', 'video/mp4', hvc1Buf)
  const mp4Res = await app.inject({ method: 'POST', url: `/api/workflow/projects/${owner.id}/assets`, ...mp4Form })
  assert.equal(mp4Res.statusCode, 200, mp4Res.body)
  assert.equal(mp4Res.json().assets[0].kind, 'video')

  // Real HEIC generated via macOS sips (when on darwin)
  if (platform() === 'darwin') {
    const srcJpg = join(tmp, 'sample.jpg')
    const srcHeic = join(tmp, 'sample.heic')
    await sharp({ create: { width: 80, height: 100, channels: 3, background: '#557799' } }).jpeg({ quality: 85 }).toFile(srcJpg)
    execFileSync('sips', ['-s', 'format', 'heic', srcJpg, '--out', srcHeic], { stdio: 'ignore' })
    const heicForm = buildMultipart('IMG_1001.heic', 'image/heic', await readFile(srcHeic))
    const heicRes = await app.inject({ method: 'POST', url: `/api/workflow/projects/${owner.id}/assets`, ...heicForm })
    assert.equal(heicRes.statusCode, 200, heicRes.body)
    assert.equal(heicRes.json().assets[0].kind, 'image')
    assert.equal(heicRes.json().assets[0].mime, 'image/jpeg')
  }
})

test('RISK-04: project assets can be removed safely (blocked while referenced by live quote) and new works can be deleted', async () => {
  const owner = (await app.inject({ method: 'POST', url: '/api/trial/owners/projects', payload: { title: '删除能力测试' } })).json()
  const box = getContainer('projects', owner.id)
  const buf = await sharp({ create: { width: 48, height: 48, channels: 3, background: '#445566' } }).jpeg().toBuffer()
  for (const id of ['asset_a', 'asset_b']) {
    await writeFile(join(mediaDir('projects', owner.id), id), buf)
    box.assets.push({ id, name: id + '.jpg', kind: 'image', mime: 'image/jpeg', size: buf.length })
  }
  save(box)

  // Delete asset_a while unused -> succeeds and removes file from disk
  const delA = await app.inject({ method: 'DELETE', url: `/api/workflow/projects/${owner.id}/assets/asset_a` })
  assert.equal(delA.statusCode, 200, delA.body)
  assert.equal(delA.json().assets.length, 1)
  assert.equal(existsSync(join(mediaDir('projects', owner.id), 'asset_a')), false)

  // Quote asset_b -> deleting asset_b while live quote references it must be rejected (409)
  const qRes = await app.inject({
    method: 'POST', url: `/api/trial/projects/${owner.id}/quote`,
    payload: { operation: 'create', prompt: '拍产品', ratio: '9:16', seconds: 4, assetIds: ['asset_b'], roles: { asset_b: 'reference' } },
  })
  assert.equal(qRes.statusCode, 200, qRes.body)
  const blocked = await app.inject({ method: 'DELETE', url: `/api/workflow/projects/${owner.id}/assets/asset_b` })
  assert.equal(blocked.statusCode, 409)

  // Delete the work itself -> succeeds and subsequent read returns 404
  const delOwner = await app.inject({
    method: 'DELETE', url: `/api/trial/owners/projects/${owner.id}`,
    payload: { confirmed: true },
  })
  assert.equal(delOwner.statusCode, 200, delOwner.body)
  assert.equal(delOwner.json().deleted, true)
  const afterDel = await app.inject({ method: 'GET', url: `/api/workflow/projects/${owner.id}` })
  assert.equal(afterDel.statusCode, 404)
})

test('RISK-05: unadopted ready version stays visible in planning context and /brief/check allows >8 assets', async () => {
  const owner = (await app.inject({ method: 'POST', url: '/api/trial/owners/projects', payload: { title: '上下文测试' } })).json()
  const box = getContainer('projects', owner.id)
  const buf = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#224466' } }).jpeg().toBuffer()
  const ids = []
  for (let i = 0; i < 10; i++) {
    const id = 'ctx_img_' + i
    await writeFile(join(mediaDir('projects', owner.id), id), buf)
    box.assets.push({ id, name: id + '.jpg', kind: 'image', mime: 'image/jpeg', size: buf.length })
    ids.push(id)
  }
  save(box)

  // Add a ready version without setting currentVersionId (user has not clicked "采用")
  const rec = readRecord(box)
  rec.state.versions.push({
    id: 'v_unadopted', status: 'ready', operation: 'create', prompt: '首版探店', ratio: '9:16', quoteId: 'q_u',
    estimatedCredits: 24, actualCredits: 0, createdAt: box.createdAt,
    shots: [{ id: 's1', prompt: '门头外景推近', seconds: 4, status: 'ready', assetIds: [ids[0]], roles: { [ids[0]]: 'reference' } }],
  })
  persist(rec)

  const ctx = getTrialPlanningContext(getContainer('projects', owner.id), [ids[0]], { [ids[0]]: 'reference' })
  assert.equal(ctx.current?.id, 'v_unadopted')
  assert.equal(ctx.current?.shots[0].wording, '门头外景推近')

  // /brief/check accepts 10 assetIds (aligned with 64-asset limit)
  const checkRes = await app.inject({
    method: 'POST', url: `/api/trial/projects/${owner.id}/brief/check`,
    payload: { revision: 0, prompt: '十图探店短片，总长 20 秒', assetIds: ids, continue: true },
  })
  assert.equal(checkRes.statusCode, 200, checkRes.body)
})
