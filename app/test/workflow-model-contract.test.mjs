import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import Fastify from 'fastify'
import multipart from '@fastify/multipart'
import ffmpegStatic from 'ffmpeg-static'
import sharp from 'sharp'

const ffmpegBin = process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg'

// Exercise the real route, persisted conversation and production request builder. The
// only fetch implementation in this process is an in-memory OpenAI Responses double.
const root = await mkdtemp(join(tmpdir(), 'studio-model-contract-'))
delete process.env.STUDIO_OPERATOR_CONFIG
delete process.env.OPENAI_BASE_URL
process.env.HOME = root
process.env.STUDIO_DATA_DIR = join(root, 'fixture')
process.env.OPENAI_API_KEY = 'fake-test-credential-1'
process.env.STUDIO_OFFLINE = '0'
process.env.WORKFLOW_STUB = '0'
const calls = []
let invalidReply = false
let testResponse
const completed = value => ({
  status: 'completed',
  output: [
    { type: 'reasoning', summary: [] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: value }] },
  ],
})
const originalFetch = globalThis.fetch
globalThis.fetch = async (url, options) => {
  assert.equal(String(url), 'https://api.openai.com/v1/responses')
  assert.equal(options.method, 'POST')
  assert.equal(options.headers.Authorization, 'Bearer fake-test-credential-1')
  const body = JSON.parse(options.body)
  calls.push(body)
  if (testResponse) return testResponse(body)
  return Response.json(completed(invalidReply ? 'invalid offline response' : JSON.stringify({text:'离线契约测试答复',draft:null})))
}
const { registerWorkflow } = await import('../server/src/workflow.ts')
const app = Fastify()
await app.register(multipart)
await registerWorkflow(app)
after(async () => {
  globalThis.fetch = originalFetch
  await app.close()
  await rm(root, { recursive: true, force: true })
})

const prefix = '/api/workflow/'
async function post(path, data) {
  return app.inject({ method: 'POST', url: prefix + path, payload: data })
}
async function create(scope, title) {
  const response = await post(scope, { title })
  assert.ok(response.statusCode < 300, response.body)
  return scope + '/' + response.json().id
}
async function upload(path, name, mime, data) {
  const boundary = 'workflow-fixture-unique-boundary'
  const head = '--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="' + name
    + '"\r\nContent-Type: ' + mime + '\r\n\r\n'
  const response = await app.inject({
    method: 'POST', url: prefix + path + '/assets',
    headers: {'content-type':'multipart/form-data; boundary=' + boundary},
    payload: Buffer.concat([Buffer.from(head), data, Buffer.from('\r\n--' + boundary + '--\r\n')]),
  })
  assert.ok(response.statusCode < 300, response.body)
  return response.json().assets[0].id
}
async function send(path, text, assetIds, requestId) {
  return post(path + '/messages', { text, assetIds, requestId })
}

