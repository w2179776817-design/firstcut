import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import Fastify from 'fastify'
import ffmpegStatic from 'ffmpeg-static'
import ffprobeStatic from 'ffprobe-static'

const tmp = await mkdtemp(join(tmpdir(), 'trial-duration-'))
process.env.STUDIO_DATA_DIR = tmp
process.env.STUDIO_OFFLINE = '1'
process.env.FFMPEG_PATH ||= ffmpegStatic || 'ffmpeg'
process.env.FFPROBE_PATH ||= ffprobeStatic.path || 'ffprobe'
delete process.env.STUDIO_OPERATOR_CONFIG
const { registerTrialBrief } = await import('../server/src/trialBrief.ts')
const { registerTrialOwners } = await import('../server/src/trialOwners.ts')
const { registerTrial } = await import('../server/src/trialRoutes.ts')
const api = Fastify()
registerTrialOwners(api)
await registerTrialBrief(api)
await registerTrial(api)
after(async () => { await api.close(); await rm(tmp, { recursive: true, force: true }) })
const post = (url, payload) => api.inject({ method: 'POST', url, payload })
async function owner() {
  const res = await post('/api/trial/owners/projects', { title: '小数镜头' })
  assert.equal(res.statusCode, 200, res.body)
  return '/api/trial/projects/' + res.json().id
}
const prompt = '固定镜头拍茶杯'
const shots = [1.1, 1.1].map(seconds => ({ prompt, seconds }))

test('Trial preflight and quote accept a half-second shot and preserve the supplier minimum', async () => {
  const root = await owner()
  const layout = { inputSeconds: 0.5, hasDetailedPlan: true }
  const check = await post(root + '/brief/check', { revision: 0, prompt, assetIds: [], layout })
  assert.equal(check.statusCode, 200, check.body)
  assert.equal(check.json().ready.prompt, prompt)
  const quoted = await post(root + '/quote', { prompt, seconds: 0.5, shots: [{ prompt, seconds: 0.5 }] })
  assert.equal(quoted.statusCode, 200, quoted.body)
  assert.equal(quoted.json().shots[0].timelineFrames, 12)
  assert.equal(quoted.json().shots[0].providerSeconds, 4)
  const state = (await api.inject({ url: root })).json()
  assert.deepEqual(state.versions, [])
  assert.deepEqual(state.ledger, [])
})

test('Trial validates supplied totals against cumulative frame boundaries and keeps the last valid quote', async () => {
  const root = await owner()
  const decimals = await post(root + '/quote', { prompt, seconds: 1.3, shots: [0.6, 0.7].map(seconds => ({ prompt, seconds })) })
  assert.equal(decimals.statusCode, 200, decimals.body)
  const quoted = await post(root + '/quote', { prompt, seconds: 2.2, shots })
  assert.equal(quoted.statusCode, 200, quoted.body)
  const quote = quoted.json()
  assert.deepEqual(quote.shots.map(s => s.timelineFrames), [26, 27])
  assert.equal(quote.seconds, 53 / 24)
  for (const seconds of [52 / 24, 54 / 24, 2.19, 2.21]) {
    const wrong = await post(root + '/quote', { prompt, seconds, shots })
    assert.equal(wrong.statusCode, 400, wrong.body)
  }
  for (const seconds of [0.49, 120.01]) {
    const wrong = await post(root + '/brief/check', { revision: 0, prompt, assetIds: [], layout: { inputSeconds: seconds } })
    assert.equal(wrong.statusCode, 400, wrong.body)
  }
  const short = await post(root + '/quote', { prompt, shots: [{ prompt, seconds: 0.49 }, { prompt, seconds: 1.01 }] })
  assert.equal(short.statusCode, 400, short.body)
  const state = (await api.inject({ url: root })).json()
  assert.equal(state.quote.id, quote.id)
  assert.deepEqual(state.ledger, [])
})

test('Trial renders both fractional shots into one 53-frame offline cut', async () => {
  const root = await owner()
  const res = await post(root + '/quote', { prompt, seconds: 2.2, shots })
  assert.equal(res.statusCode, 200, res.body)
  const confirmation = await post(root + '/confirm', { confirmed: true, quoteId: res.json().id })
  assert.equal(confirmation.statusCode, 200, confirmation.body)
  let state = confirmation.json()
  const deadline = Date.now() + 60_000
  while (['queued', 'working'].includes(state.versions[0].status) && Date.now() < deadline) {
    await delay(80)
    state = (await api.inject({ url: root })).json()
  }
  const [version] = state.versions
  assert.equal(version.status, 'ready', JSON.stringify(version))
  assert.equal(state.ledger[0].actualCredits, 0)
  const file = await api.inject({ url: version.finalUrl })
  assert.equal(file.statusCode, 200)
  const out = join(tmp, 'export.mp4')
  await writeFile(out, file.rawPayload)
  const info = JSON.parse(execFileSync(process.env.FFPROBE_PATH || 'ffprobe', [
    '-v', 'error', '-show_entries', 'stream=codec_type,nb_frames,avg_frame_rate,duration_ts,sample_rate', '-of', 'json', out,
  ]))
  const video = info.streams.find(s => s.codec_type === 'video')
  const audio = info.streams.find(s => s.codec_type === 'audio')
  assert.equal(video.avg_frame_rate, '24/1')
  assert.equal(Number(video.nb_frames), 53)
  assert.equal(Number(audio.sample_rate), 48_000)
  assert.equal(Number(audio.duration_ts), 106_000)
})
