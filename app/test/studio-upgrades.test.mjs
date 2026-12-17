import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { buffer } from 'node:stream/consumers'
import Fastify from 'fastify'
import bundledFfmpeg from 'ffmpeg-static'
import bundledProbe from 'ffprobe-static'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'

const tempData = mkdtempSync(join(tmpdir(), 'video-studio-upgrades-'))
process.env.STUDIO_DATA_DIR = tempData
process.env.STUDIO_OFFLINE = '1'

const ffmpeg = process.env.FFMPEG_PATH ||= bundledFfmpeg
process.env.FFPROBE_PATH ||= bundledProbe.path

const { compileSeedancePrompt } = await import('../server/src/promptCompiler.ts')
const { loadBrandMemory, saveBrandMemory, brandProductionDefaults, registerBrandMemory } = await import('../server/src/brandMemory.ts')
const { burnCaptions, canvasSize, concatWithTransitions, gradeFilter, probe } = await import('../server/src/media.ts')
const { buildJianYingDraftZip } = await import('../server/src/jianyingDraft.ts')
const { buildRevisionPlan } = await import('../server/src/revisionPlan.ts')
const { publicProject } = await import('../server/src/publicProject.ts')

test.after(() => {
  rmSync(tempData, { recursive: true, force: true })
})

test('compileSeedancePrompt compiles lighting lock, first+last frame continuity, and anti-text guardrail without duplication', () => {
  const bible = {
    spaceLayout: '原木新中式茶室，落地窗外竹影摇曳',
    lightingLock: '午后3500K侧逆暖光，胶片柔和暗部',
    subjectAnchors: ['青瓷盖碗与茶汤琥珀色光泽'],
    soundPalette: '清脆注水声与隐约风铃声',
  }
  const out = compileSeedancePrompt(
    { kind: 'ai_first_frame', description: '倒茶特写', prompt: '以这张照片为第一帧，慢推近景，茶水缓缓注入青瓷杯', duration: 6, endFrameAssetId: 'img2' },
    bible,
    { hasBgm: true, hasEndFrame: true },
  )
  assert.match(out, /以图片1为第一帧、图片2为结束帧/)
  assert.match(out, /3500K侧逆暖光/)
  assert.match(out, /不要背景音乐/)
  assert.match(out, /画面中不出现任何新的文字、字幕、花字或水印/)
  // 二次编译不会重复叠加相同约束
  const twice = compileSeedancePrompt(
    { kind: 'ai_first_frame', description: '倒茶特写', prompt: out, duration: 6, endFrameAssetId: 'img2' },
    bible,
    { hasBgm: true, hasEndFrame: true },
  )
  assert.equal(twice.split('画面中不出现任何新的文字、字幕、花字或水印').length - 1, 1)
})

test('brandMemory persists brand profile and formats director prompt context and detects stale edits', async () => {
  const empty = loadBrandMemory()
  assert.equal(empty.brand, undefined)
  const saved = saveBrandMemory({
    brand: '听松茶舍',
    slogan: '慢下来喝杯茶',
    endLine: '青芝坞 18 号',
    visualTone: '克制自然光、原木与青瓷质感',
    forbiddenClaims: '不要出现折扣价与夸张感叹号',
    defaultGrade: 'warm_film',
    defaultTransition: 'dissolve',
    defaultCaptionStyle: 'editorial',
    safeZone: true,
  })
  assert.equal(saved.brand, '听松茶舍')
  assert.equal(loadBrandMemory().defaultGrade, 'warm_film')
  const preview = brandProductionDefaults()
  assert.equal(preview.brand, '听松茶舍')
  assert.match(preview.brandDirection, /不要出现折扣价/)
  assert.doesNotMatch(preview.brandDirection, /听松茶舍|青芝坞 18 号/)
  const api = Fastify()
  registerBrandMemory(api)
  try {
    const url = '/api/brand-memory'
    const snapshot = (await api.inject({ method: 'GET', url })).json()
    const update = await api.inject({ method: 'PUT', url, payload: { brand: '新品牌', expectedUpdatedAt: snapshot.updatedAt } })
    assert.equal(update.statusCode, 200)
    assert.notEqual(update.json().updatedAt, snapshot.updatedAt)
    const stale = await api.inject({ method: 'PUT', url, payload: { brand: '旧值', expectedUpdatedAt: snapshot.updatedAt } })
    assert.equal(stale.statusCode, 409)
    assert.equal(loadBrandMemory().brand, '新品牌')
    assert.equal(preview.brand, '听松茶舍')
    assert.match(preview.brandDirection, /慢下来喝杯茶/)
  } finally {
    await api.close()
  }
})

