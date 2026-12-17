import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { after, test } from 'node:test'
import Fastify from 'fastify'
import ffmpegStatic from 'ffmpeg-static'
import ffprobeStatic from 'ffprobe-static'
import sharp from 'sharp'

const temp = await mkdtemp(join(tmpdir(), 'studio-phase2c-'))
const runner = process.env.NODE_TEST_CONTEXT
process.env = {
  ...(runner ? { NODE_TEST_CONTEXT: runner } : {}),
  HOME: temp,
  PATH: process.env.PATH || '/usr/bin:/bin',
  STUDIO_DATA_DIR: join(temp, 'data'),
  STUDIO_OFFLINE: '1',
  FFMPEG_PATH: process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg',
  FFPROBE_PATH: process.env.FFPROBE_PATH || ffprobeStatic.path || 'ffprobe',
  XYQ_CLI: '/bin/false',
}
globalThis.fetch = async () => { throw Error('offline test: HTTP forbidden') }

const { dirs } = await import('../server/src/config.ts')
const { registerWorkflow } = await import('../server/src/workflow.ts')
const { registerTrialPlan } = await import('../server/src/trialPlan.ts')
const { registerTrial } = await import('../server/src/trialRoutes.ts')
const { emptyContainer, mediaDir, save } = await import('../server/src/workflowStore.ts')
const { shotFolder, versionFolder } = await import('../server/src/trialStore.ts')

const app = Fastify()
await registerWorkflow(app)
registerTrialPlan(app)
await registerTrial(app)
await app.ready()
after(async () => { await app.close(); await rm(temp, { recursive: true, force: true }) })