test('each real route assembles only its bounded history and currently selected media', async () => {
  const a = await create('work', 'A')
  const b = await create('work', 'B')
  const p = await create('projects', 'P')
  const png = await sharp({ create: { width: 1200, height: 600, channels: 3, background: '#1166aa' } }).png().toBuffer()
  const imageId = await upload(a, 'SELECTED-image.png', 'image/png', png)
  await upload(a, 'UNSELECTED-image.png', 'image/png', png)
  const video = execFileSync(ffmpegBin, ['-hide_banner','-loglevel','error','-f','lavfi','-i',
    'color=c=red:s=32x24:r=5','-t','0.4','-threads','1','-c:v','libx264','-pix_fmt','yuv420p',
    '-f','mp4','-movflags','frag_keyframe+empty_moov','pipe:1'])
  const videoId = await upload(a, 'SELECTED-video.mp4', 'video/mp4', video)
  const initial = await send(a, 'A-ORIGINAL-TURN', [imageId, videoId], 'a-first')
  assert.ok(initial.statusCode < 300, initial.body)
  assert.equal(calls.length, 1)
  const body = calls[0]
  assert.equal(body.model, 'gpt-6.2-sol')
  assert.equal(body.store, false)
  assert.equal(body.text.format.type, 'json_schema')
  assert.equal(body.text.format.strict, true)
  assert.equal(body.text.format.name, 'work_reply')
  assert.deepEqual(body.text.format.schema.required, ['text','draft'])
  assert.equal(body.text.format.schema.additionalProperties, false)
  assert.ok(!body.tools && !body.conversation && !body.conversation_id && !body.previous_response_id)
  assert.ok(!JSON.stringify(body).includes('UNSELECTED-image'))
  const parts = body.input.at(-1).content
  assert.ok(JSON.stringify(parts).includes('SELECTED-image.png'))
  const videoInfo = parts.find(x => x.type === 'input_text' && x.text.includes('SELECTED-video.mp4'))
  assert.ok(videoInfo && videoInfo.text.includes('video/mp4') && videoInfo.text.includes(String(video.byteLength)))
  assert.ok(!JSON.stringify(body).includes(video.toString('base64').slice(0, 100)))
  assert.ok(parts.every(x => x.type === 'input_text' || x.type === 'input_image'))
  assert.match(initial.json().messages.at(-1).text, /未抽帧/)
  const images = parts.filter(x => x.type === 'input_image')
  assert.equal(images.length, 1)
  assert.match(images[0].image_url, /^data:image\/jpeg;base64,/)
  const jpeg = Buffer.from(images[0].image_url.split(',')[1], 'base64')
  const meta = await sharp(jpeg).metadata()
  assert.equal(meta.format, 'jpeg')
  assert.ok(meta.width <= 1024 && meta.height <= 1024 && !meta.exif)

  for (const other of [b,p]) {
    const blocked = await send(other, 'WRONG-OWNER', [imageId], 'cross')
    assert.ok(blocked.statusCode >= 400 && blocked.statusCode < 500, blocked.body)
    const response = await send(other, 'CLEAN-SCOPE', [], 'fresh')
    assert.ok(response.statusCode < 300, response.body)
    const serialized = JSON.stringify(calls.at(-1))
    assert.ok(!serialized.includes('A-ORIGINAL-TURN') && !serialized.includes('SELECTED-image.png'))
    assert.equal(calls.at(-1).input.length, 2)
  }
  assert.equal(calls.length, 3)
  const repeat = await send(a, 'A-FOLLOWUP', [], 'a-second')
  assert.ok(repeat.statusCode < 300, repeat.body)
  assert.ok(JSON.stringify(calls.at(-1)).includes('A-ORIGINAL-TURN'))
  assert.ok(!JSON.stringify(calls.at(-1)).includes('data:image/'))
  assert.ok(!JSON.stringify(calls.at(-1)).includes('CLEAN-SCOPE'))
  const before = calls.length
  await send(a, 'A-FOLLOWUP', [], 'a-second')
  assert.equal(calls.length, before)

  for (let i = 0; i < 8; i++) {
    const result = await send(a, 'BOUND-TURN-' + i, [], 'turn-' + i)
    assert.ok(result.statusCode < 300, result.body)
  }
  assert.ok(calls.at(-1).input.length <= 14)
  assert.ok(!JSON.stringify(calls.at(-1)).includes('A-ORIGINAL-TURN'))
  assert.ok(JSON.stringify(calls.at(-1)).includes('BOUND-TURN-6'))

  invalidReply = true
  const broken = await send(b, 'invalid-fixture', [], 'bad-answer')
  assert.ok(broken.statusCode >= 400, broken.body)
  const persisted = await app.inject({ method: 'GET', url: prefix + b })
  assert.equal(persisted.json().drafts.length, 0)
})

test('library suggestions send only explicitly confirmed labels; no library record or media is changed', async () => {
  invalidReply = false
  const work = await create('work', '建议')
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#887766' } }).png().toBuffer()
  for (const id of ['selected-library', 'private-library']) {
    const dir = join(process.env.STUDIO_DATA_DIR, 'assets', id)
    await mkdir(dir, { recursive: true })
    const file = 'assets/' + id + '/image.png'
    await writeFile(join(dir, 'image.png'), png)
    await writeFile(join(dir, 'asset.json'), JSON.stringify({ id, kind: 'image', originalName: id + '.png',
      width: 4, height: 4, file, thumb: file, createdAt: '2026-01-01T00:00:00Z' }))
  }
  const list = () => app.inject({ method: 'GET', url: prefix + 'library' })
  const original = (await list()).json()
  const count = calls.length
  const request = { assetIds: ['selected-library'], text: '建议如何整理', requestId: 'suggest' }
  assert.ok((await post(work + '/library-suggestions', request)).statusCode >= 400)
  assert.equal(calls.length, count)
  const result = await post(work + '/library-suggestions', { ...request, confirmed: true })
  assert.ok(result.statusCode < 300, result.body)
  assert.equal(calls.length, count + 1)
  const dto = calls.at(-1)
  assert.match(JSON.stringify(dto), /selected-library\.png/)
  assert.ok(!JSON.stringify(dto).includes('private-library'))
  assert.ok(!JSON.stringify(dto).includes('data:image'))
  assert.deepEqual(result.json().assets, [])
  assert.deepEqual((await list()).json(), original)
})


