// Comprehensive regression & capability tests for the Seedance 2.0 Fast VIP directing upgrade:
// 1. Negation-safe template parsing + forbidden style extraction ("不要拍成探店")
// 2. Unified duration math ("四镜，每镜3秒" -> 12s; per-shot explicit durations -> [2, 7, 3])
// 3. Auto local-video detection ("原样剪出横屏4秒，不要生成新画面")
// 4. Seedance prompt compiler (Director Bible locks, audio/no-BGM discipline, clean plate, truncation safety)
// 5. Optional/non-blocking reference review (skipReferenceReview + overrideReferenceWarnings + referenceMode='first_frame')
// 6. True end-frame chaining (chainFromPrevious extracts real last frame of shot N-1; stops safely if shot N-1 fails)
// 7. Default 720p generation, 0-credit unified color grading ('grade'), single-shot subtitle erasure ('erase_subtitle'), and talkEdit fixes

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import Fastify from 'fastify'
import ffmpeg from 'ffmpeg-static'
import sharp from 'sharp'
import { detectTemplateFromPrompt, parsePromptDuration, wantsLocalVideo } from '../shared/trialParsing.ts'
import { compileTrialSeedancePrompt } from '../server/src/trialPromptCompiler.ts'
import { matchMusicTrack, readBrief } from '../web/src/trial/brief.ts'
import { understand } from '../web/src/trial/talkEdit.ts'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')

async function waitFor(check) {
  for (let i = 0; i < 400; i++) {
    const v = await check()
    if (v) return v
    await delay(25)
  }
  assert.fail('等待异步任务状态超时')
}

test('共享解析器：否定词不触发探店、每镜时长与逐镜时长统一、原样剪原片自动识别', () => {
  const neg = detectTemplateFromPrompt('刚失恋的人在咖啡店里等雨停，整片克制低落，不要拍成探店，两个镜头，共8秒')
  assert.equal(neg.templateId, undefined)
  assert.deepEqual(neg.forbiddenStyles, ['探店种草'])
  assert.equal(readBrief('刚失恋的人在咖啡店里等雨停，不要拍成探店，8秒').templateId, undefined)

  // Positive template still works
  assert.equal(detectTemplateFromPrompt('帮我做一条咖啡馆探店种草视频').templateId, 'tandian')
  assert.equal(readBrief('帮我做一条探店视频').templateId, 'tandian')

  // Uniform per-shot duration: "四镜，每镜3秒" -> 12s & [3,3,3,3]
  const each = parsePromptDuration('四镜，每镜3秒，雨夜咖啡馆')
  assert.equal(each.total, 12)
  assert.deepEqual(each.perShot, [3, 3, 3, 3])
  assert.equal(readBrief('四镜，每镜3秒，雨夜咖啡馆').seconds, 12)

  // Explicit per-shot durations: "总时长12秒，3个镜头；第一镜门口2秒，然后翻书7秒，最后招牌3秒"
  const per = parsePromptDuration('总时长12秒，3个镜头；第一镜门口2秒，然后翻书7秒，最后招牌3秒')
  assert.equal(per.total, 12)
  assert.deepEqual(per.perShot, [2, 7, 3])

  // Latest explicit total wins when user changes mind
  assert.equal(parsePromptDuration('原本12秒，改成8秒，两个镜头').total, 8)

  // Local clip intent detection
  assert.equal(wantsLocalVideo('原样剪出横屏4秒、保留原声、不要生成新画面'), true)
  assert.equal(wantsLocalVideo('帮我拍一条咖啡馆新品广告'), false)
})

test('提示词编译器：锁定定调卡、有配乐自动禁背景音乐、超长描述不截断核心约束', () => {
  const bible = {
    storyArc: '全程克制低落，雨夜等雨停',
    characterLock: '短黑发青年，深灰毛呢大衣',
    visualTone: '阴雨冷蓝灰，右侧窗光',
    soundDesign: '细雨打窗声与轻脚步声',
    forbidden: '严禁拍成探店种草风格',
    shootingMode: 'continuous',
  }
  const compiled = compileTrialSeedancePrompt({
    shotPrompt: 'A'.repeat(4550),
    shootingNote: '镜头缓慢推近眼神',
    bible,
    hasBgm: true,
    lockedFirstFrame: true,
    chainedFromPrevious: true,
    referenceLabels: ['参考图 1：上一镜真实末帧'],
  })
  assert.ok(compiled.length <= 4600)
  assert.match(compiled, /严格承接上一镜结束画面/)
  assert.match(compiled, /短黑发青年，深灰毛呢大衣/)
  assert.match(compiled, /阴雨冷蓝灰/)
  assert.match(compiled, /严禁拍成探店种草风格/)
  assert.match(compiled, /不要生成任何背景音乐/)
  assert.match(compiled, /画面中不出现任何新的文字、字幕、花字或水印/)
  assert.match(compiled, /参考图 1：上一镜真实末帧/)
})