function ff(args) {
  return execFileSync(process.env.FFMPEG_PATH, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-threads', '1', ...args])
}
function probeStreams(file) {
  return JSON.parse(execFileSync(process.env.FFPROBE_PATH, ['-v', 'error', '-show_streams', '-of', 'json', file], { encoding: 'utf8' })).streams
}
function rmsTail(file, startSec, durationSec) {
  const pcm = ff(['-ss', String(startSec), '-t', String(durationSec), '-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1'])
  const n = pcm.length / 2
  let sum = 0
  for (let i = 0; i < n; i++) { const v = pcm.readInt16LE(i * 2); sum += v * v }
  return Math.sqrt(sum / Math.max(1, n))
}

async function waitVersion(scope, id, versionId) {
  for (let i = 0; i < 400; i++) {
    const res = await app.inject({ url: `/api/trial/${scope}/${id}` })
    assert.equal(res.statusCode, 200)
    const v = res.json().versions.find(x => x.id === versionId)
    if (v?.status === 'ready') return res.json()
    if (v?.status === 'failed' || v?.status === 'unknown') assert.fail(JSON.stringify(v))
    await delay(40)
  }
  assert.fail('version timed out')
}

test('more than 8 assets distribute cleanly across shots, keeping <=8 per shot and covering every asset', async () => {
  const box = emptyContainer('projects', 'project_many_assets', '12份素材测试')
  const mDir = mediaDir(box.scope, box.id)
  const photoBuf = await sharp({ create: { width: 48, height: 64, channels: 3, background: '#336699' } }).jpeg().toBuffer()
  const videoPath = join(temp, 'local1s.mp4')
  ff(['-f', 'lavfi', '-i', 'color=c=green:s=96x96:r=24', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', videoPath])
  const videoBuf = await readFile(videoPath)

  const ids = []
  const roles = {}
  for (let i = 1; i <= 12; i++) {
    const id = 'img_' + i
    await writeFile(join(mDir, id), photoBuf)
    box.assets.push({ id, name: `photo-${i}.jpg`, kind: 'image', mime: 'image/jpeg', size: photoBuf.length })
    ids.push(id)
    roles[id] = i <= 2 ? 'first_frame' : 'reference'
  }
  await writeFile(join(mDir, 'vid_local'), videoBuf)
  box.assets.push({ id: 'vid_local', name: 'storefront.mp4', kind: 'video', mime: 'video/mp4', size: videoBuf.length })
  ids.push('vid_local')
  roles.vid_local = 'local'
  save(box)

  const planRes = await app.inject({
    method: 'POST', url: `/api/trial/projects/${box.id}/plan`,
    payload: { prompt: '茶馆探店合集', seconds: 15, ratio: '9:16', assetIds: ids, roles, templateId: 'tandian' },
  })
  assert.equal(planRes.statusCode, 200, planRes.body)
  const plan = planRes.json()
  assert.equal(plan.templateId, 'tandian')
  assert.ok(plan.shots.length >= 5, '2 first-frame + >=2 ref buckets + 1 local video')
  for (const s of plan.shots) assert.ok(s.assetIds.length <= 8, 'every shot stays within the 8-ref limit')
  const covered = new Set(plan.shots.flatMap(s => s.assetIds))
  assert.deepEqual(covered, new Set(ids), 'every single selected asset is assigned to at least one shot')

  const quoteRes = await app.inject({
    method: 'POST', url: `/api/trial/projects/${box.id}/quote`,
    payload: { operation: 'create', prompt: '茶馆探店合集', seconds: plan.seconds, ratio: '9:16', assetIds: ids, roles, templateId: 'tandian', shots: plan.shots },
  })
  assert.equal(quoteRes.statusCode, 200, quoteRes.body)
  const q = quoteRes.json()
  assert.equal(q.assetIds.length, 13)
  assert.equal(q.templateId, 'tandian')
  assert.equal(q.shots.filter(s => s.localVideoId === 'vid_local').length, 1)
})

test('BGM mixing, EndCard rendering, and 0-credit post-cut music/endcard edits preserve shot clips and 24fps timeline', async () => {
  await mkdir(dirs.music, { recursive: true })
  const trackA = 'aaaa1111_晨光钢琴.wav', trackB = 'bbbb2222_轻快鼓点.wav'
  ff(['-f', 'lavfi', '-i', 'sine=frequency=523.25:sample_rate=48000', '-t', '0.8', '-ac', '2', join(dirs.music, trackA)])
  ff(['-f', 'lavfi', '-i', 'sine=frequency=659.25:sample_rate=48000', '-t', '1.2', '-ac', '2', join(dirs.music, trackB)])

  const box = emptyContainer('projects', 'project_pack', '配乐与片尾测试')
  save(box)

  const initialState = (await app.inject({ url: `/api/trial/projects/${box.id}` })).json()
  assert.deepEqual(initialState.music.map(m => m.name).sort(), ['晨光钢琴.wav', '轻快鼓点.wav'])

  const q1 = (await app.inject({
    method: 'POST', url: `/api/trial/projects/${box.id}/quote`,
    payload: {
      operation: 'create', prompt: '两镜，总长4秒。第一镜：门头；第二镜：茶杯。', seconds: 4, ratio: '9:16',
      templateId: 'tvc', bgmId: trackA, endCard: { brand: '秋日茶馆', endLine: '桂花拿铁上市', seconds: 2 },
    },
  })).json()
  assert.equal(q1.bgmName, '晨光钢琴.wav')
  assert.deepEqual(q1.endCard, { brand: '秋日茶馆', endLine: '桂花拿铁上市', seconds: 2 })

  const c1 = (await app.inject({
    method: 'POST', url: `/api/trial/projects/${box.id}/confirm`,
    payload: { quoteId: q1.id, confirmed: true, maxCredits: q1.estimatedCredits },
  })).json()
  const v1Id = c1.versions[0].id
  // The library entry can vanish just after confirmation, while the first render is still queued.
  await rm(join(dirs.music,trackA))
  const s1 = await waitVersion('projects', box.id, v1Id)
  const v1 = s1.versions[0]
  assert.equal(v1.bgmName, '晨光钢琴.wav')
  assert.equal(v1.endCard.brand, '秋日茶馆')

  const v1Final = join(versionFolder('projects', box.id, v1Id), 'final.mp4')
  const v1Shot0 = await readFile(join(shotFolder('projects', box.id, v1Id, v1.shots[0].id), 'clip.mp4'))
  const streams1 = probeStreams(v1Final)
  const vid1 = streams1.find(s => s.codec_type === 'video'), aud1 = streams1.find(s => s.codec_type === 'audio')
  // 4s shots (96 frames) + 2s endcard (48 frames) = 144 frames at 24fps, 288000 audio samples.
  assert.equal(Number(vid1.nb_frames), 144)
  assert.equal(vid1.avg_frame_rate, '24/1')
  assert.equal(Number(aud1.duration_ts), 144 * 2000)
  assert.ok(rmsTail(v1Final, 4.2, 0.8) > 200, 'looped BGM plays over the endcard tail')

  // 0-credit music removal: shots stay untouched, BGM over silent shots drops to silence.
  const qNoMusic = (await app.inject({
    method: 'POST', url: `/api/trial/projects/${box.id}/quote`,
    payload: { operation: 'music', versionId: v1Id, bgmId: null },
  })).json()
  assert.equal(qNoMusic.estimatedCredits, 0)
  assert.deepEqual(qNoMusic.affectedShotIds, [])
  const c2 = (await app.inject({
    method: 'POST', url: `/api/trial/projects/${box.id}/confirm`,
    payload: { quoteId: qNoMusic.id, confirmed: true, maxCredits: 0 },
  })).json()
  const v2Id = c2.versions.at(-1).id
  await waitVersion('projects', box.id, v2Id)
  const v2Final = join(versionFolder('projects', box.id, v2Id), 'final.mp4')
  assert.deepEqual(await readFile(join(shotFolder('projects', box.id, v2Id, v1.shots[0].id), 'clip.mp4')), v1Shot0)
  assert.equal(Number(probeStreams(v2Final).find(s => s.codec_type === 'video').nb_frames), 144, 'endcard inherited when only music changed')
  assert.ok(rmsTail(v2Final, 4.2, 0.8) < 5, 'BGM removed')

  // 0-credit endcard removal: frame count returns to 96 frames (4s shots only).
  const qNoCard = (await app.inject({
    method: 'POST', url: `/api/trial/projects/${box.id}/quote`,
    payload: { operation: 'endcard', versionId: v1Id, endCard: null },
  })).json()
  assert.equal(qNoCard.estimatedCredits, 0)
  const c3 = (await app.inject({
    method: 'POST', url: `/api/trial/projects/${box.id}/confirm`,
    payload: { quoteId: qNoCard.id, confirmed: true, maxCredits: 0 },
  })).json()
  const v3Id = c3.versions.at(-1).id
  await waitVersion('projects', box.id, v3Id)
  const v3Final = join(versionFolder('projects', box.id, v3Id), 'final.mp4')
  assert.equal(Number(probeStreams(v3Final).find(s => s.codec_type === 'video').nb_frames), 96)
  assert.ok(rmsTail(v3Final,2,0.8)>200, 'later edits inherit the confirmed soundtrack after library deletion')
})

test('pick-library auto-selects relevant diverse library assets without mutating container until confirmed import (>8 items)', async () => {
  await mkdir(dirs.assets, { recursive: true })
  const imgBuf = await sharp({ create: { width: 40, height: 60, channels: 3, background: '#aa5533' } }).jpeg().toBuffer()
  const categories = ['门头', '环境', '菜品', '产品', '人物', '细节', '环境', '菜品', '产品', '细节']
  for (let i = 0; i < 10; i++) {
    const id = 'lib_item_' + i
    const folder = join(dirs.assets, id)
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'image.jpg'), imgBuf)
    await writeFile(join(folder, 'asset.json'), JSON.stringify({
      id, kind: 'image', originalName: i === 2 ? '招牌桂花拿铁.jpg' : `sample-${i}.jpg`,
      file: `assets/${id}/image.jpg`, thumb: `assets/${id}/image.jpg`, width: 40, height: 60,
      analysis: { category: categories[i], description: i === 2 ? '桂花拿铁特写' : '店内实拍', quality: 4, hero: i < 2, hasPerson: false, by: 'rule' },
      createdAt: `2026-11-24T00:00:0${i}Z`,
    }))
  }

  const box = emptyContainer('projects', 'project_autopick', '自动挑图测试')
  save(box)
  const pickRes = await app.inject({
    method: 'POST', url: `/api/workflow/projects/${box.id}/pick-library`,
    payload: { prompt: '桂花拿铁探店推荐', templateId: 'tandian', ratio: '9:16', max: 9 },
  })
  assert.equal(pickRes.statusCode, 200, pickRes.body)
  const picked = pickRes.json()
  assert.equal(picked.ids.length, 9)
  assert.equal(picked.ids[0], 'lib_item_2', 'keyword-matched hero item ranks first')
  assert.equal((await app.inject({ url: `/api/workflow/projects/${box.id}` })).json().assets.length, 0, 'pick-library never mutates container')

  // Import 9 items across two batches (8 + 1) and verify all 9 arrive cleanly.
  const b1 = await app.inject({
    method: 'POST', url: `/api/workflow/projects/${box.id}/import-library`,
    payload: { assetIds: picked.ids.slice(0, 8), confirmed: true, requestId: 'batch-1' },
  })
  assert.equal(b1.statusCode, 200, b1.body)
  const b2 = await app.inject({
    method: 'POST', url: `/api/workflow/projects/${box.id}/import-library`,
    payload: { assetIds: picked.ids.slice(8), confirmed: true, requestId: 'batch-2' },
  })
  assert.equal(b2.statusCode, 200, b2.body)
  assert.equal(b2.json().assets.length, 9)
})