test('only explicit offline mode runs the local template; missing credentials and access errors never switch providers', async () => {
  const work = await create('work','服务状态')
  const count = calls.length
  delete process.env.OPENAI_API_KEY
  try {
    const missing = await send(work,'整理脚本',[],'missing')
    assert.equal(missing.statusCode,503)
    assert.match(missing.json().error,/语言服务尚未配置/)
    assert.equal(calls.length,count)
    process.env.STUDIO_OFFLINE='1'
    const offline = await send(work,'整理脚本',[],'offline')
    assert.equal(offline.statusCode,200)
    assert.equal(offline.json().drafts.length,1)
    assert.equal(calls.length,count)
  } finally {
    process.env.STUDIO_OFFLINE='0'
    process.env.OPENAI_API_KEY='fake-test-credential-1'
  }
  const failures = [
    { response: () => Response.json({error:{message:'private provider diagnostic'}},{status:403}), expected:503 },
    { response: () => Response.json({status:'incomplete',output:[]}), expected:502 },
    { response: () => Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'refusal',refusal:'private detail'}]}]}), expected:422 },
  ]
  try {
    for (const {response,expected} of failures) {
      const n = calls.length
      testResponse = response
      const result = await send(work,'整理脚本',[],'failure-'+n)
      assert.equal(result.statusCode,expected)
      assert.equal(calls.length,n+1)
      assert.ok(!result.body.includes('private'))
    }
  } finally { testResponse=undefined }
  const persisted=await app.inject({method:'GET',url:prefix+work})
  assert.equal(persisted.json().drafts.length,1)
})

test('image analysis, concepts and storyboards use the same Terra model and strict response format', async () => {
  const { analyzeAssets, makeConcepts, buildStoryboard }=await import('../server/src/director.ts')
  const dir=process.env.STUDIO_DATA_DIR
  const id='confirmed-image'
  const file='director-example.jpg'
  await sharp({create:{width:6,height:6,channels:3,background:'#884466'}}).jpeg().toFile(join(dir,file))
  const image={id,kind:'image',originalName:file,file,thumb:file,width:6,height:6,createdAt:'2026-11-01'}
  const brief={prompt:'产品展示',templateId:'product',ratio:'9:16',duration:8,mode:'review',assetIds:[id]}
  const initial=calls.length
  testResponse=body => {
    const {schema,name,strict}=body.text.format
    assert.equal(name,'director_result')
    assert.equal(strict,true)
    assert.equal(body.model,'gpt-6.2-sol')
    assert.equal(body.store,false)
    assert.ok(!body.tools && !body.previous_response_id && !body.conversation)
    const props=schema.properties
    let dto
    if (props.items) dto={items:[{id,category:'产品',description:'样品',quality:4,hero:true,hasPerson:false}]}
    else if (props.concepts) dto={concepts:[{title:'方向',logline:'展示样品',templateId:'product',beats:['展示']}]}
    else {
      const shot=props.shots.items
      assert.deepEqual(new Set(shot.required),new Set(Object.keys(shot.properties)))
      dto={title:'样品',shots:[{kind:'ai_first_frame',duration:5,description:'展示',prompt:'第一帧',caption:'',
        frameAssetId:id,refAssetIds:[],sourceAssetId:null,sourceStart:null,sourceEnd:null}],montages:[],endCard:{slogan:'',subline:''}}
    }
    return Response.json(completed(JSON.stringify(dto)))
  }
  try {
    assert.equal((await analyzeAssets([image])).get(id).description,'样品')
    const [concept]=await makeConcepts(brief,[image])
    const board=await buildStoryboard(brief,concept,[image])
    assert.equal(board.by,'ai')
    assert.equal(board.shots[0].frameAssetId,id)
    assert.equal(calls.length,initial+3)
    for(const body of calls.slice(initial)) assert.equal(body.input[1].content.filter(c=>c.type==='input_image').length,1)
  } finally {testResponse=undefined}
})

test('structuredReply routes to configured third-party HTTPS relay while keeping gpt-6.2-sol', async () => {
  const { structuredReply } = await import('../server/src/operatorModel.ts')
  const { z } = await import('zod')
  const prevFetch = globalThis.fetch
  const seen = []
  process.env.OPENAI_BASE_URL = 'https://relay.invalid/v1/'
  globalThis.fetch = async (url, options) => {
    seen.push({ url: String(url), body: JSON.parse(options.body), auth: options.headers.Authorization })
    return Response.json(completed(JSON.stringify({ ok: true })))
  }
  try {
    const out = await structuredReply({
      name: 'relay_ping', schema: z.object({ ok: z.boolean() }),
      input: [{ role: 'user', content: 'ping' }], maxTokens: 64,
    })
    assert.deepEqual(out, { ok: true })
    assert.equal(seen.length, 1)
    assert.equal(seen[0].url, 'https://relay.invalid/v1/responses')
    assert.equal(seen[0].body.model, 'gpt-6.2-sol')
    assert.equal(seen[0].auth, 'Bearer fake-test-credential-1')
  } finally {
    delete process.env.OPENAI_BASE_URL
    globalThis.fetch = prevFetch
  }
})