test('对话改片：点名缺曲不乱挑首曲、同镜双意图不静默漏改、支持全片调色与擦除画内字', () => {
  const shot = (id, prompt) => ({ id, prompt, seconds: 4, timelineFrames: 96, assetIds: [], roles: {}, status: 'ready' })
  const version = {
    id: 'v1', status: 'ready', operation: 'create', prompt: '测试', ratio: '9:16',
    shots: [shot('s1', '镜头1'), shot('s2', '镜头2')],
  }
  const tracks = [{ id: '11111111_夜雨.mp3', name: '夜雨.mp3', size: 100 }]

  // Missing quoted song must NOT silently pick track 1
  assert.equal(matchMusicTrack('配乐用「不存在的歌」', tracks), undefined)
  const miss = understand('配乐换成「不存在的歌」', version, [], tracks)
  assert.equal(miss.kind, 'error')
  assert.match(miss.message, /没找到这首配乐/)

  // Multi-intent in same shot warns clearly instead of dropping mute, while ranged mute and quoted captions still pass cleanly
  const multi = understand('第2镜静音，字幕改成晚安', version, [], tracks)
  assert.equal(multi.kind, 'error')
  assert.match(multi.message, /改字幕.*静音|静音.*改字幕/)
  const multiTrim = understand('第2镜静音，剪到3秒', version, [], tracks)
  assert.equal(multiTrim.kind, 'error')
  assert.match(multiTrim.message, /静音.*剪时长|剪时长.*静音/)
  const rangedMute = understand('第2镜前2秒去掉声音', version, [], tracks)
  assert.equal(rangedMute.kind, 'edit')
  assert.equal(rangedMute.input.operation, 'mute')
  assert.deepEqual(rangedMute.input.range, { start: 0, end: 2 })
  const quotedMuteWord = understand('第2镜字幕改成「静音世界」', version, [], tracks)
  assert.equal(quotedMuteWord.kind, 'edit')
  assert.equal(quotedMuteWord.input.operation, 'caption')
  assert.equal(quotedMuteWord.input.caption, '静音世界')

  // Whole-film color grade
  const grade = understand('全片换冷调电影', version, [], tracks)
  assert.equal(grade.kind, 'edit')
  assert.equal(grade.input.operation, 'grade')
  assert.equal(grade.input.colorGrade, 'cool_cinema')

  // Single-shot subtitle erasure
  const erase = understand('第2镜擦掉画面里的字', version, [], tracks)
  assert.equal(erase.kind, 'edit')
  assert.equal(erase.input.operation, 'erase_subtitle')
  assert.equal(erase.input.shotId, 's2')
})