test('media cinema post-production: 1080p canvas, xfade + color grade, and kinetic captions with safeZone', async () => {
  assert.deepEqual(canvasSize('9:16', '1080p'), { w: 1080, h: 1920 })
  assert.ok(gradeFilter('warm_film'))
  assert.equal(gradeFilter('natural'), undefined)

  // Verify xfade dissolve + warm_film color grading
  const clipA = join(tempData, 'clipA.mp4')
  const clipB = join(tempData, 'clipB.mp4')
  const joined = join(tempData, 'joined-xfade.mp4')
  execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=320x180:r=30:d=2', '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=48000:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2', clipA])
  execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=green:s=320x180:r=30:d=2', '-f', 'lavfi', '-i', 'sine=frequency=500:sample_rate=48000:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2', clipB])
  const res = await concatWithTransitions([clipA, clipB, clipA], joined, join(tempData, 'xfade-work'), { transition: 'dissolve', colorGrade: 'warm_film' })
  const outInfo = await probe(joined)
  assert.ok(Math.abs(outInfo.duration - (6 - 2 * 11 / 30)) < 0.12, `unexpected duration after two dissolves: ${outInfo.duration}`)
  assert.equal(res.starts.length, 3)

  // Verify kinetic caption style + Douyin safeZone burning
  const captioned = join(tempData, 'captioned.mp4')
  await burnCaptions(joined, captioned, '16:9', 'kinetic', [{ start: 0.3, end: 2.5, text: '一杯好茶，慢慢品' }], undefined, join(tempData, 'subs-work'), { quality: '720p', safeZone: true })
  const capInfo = await probe(captioned)
  assert.ok(Math.abs(capInfo.duration - outInfo.duration) < 0.12)
})

test('buildJianYingDraftZip creates a valid multi-track JianYing ZIP archive with media and draft JSONs', async () => {
  const relShot = 'projects/jy_demo/test-shot.mp4'
  const absShot = join(tempData, relShot)
  mkdirSync(dirname(absShot), { recursive: true })
  execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=320x180:r=30:d=1.5', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=1.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-t', '1.5', absShot])
  const project = {
    id: 'jy_demo',
    title: '茶馆成片',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    creditsSpent: 0,
    stage: 'done',
    brief: { prompt: '测试', templateId: 'tvc', ratio: '9:16', duration: 15, mode: 'review', assetIds: [], captions: true },
    storyboard: {
      title: '茶馆成片',
      templateId: 'tvc',
      by: 'rule',
      shots: [{ id: 's1', index: 0, kind: 'local_motion', duration: 1.5, description: '开场', prompt: '', caption: '你好茶馆', refAssetIds: [], status: 'done', attempts: 1, output: relShot }],
      montages: [],
    },
    log: [],
  }
  const musicDir = join(dirname(absShot), 'soundtrack')
  mkdirSync(musicDir)
  project.brief.bgmId = 'local.wav'
  project.productionScope = { projectId: 'owner', runId: 'jy_demo', assetIds: [], bgmId: 'local.wav' }
  // Only the batch snapshot exists: the library entry was deleted.
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=0.5', join(musicDir, 'local.wav')])
  project.final = 'projects/jy_demo/finals/current.mp4'
  project.verifiedFinal = project.final
  mkdirSync(dirname(join(tempData, project.final)), { recursive: true })
  copyFileSync(absShot, join(tempData, project.final))
  const endBg = join(dirname(absShot), 'assemble/endcard.mp4')
  mkdirSync(dirname(endBg))
  copyFileSync(absShot, endBg)
  project.storyboard.endCard = { enabled: true, slogan: '喝茶', brand: '茶社', subline: '', duration: 1.5, brandHoldSeconds: 0.5 }
  const { filename, zip } = await buildJianYingDraftZip(project)
  assert.match(filename, /茶馆成片.*\.zip$/)
  const archive = join(tempData, filename)
  writeFileSync(archive, await buffer(zip))
  execFileSync('unzip', ['-t', archive])
  const content = JSON.parse(execFileSync('unzip', ['-p', archive, 'VideoStudio_jy_demo/draft_content.json']))
  assert.deepEqual(content.tracks.map(track => track.type), ['video', 'text', 'audio'])
  assert.equal(content.materials.texts.length, 3)
  assert.equal(JSON.parse(content.materials.texts.at(-1).content).text, '茶社')
  assert.equal(content.tracks[1].segments.at(-1).target_timerange.duration, 500_000)
  const originalBytes = execFileSync('python3', ['-c',
    'import sys, zipfile; sys.stdout.buffer.write(zipfile.ZipFile(sys.argv[1]).read(sys.argv[2]))',
    archive, 'VideoStudio_jy_demo/成片参考.mp4'])
  assert.deepEqual(originalBytes, readFileSync(absShot))
  assert.equal(content.materials.videos.length, 2)
  const bgm = content.tracks.at(-1).segments.at(-1).target_timerange
  assert.equal(bgm.start + bgm.duration, content.duration)
  const clip = content.materials.videos[0]
  assert.equal(clip.duration * 2, content.duration)
  assert.equal(clip.width, 320)

  const elsewhere = 'projects/other/elsewhere.mp4'
  mkdirSync(dirname(join(tempData, elsewhere)), { recursive: true })
  copyFileSync(absShot, join(tempData, elsewhere))
  project.storyboard.shots[0].output = elsewhere
  await assert.rejects(buildJianYingDraftZip(project), /尚未就绪/)

})