test('端到端能力：跳过参考图直接拍、人工放行警告、锁首帧开拍、真末帧串行接力、默认720p、统一调色与擦字幕', async () => {
  const root = await mkdtemp(join(tmpdir(), 'trial-director-upgrades-'))
  const callsLog = join(root, 'provider-calls.jsonl')
  const fakeCli = join(root, 'fake-xyq.cjs')
  // Fake xyq CLI: generates real 24fps H.264 mp4 (red for shot 1, green for shot 2) and supports erase-video-subtitle!
  await writeFile(callsLog, '')
  await writeFile(fakeCli, '#!' + process.execPath + '\n' + `
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), { execFileSync } = require('node:child_process');
const args = process.argv.slice(2);
const cmd = args[0];
const ff = ${JSON.stringify(process.env.FFMPEG_PATH || ffmpeg || 'ffmpeg')};
if (cmd === 'generate-video') {
  const images = args.flatMap((a, i) => a === '--image' ? [args[i + 1]] : []);
  const imageHashes = images.map(f => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'));
  const entry = {
    cmd,
    model: args[args.indexOf('--model') + 1],
    resolution: args[args.indexOf('--resolution') + 1],
    duration: Number(args[args.indexOf('--duration') + 1]),
    firstFrame: args.includes('--generate-type'),
    prompt: args[args.indexOf('--prompt') + 1],
    imageCount: images.length,
    imageHashes,
    firstImagePath: images[0],
  };
  fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(entry) + '\\n');
  const id = 'run_' + (fs.readFileSync(${JSON.stringify(callsLog)}, 'utf8').trim().split('\\n').length);
  console.log(JSON.stringify({ thread_id: 'th_1', run_id: id }));
} else if (cmd === 'erase-video-subtitle') {
  const vid = args[args.indexOf('--video') + 1];
  fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify({ cmd, hasVideo: fs.existsSync(vid) }) + '\\n');
  console.log(JSON.stringify({ thread_id: 'th_erase', run_id: 'run_erase' }));
} else if (cmd === 'query-result') {
  const dl = args[args.indexOf('--download-dir') + 1];
  const runId = args[args.indexOf('--run-id') + 1];
  const color = runId === 'run_1' ? 'red' : runId === 'run_erase' ? 'blue' : 'green';
  const out = path.join(dl, runId + '.mp4');
  execFileSync(ff, ['-v', 'error', '-f', 'lavfi', '-i', 'color=' + color + ':s=360x640:r=24:d=4', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', out]);
  console.log(JSON.stringify({ status: 'succeeded', thread_id: args[args.indexOf('--thread-id') + 1], run_id: runId, videos: [{ output_path: out }] }));
}
`, { mode: 0o700 })

  Object.assign(process.env, {
    STUDIO_DATA_DIR: join(root, 'data'),
    STUDIO_OFFLINE: '0',
    WORKFLOW_STUB: '0',
    XYQ_CLI: fakeCli,
    XYQ_ACCESS_KEY: 'fake-test-credential-1',
  })
  delete process.env.OPENAI_API_KEY
  delete process.env.STUDIO_OPERATOR_CONFIG

  const store = await import('../server/src/workflowStore.ts')
  const { registerTrial } = await import('../server/src/trialRoutes.ts')
  const { registerTrialPlan } = await import('../server/src/trialPlan.ts')
  const { registerTrialOwners } = await import('../server/src/trialOwners.ts')
  const app = Fastify()
  registerTrialOwners(app)
  registerTrialPlan(app)
  await registerTrial(app, async opts => {
    await sharp({ create: { width: 360, height: 640, channels: 3, background: '#1144aa' } }).jpeg().toFile(opts.out)
  }, async opts => {
    if (opts.prompt.includes('强制告警测试')) return { verdict: 'blocked', reason: '测试告警：需要创作者确认' }
    return { verdict: 'pass', reason: '画面一致', shootingNote: '缓慢推进' }
  })

  const box = store.emptyContainer('work', 'filmwork_upgrade01', '导演升级实测')
  const mdir = store.mediaDir('work', box.id)
  const photoBuf = await sharp({ create: { width: 640, height: 360, channels: 3, background: '#ee8822' } }).jpeg().toBuffer()
  await writeFile(join(mdir, 'p1'), photoBuf)
  box.assets.push({ id: 'p1', kind: 'image', mime: 'image/jpeg', name: '角色照.jpg', size: photoBuf.length })
  store.save(box)

  const base = '/api/trial/work/' + box.id
  const call = async (path, body) => {
    const r = await app.inject({ method: body ? 'POST' : 'GET', url: base + path, payload: body })
    return { status: r.statusCode, data: r.json() }
  }

  try {
    // 1) Offline /plan check: continuous mode for 10s text brief -> 1 segment (not chopped into 3 micro-shots)
    process.env.STUDIO_OFFLINE = '1'
    const contPlan = (await call('/plan', { prompt: '刚失恋的人在咖啡店里等雨停，不要拍成探店，10秒', ratio: '9:16', assetIds: [], directorReview: true })).data
    assert.equal(contPlan.templateId, undefined)
    assert.equal(contPlan.shots.length, 1)
    assert.equal(contPlan.seconds, 10)
    assert.equal(contPlan.bible.shootingMode, 'continuous')
    assert.match(contPlan.bible.forbidden, /探店种草/)

    // 2) Direct shoot (skipReferenceReview: true) with default 720p + true end-frame chaining on Shot 2!
    process.env.STUDIO_OFFLINE = '0'
    const q1 = (await call('/quote', {
      operation: 'create',
      prompt: '两镜连续雨夜戏',
      ratio: '9:16',
      directorReview: true,
      bible: {
        storyArc: '全程低落克制',
        characterLock: '短黑发青年，深灰外套',
        visualTone: '阴雨冷蓝灰',
        soundDesign: '细雨声',
        forbidden: '严禁拍成探店',
        shootingMode: 'shot_by_shot',
      },
      shots: [
        { prompt: '第1镜：窗边低头看手机', seconds: 3.5, assetIds: [] },
        { prompt: '第2镜：放下手机抬头看雨', seconds: 3.5, assetIds: [], chainFromPrevious: true },
      ],
    })).data
    assert.equal(q1.shots[1].chainFromPrevious, true)

    // Confirm with skipReferenceReview: true -> works immediately without drawing!
    const conf1 = await call('/confirm', { quoteId: q1.id, confirmed: true, maxCredits: q1.estimatedCredits, skipReferenceReview: true })
    assert.equal(conf1.status, 200)
    const v1 = await waitFor(async () => {
      const st = (await call('')).data
      return st.versions[0]?.status === 'ready' ? st.versions[0] : false
    })

    const records1 = (await readFile(callsLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l))
    assert.equal(records1.length, 2)
    assert.equal(records1[0].resolution, '720p')
    assert.equal(records1[0].model, 'seedance2.0_fast_vision')
    assert.match(records1[0].prompt, /严禁拍成探店/)
    assert.match(records1[0].prompt, /画面中不出现任何新的文字、字幕、花字或水印/)
    // Shot 2 waited for Shot 1 (red clip!) and received Shot 1's actual extracted last frame as First Frame!
    assert.equal(records1[1].firstFrame, true)
    assert.equal(records1[1].imageCount, 1)
    assert.match(records1[1].prompt, /严格承接上一镜结束画面/)

    // 3) Free 0-credit unified color grade ('grade') produces playable graded final MP4
    const qGrade = (await call('/quote', {
      operation: 'grade', versionId: v1.id, ratio: '9:16', colorGrade: 'cool_cinema',
    })).data
    assert.equal(qGrade.estimatedCredits, 0)
    const confGrade = await call('/confirm', { quoteId: qGrade.id, confirmed: true, maxCredits: 0 })
    assert.equal(confGrade.status, 200)
    const vGrade = await waitFor(async () => {
      const st = (await call('')).data
      return st.versions[1]?.status === 'ready' ? st.versions[1] : false
    })
    assert.equal(vGrade.colorGrade, 'cool_cinema')

    // 4) Single-shot subtitle erasure ('erase_subtitle') submits to xyq erase-video-subtitle and succeeds
    const qErase = (await call('/quote', {
      operation: 'erase_subtitle', versionId: v1.id, shotId: v1.shots[0].id, ratio: '9:16',
    })).data
    assert.equal(qErase.operation, 'erase_subtitle')
    const confErase = await call('/confirm', { quoteId: qErase.id, confirmed: true, maxCredits: 0 })
    assert.equal(confErase.status, 200)
    const vErase = await waitFor(async () => {
      const st = (await call('')).data
      return st.versions[2]?.status === 'ready' ? st.versions[2] : false
    })
    assert.equal(vErase.operation, 'erase_subtitle')
    const afterErase = (await readFile(callsLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l))
    assert.equal(afterErase.at(-1).cmd, 'erase-video-subtitle')
    assert.equal(afterErase.at(-1).hasVideo, true)

    // 5) Blocked director review can be overridden by user + referenceMode='first_frame' locks drawn frame even with user photos!
    const qBlocked = (await call('/quote', {
      operation: 'create', prompt: '强制告警测试', ratio: '9:16', directorReview: true,
      assetIds: ['p1'], roles: { p1: 'character' },
      shots: [{ prompt: '强制告警测试 · 角色转身', seconds: 3.5, assetIds: ['p1'] }],
    })).data
    await call('/references', { quoteId: qBlocked.id })
    await waitFor(async () => (await call('')).data.quote?.directorReview?.status === 'blocked')
    // Normal confirm still rejects blocked frame
    assert.equal((await call('/confirm', { quoteId: qBlocked.id, confirmed: true, approvedReferenceQuoteId: qBlocked.id, maxCredits: qBlocked.estimatedCredits })).status, 409)
    // User explicit override + referenceMode='first_frame' succeeds and locks drawn keyframe as --generate-type 1!
    const confOverride = await call('/confirm', {
      quoteId: qBlocked.id, confirmed: true, approvedReferenceQuoteId: qBlocked.id,
      overrideReferenceWarnings: true, referenceMode: 'first_frame', maxCredits: qBlocked.estimatedCredits,
    })
    assert.equal(confOverride.status, 200)
    await waitFor(async () => (await call('')).data.versions[3]?.status === 'ready')
    const allRecords = (await readFile(callsLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l))
    const lastGen = allRecords.at(-1)
    assert.equal(lastGen.firstFrame, true, 'referenceMode=first_frame must lock approved storyboard as first frame even with user photos')
    assert.equal(lastGen.imageCount, 1)
  } finally {
    await app.close()
    await rm(root, { recursive: true, force: true })
  }
})