test('revisionPlan supports 0-credit shot_reorder and post_style changes and publicProject exposes upgraded fields safely', () => {
  const project = {
    id: 'rev_upgrade',
    title: '升级改片测试',
    createdAt: '2026-11-23T00:00:00Z',
    updatedAt: '2026-11-23T00:00:00Z',
    creditsSpent: 0,
    stage: 'done',
    brief: { prompt: '测试', templateId: 'tvc', ratio: '9:16', duration: 15, mode: 'review', assetIds: [] },
    storyboard: {
      title: '升级改片测试',
      templateId: 'tvc',
      by: 'ai',
      bible: { spaceLayout: '室内', lightingLock: '暖光', subjectAnchors: ['茶壶'], soundPalette: '水声' },
      colorGrade: 'natural',
      transition: 'cut',
      captionStyle: 'cinema',
      exportQuality: '720p',
      safeZone: false,
      shots: [
        { id: 's1', index: 0, kind: 'local_motion', duration: 3, description: '门头', prompt: '', refAssetIds: [], status: 'done', attempts: 0 },
        { id: 's2', index: 1, kind: 'local_motion', duration: 3, description: '茶壶', prompt: '', refAssetIds: [], status: 'done', attempts: 0 },
      ],
      montages: [],
    },
    log: [],
    secretOperatorField: 'MUST_NEVER_LEAK',
  }
  const pricing = { videoModel: 'seedance2.0', resolution: '720p', creditsPerSecond: 6 }

  const plan = buildRevisionPlan(project, '调换第1和第2镜，全片换暖调胶片，转场改丝滑叠化，字幕换动感弹跳，导出1080p高清，开启抖音安全区', pricing)
  assert.equal(plan.estimatedCredits, 0)
  assert.ok(plan.changes.some(c => c.kind === 'shot_reorder'))
  const post = plan.changes.find(c => c.kind === 'post_style')
  assert.ok(post)
  assert.equal(post.colorGrade, 'warm_film')
  assert.equal(post.transition, 'dissolve')
  assert.equal(post.captionStyle, 'kinetic')
  assert.equal(post.exportQuality, '1080p')
  assert.equal(post.safeZone, true)

  const pub = publicProject(project)
  assert.equal(pub.storyboard.bible.lightingLock, '暖光')
  assert.deepEqual(plan.changes.find(c => c.kind === 'shot_reorder').order, ['s2', 's1'])
  assert.throws(() => buildRevisionPlan(project, '发布到小红书后再导出1080p', pricing))
  assert.equal(pub.secretOperatorField, undefined)
})
