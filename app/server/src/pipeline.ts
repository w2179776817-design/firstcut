// 流水线：把一个创作项目从"一句话"推进到成片。
// 每一步都把进度写进 project.json；服务器重启后会从中断的地方继续（已提交的小云雀任务只查询，绝不重提）。

import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import sharp from 'sharp'
import { dataPath, DATA_DIR, dirs, loadSettings } from './config.js'
import { aiShotCredits, coverageReport, ensureCoverage, shotCoverageAssetId } from './coverage.js'
import { analyzeAssets, buildStoryboard, makeConcepts } from './director.js'
import { assemble, burnCaptions, canvasSize, endCardBackground, flashMontage, gridMontage, gridPages, motionClip, normalizeClip, probe, type CaptionEvent, type EndCardText, type MotionDir } from './media.js'
import { getProject, listProjects, logLine, updateProject } from './store.js'
import { getTemplate } from './templates.js'
import type { Asset, EndCard, MontageBlock, Project, ProviderState, Ratio, Shot, XyqJob } from './types.js'
import * as xyq from './xyq.js'
import { drawKeyframe, keyframePrompt } from './imagegen.js'
import { confirmRevision as reserveRevision, recoverRevision as recoverReservedRevision, requireIdleRevision, resumeRevision } from './revisionExecution.js'
import type { RevisionPlan } from './revisionTypes.js'
import { revisionSnapshot } from './revisionPlan.js'
import { orderedStoryboardParts, transitionTimeline, visibleEndCard } from './storyboardTimeline.js'
import { firstFramePrompt } from './promptCompiler.js'
import { providerReceipt, shotRecovery } from './shotRecovery.js'
import { inspectProductionDelivery, isLocalShot, publishedProductionFinal, usableProjectVideo } from './productionDelivery.js'

import { productionAsset, productionModeMatches, productionMusic, projectAssets, requireProduction, saveAnalysis } from './projectAssets.js'
import { isOffline } from './workAssistant.js'
import { withVideoProvider } from './workerSlots.js'

const running = new Set<string>()
const advanceRequested = new Set<string>()
const projectDir = (id: string) => join(dirs.projects, id)
const rel = (abs: string) => relative(DATA_DIR, abs)

/** 推进项目到下一个需要用户确认的关卡（或直到完成） */
export function advance(id: string) {
  if (running.has(id)) {
    advanceRequested.add(id)
    return
  }
  running.add(id)
  step(id)
    .catch(async (e) => {
      await updateProject(id, (p) => {
        p.stage = 'error'
        p.error = String(e?.message ?? e).slice(0, 2000)
        p.activity = undefined
        logLine(p, `出错：${p.error}`)
      }).catch(() => undefined)
    })
    .finally(() => {
      running.delete(id)
      // A confirmed transition may have arrived while this step was returning.
      if (advanceRequested.delete(id)) advance(id)
    })
}

function commitConcept(p: Project, conceptId: string) {
  if (p.stage !== 'concepts') throw new Error('现在不能选创意')
  if (!p.concepts?.some(c => c.id === conceptId)) throw new Error('没有这个创意')
  p.conceptId = conceptId
  p.stage = 'storyboarding'
  p.activity = 'AI 导演正在画分镜'
}

async function step(id: string) {
  for (;;) {
    const p = await getProject(id)
    if (!p || (p.productionScope && !productionModeMatches(p))) return
    requireProduction(p)
    const auto = p.brief.mode === 'auto'
    switch (p.stage) {
      case 'created':
      case 'analyzing':
        await doAnalyze(p)
        continue
      case 'concepts': {
        if (!p.conceptId && !(auto && p.concepts?.length)) return
        const next = await updateProject(id, q => {
          if (q.stage !== 'concepts') return
          const selected = q.conceptId ?? (q.brief.mode === 'auto' ? q.concepts?.[0]?.id : undefined)
          if (selected) commitConcept(q, selected)
        }, true)
        if (next.stage === 'concepts') return
        continue
      }
      case 'storyboarding':
        await doStoryboard(p)
        if (!auto) return // 等用户确认分镜
        await updateProject(id, (q) => void (q.stage = 'generating'))
        continue
      case 'storyboard':
        return // 等用户确认分镜
      case 'generating': {
        await doGenerate(id)
        const next = await updateProject(id, q => {
          const delivery = inspectProductionDelivery(q)
          q.stage = auto && !q.repairLocal && delivery.ready ? 'assembling' : 'review_shots'
          q.activity = delivery.ready ? undefined : '有镜头或素材需要处理，请在镜头检查页查看恢复方式'
          delete q.rerollShotId
          delete q.recoverShotId
          delete q.repairLocal
        })
        if (next.stage !== 'assembling') return
        continue
      }
      case 'review_shots':
        return // 等用户看镜头
      case 'assembling':
        await doAssemble(id)
        continue
      case 'done':
      case 'error':
        return
    }
  }
}

// ---------- 1. 看素材 + 出创意 ----------

async function doAnalyze(p: Project) {
  await updateProject(p.id, (q) => {
    q.stage = 'analyzing'
    q.activity = '正在准备已确认的图片与视频文件信息'
  }, !isOffline())
  const assets = projectAssets(p)
  // Video metadata is supplied to the director; no video frames or audio leave the server.
  const todo = assets.filter((a) => a.kind === 'image' && (!a.analysis || a.analysis.by === 'rule'))
  if (todo.length) {
    const result = await analyzeAssets(todo)
    for (const a of todo) {
      const an = result.get(a.id)
      if (an) {
        a.analysis = an
        saveAnalysis(p, a)
      }
    }
  }
  await updateProject(p.id, (q) => void (q.activity = 'AI 导演正在想创意'))
  const concepts = await makeConcepts(p.brief, projectAssets(p))
  await updateProject(p.id, (q) => {
    q.concepts = concepts
    q.stage = 'concepts'
    q.activity = undefined
    logLine(q, `想好了 ${concepts.length} 个创意方向`)
  })
}

// ---------- 2. 出分镜 + 对账 ----------

async function doStoryboard(p: Project) {
  await updateProject(p.id, (q) => void (q.activity = 'AI 导演正在画分镜'), !isOffline())
  const assets = projectAssets(p)
  const concept = p.concepts!.find((c) => c.id === p.conceptId)!
  const sb = await buildStoryboard(p.brief, concept, assets)
  const added = ensureCoverage(sb, assets, getTemplate(sb.templateId))
  await updateProject(p.id, (q) => {
    q.storyboard = sb
    q.coverage = coverageReport(sb, assets)
    q.stage = 'storyboard'
    q.activity = undefined
    q.title = sb.title
    logLine(q, `分镜完成：${sb.shots.length} 个镜头${added.length ? `，对账时补进了 ${added.length} 个漏掉的素材` : ''}`)
  })
}

// ---------- 3. 生成镜头 ----------

/** 给小云雀用的参考图：长边 2048（上传更快更稳）；首帧图会先裁成成片画幅 */
async function refImage(a: Asset, ratio?: Ratio): Promise<string> {
  if (a.kind !== 'image') throw new Error('视频原片仅用于本地剪辑')
  const base = dataPath(a.file)
  const out = join(dirname(base), ratio ? `frame_${ratio.replace(':', 'x')}.jpg` : 'ref.jpg')
  if (existsSync(out)) {
    if (!lstatSync(out).isFile() || realpathSync(out) !== join(realpathSync(dirname(base)), basename(out)))
      throw new Error('参考图文件无效')
    return out
  }
  const temp = out + '.' + randomUUID()
  const image = sharp(base)
  if (ratio) {
    const { w, h } = canvasSize(ratio)
    const scale = 2048 / Math.max(w, h)
    image.resize(Math.round(w * scale), Math.round(h * scale), { fit: 'cover', position: sharp.strategy.attention })
  } else image.resize(2048, 2048, { fit: 'inside', withoutEnlargement: true })
  try {
    await image.jpeg({ quality: ratio ? 92 : 90 }).toFile(temp)
    renameSync(temp, out)
  } finally { rmSync(temp, { force: true }) }
  return out
}

/** 给"全新画面"镜头画分镜图（不传 shotIds 就画所有还没有图的） */
export async function drawKeyframes(id: string, shotIds?: string[]) {
  const queue: Shot[] = []
  const jobId = randomUUID()
  const p = await editProject(id, q => {
    requireProduction(q)
    if (!q.storyboard || q.stage !== 'storyboard') throw new Error('只有在确认分镜之前可以画分镜图')
    if (shotIds !== undefined && (!Array.isArray(shotIds) || !shotIds.length || !shotIds.every(id => q.storyboard!.shots.some(s => s.id === id))))
      throw new Error('请明确选择本批次的分镜')
    for (const shot of q.storyboard.shots) {
      if (shot.kind !== 'ai_reference' || shot.keyframeStatus === 'running' || !(shotIds ? shotIds.includes(shot.id) : !shot.keyframe)) continue
      shot.keyframeStatus = 'running'
      shot.keyframeJobId = jobId
      shot.keyframeError = undefined
      queue.push(shot)
    }
    if (!queue.length) throw new Error('没有待绘制的分镜图')
  })
  const pending = (project: Project | undefined, shotId: string) => project?.storyboard?.shots.find(
    s => s.id === shotId && s.keyframeJobId === jobId && s.keyframeStatus === 'running',
  )
  const one = async (s: Shot) => {
    if (!pending(await getProject(id), s.id)) return
    const dir = join(projectDir(id), 'keyframes')
    const out = join(dir, `${s.id}_${jobId}.jpg`)
    let failure: string | undefined
    try {
      mkdirSync(dir, { recursive: true })
      const refs: string[] = []
      for (const rid of s.refAssetIds) {
        const a = productionAsset(p, rid)
        if (a) refs.push(await refImage(a))
      }
      if (!pending(await getProject(id), s.id)) return
      await drawKeyframe({ prompt: keyframePrompt(s.description, s.prompt, refs.length), refs, ratio: p.brief.ratio, out })
    } catch (e) {
      failure = (e instanceof Error ? e.message : String(e)).slice(0, 400) || '分镜预览图生成失败。'
    }
    let published = false
    try {
      if (!pending(await getProject(id), s.id)) return
      const latest = await updateProject(id, q => {
        const shot = pending(q, s.id)
        if (!shot) return
        delete shot.keyframeJobId
        shot.keyframeError = failure
        shot.keyframeStatus = failure ? 'failed' : 'done'
        if (failure) return
        shot.keyframe = rel(out)
        logLine(q, `镜头${shot.index + 1} 分镜图画好了`)
      })
      published = latest.storyboard?.shots.some(shot => shot.id === s.id && shot.keyframe === rel(out)) ?? false
    } finally {
      if (!published) rmSync(out, { force: true })
    }
  }
  // Keep the remaining workers alive if a local write or cleanup fails.
  const workers = Math.min(3, queue.length)
  for (let worker = 0; worker < workers; worker++) {
    void (async () => {
      for (let s = queue.shift(); s; s = queue.shift()) {
        await one(s).catch(() => console.error('分镜预览图后台处理失败。'))
      }
    })()
  }
}

export async function dropKeyframe(id: string, shotId: string) {
  await editProject(id, p => {
    if (!p.storyboard) throw new Error('还没有分镜')
    const s = p.storyboard.shots.find(shot => shot.id === shotId)
    if (!s) return
    if (s.keyframeStatus === 'running') throw new Error('请等待分镜图绘制完成')
    s.keyframe = undefined
    s.keyframeStatus = undefined
    s.keyframeError = undefined
  })
}

async function doGenerate(id: string) {
  const p = (await getProject(id))!
  if (!p.recoverShotId && !inspectProductionDelivery(p).assets) return
  const settings = loadSettings()
  await updateProject(id, (q) => void (q.activity = p.repairLocal ? '正在补做本地素材' : '正在生成镜头'))

  const targetId = p.recoverShotId ?? p.rerollShotId
  const shots = p.storyboard!.shots.filter(s => s.status !== 'done' && (!targetId || s.id === targetId))
  const montages = targetId ? [] : p.storyboard!.montages.filter((m) => m.status !== 'done')
  const ai = p.repairLocal ? [] : shots.filter((s) => s.kind.startsWith('ai_'))
  const local = shots.filter(isLocalShot)

  // 本地镜头和快闪/拼图不花钱，和 AI 镜头同时做
  const localWork = (async () => {
    for (const s of local) await runLocalShot(id, s.id)
    for (const m of montages) await runMontage(id, m.id)
  })()

  // AI 镜头按并发数同时生成
  const queue = [...ai]
  const workers = Array.from({ length: Math.min(queue.length, isOffline() ? 1 : settings.xyq.concurrency) }, async () => {
    for (let s = queue.shift(); s; s = queue.shift()) await runAiShot(id, s.id, undefined, p.recoverShotId === s.id)
  })
  const results = await Promise.allSettled([localWork, ...workers])
  const failed = results.find(result => result.status === 'rejected')
  if (failed) throw failed.reason
  await updateProject(id, (q) => void (q.activity = undefined))
}

// Revisions render into a separate directory and persist their jobs on private
// working shots. The currently playable cut remains intact until publication.
function shotRenderer(id: string, shotId: string, revisionId?: string) {
  function read(p: Project): Shot {
    const targets = revisionId ? p.revisionWork?.shots : p.storyboard?.shots
    if (revisionId && (p.revision?.id !== revisionId || p.revision.status !== 'running'))
      throw new Error('此改片任务已结束')
    const shot = targets?.find(s => s.id === shotId)
    if (!shot) throw new Error('找不到需要生成的镜头')
    return shot
  }
  const update = (fn: (s: Shot, p: Project) => void, durable = false) => updateProject(id, p => fn(read(p), p), durable)
  const fail = (error: string, providerState?: ProviderState) => update((s, p) => {
    s.status = 'failed'
    s.error = error
    if (providerState) s.providerState = providerState
    logLine(p, `镜头${s.index + 1} 失败：${error.slice(0, 200)}`)
  }, Boolean(providerState))
  const root = revisionId ? join(projectDir(id), 'revisions', revisionId) : projectDir(id)
  return {read, update, fail, outDir: join(root, 'shots', shotId)}
}

function runAiShot(id: string, shotId: string, revisionId?: string, retrieveOnly = false) {
  const run = () => processAiShot(id, shotId, revisionId, retrieveOnly)
  return isOffline() ? run() : withVideoProvider(run)
}

async function processAiShot(id: string, shotId: string, revisionId?: string, retrieveOnly = false) {
  const target = shotRenderer(id, shotId, revisionId)
  const p = (await getProject(id))!
  requireProduction(p)
  const shot = target.read(p)
  // Revisions and separately requested rerolls have their own pricing decisions.
  const settings = revisionId ? p.revisionWork!.xyq
    : (!p.rerollShotId && p.approvedStoryboardSettings) || loadSettings().xyq
  const {outDir} = target
  mkdirSync(outDir, { recursive: true })
  if (shot.providerState === 'terminal') return
  const existing = providerReceipt(shot.job)
  if (existing) return retrieveAiShot(p, target, existing)
  if (retrieveOnly || shotRecovery(shot) === 'verify') {
    return target.fail('不确定是否已提交，请先到小云雀核对原任务。', 'unknown')
  }
  if (revisionId && !inspectProductionDelivery(p).assets)
    return target.fail('本批确认的素材文件缺失，请先恢复原素材。', 'not_submitted')
  const images: string[] = []
  let lastFrame: string | undefined
  try {
    // 分镜预览图仅供审阅。供应商素材限于本批明确确认的输入。
    if (shot.kind === 'ai_first_frame') {
      if (!shot.frameAssetId) throw new Error('找不到首帧素材')
      images.push(await refImage(productionAsset(p, shot.frameAssetId), p.brief.ratio))
      if (shot.endFrameAssetId && shot.endFrameAssetId !== shot.frameAssetId) {
        const asset = productionAsset(p, shot.endFrameAssetId)
        if (asset.kind !== 'image') throw new Error('尾帧只能选择本批已确认的图片')
        lastFrame = await refImage(asset, p.brief.ratio)
      }
    } else {
      for (const rid of shot.refAssetIds) images.push(await refImage(productionAsset(p, rid)))
    }
    if (isOffline()) {
      const first = images[0] || join(outDir, 'offline-preview.jpg')
      if (!images.length) await sharp({ create: { width: 640, height: 480, channels: 3, background: '#546070' } }).jpeg().toFile(first)
      const output = join(outDir, 'shot.mp4')
      await motionClip(first, output, p.brief.ratio, shot.duration, 'in', p.storyboard?.exportQuality)
      await target.update((s, q) => {
        s.status = 'done'
        s.output = rel(output)
        s.error = undefined
        logLine(q, '已在本地模拟生成镜头 ' + (s.index + 1) + '，没有供应商调用或积分消耗。')
      })
      return
    }
  } catch (error) {
    return target.fail(String((error as Error).message).slice(0, 600), 'not_submitted')
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    // Flush the intent before the first instruction that can create a billed order.
    await target.update(s => {
      s.status = 'submitting'
      s.providerState = 'intent'
      s.error = undefined
    }, true)
    let job: XyqJob
    try {
      const receipt = await xyq.submitVideo({ model: settings.videoModel, prompt: shot.prompt, images, lastFrame,
        duration: shot.duration, ratio: p.brief.ratio, resolution: settings.resolution, firstFrame: shot.kind === 'ai_first_frame' })
      job = { ...receipt, submittedAt: new Date().toISOString() }
    } catch (error) {
      if (error instanceof xyq.NotSubmittedError) {
        await target.fail('供应商明确未提交本次任务，可安全重试。', 'not_submitted')
        if (attempt === 0) {
          await new Promise(resolve => setTimeout(resolve, 5000))
          continue
        }
        return
      }
      if (error instanceof xyq.RejectedError) return target.fail('小云雀拒绝了这次请求（没有生成，也没有扣费）。', 'not_submitted')
      return target.fail('提交结果不确定，请先到小云雀核对原任务。', 'unknown')
    }
    await target.update((s, q) => {
      s.job = job
      s.status = 'running'
      s.providerState = 'accepted'
      s.attempts += 1
      const cost = aiShotCredits(shot.duration, settings.creditsPerSecond)
      q.creditsSpent += cost
      logLine(q, `镜头${s.index + 1} 已提交小云雀（约 ${cost} 积分）`)
    }, true)
    return retrieveAiShot(p, target, job)
  }
}

async function retrieveAiShot(p: Project, target: ReturnType<typeof shotRenderer>, job: XyqJob) {
  const download = join(target.outDir, 'provider')
  const out = join(target.outDir, 'shot.mp4')
  const staged = join(target.outDir, `${randomUUID()}.mp4`)
  let message = '暂时无法查询或取回视频，可继续查询原任务。'
  await target.update(s => {
    s.status = 'running'
    s.providerState = 'accepted'
    s.error = undefined
  })
  try {
    mkdirSync(download, { recursive: true })
    // Only a receipt read from the original project can enter this path.
    const deadline = performance.now() + 20 * 60_000
    for (let remaining = deadline - performance.now(); remaining > 0; remaining = deadline - performance.now()) {
      const result = await xyq.query(job.threadId, job.runId, download, Math.min(3 * 60_000, Math.ceil(remaining)))
      if (result.status === 'running' && !result.error) {
        await new Promise(resolve => setTimeout(resolve, Math.max(0, Math.min(10_000, deadline - performance.now()))))
        continue
      }
      if (result.status === 'failed' || result.status === 'canceled') {
        return target.fail(result.status === 'failed' ? '供应商确认原任务处理失败。' : '供应商确认原任务已取消。', 'terminal')
      }
      if (result.status !== 'succeeded' || !result.videos.length) break
      const source = realpathSync(result.videos[0])
      if (!source.startsWith(realpathSync(download) + sep) || !lstatSync(source).isFile()) break
      await normalizeClip(source, staged, p.brief.ratio, { quality: p.storyboard?.exportQuality })
      renameSync(staged, out)
      await target.update((s, q) => {
        s.status = 'done'
        s.output = rel(out)
        s.error = undefined
        logLine(q, `镜头${s.index + 1} 生成完成`)
      })
      return
    }
  } catch {
    message = '已保留原任务，暂时无法取回视频，可继续查询。'
  } finally {
    rmSync(staged, { force: true })
  }
  await target.fail(message, 'accepted')
}

const MOVES: MotionDir[] = ['in', 'out', 'left', 'right', 'up']

async function runLocalShot(id: string, shotId: string, revisionId?: string) {
  const target = shotRenderer(id, shotId, revisionId)
  const p = (await getProject(id))!
  const shot = target.read(p)
  const {outDir} = target
  mkdirSync(outDir, { recursive: true })
  const out = join(outDir, 'shot.mp4')
  try {
    if (shot.kind === 'local_motion') {
      const a = productionAsset(p, shot.frameAssetId!)
      if (!a) throw new Error('找不到素材')
      await motionClip(dataPath(a.file), out, p.brief.ratio, shot.duration, shot.cameraMotion ?? MOVES[shot.index % MOVES.length], p.storyboard?.exportQuality)
    } else if (shot.kind === 'source_video') {
      const a = productionAsset(p, shot.source!.assetId)
      if (!a) throw new Error('找不到视频素材')
      await normalizeClip(dataPath(a.file), out, p.brief.ratio, { start: shot.source!.start, end: shot.source!.end, cameraMotion: shot.cameraMotion, quality: p.storyboard?.exportQuality, uploaded: true })
    }
    await target.update((s) => {
      s.status = 'done'
      s.output = rel(out)
      s.error = undefined
    })
  } catch (e) {
    await target.fail(String((e as Error).message).slice(0, 600))
  }
}

async function runMontage(id: string, montageId: string) {
  const p = (await getProject(id))!
  const m = p.storyboard!.montages.find((x) => x.id === montageId)!
  const work = join(projectDir(id), 'montage', m.id)
  rmSync(work, { recursive: true, force: true })
  mkdirSync(work, { recursive: true })
  const out = join(work, 'montage.mp4')
  const setM = (fn: (x: MontageBlock) => void) =>
    updateProject(id, (q) => {
      const x = q.storyboard!.montages.find((y) => y.id === montageId)
      if (x) fn(x)
    })
  try {
    const files = m.assetIds.map(aid => dataPath(productionAsset(p, aid).file))
    if (m.style === 'flash') await flashMontage(files, out, p.brief.ratio, 0.45, work, p.storyboard?.exportQuality)
    else await gridMontage(files, out, p.brief.ratio, m.duration, work, p.storyboard?.exportQuality)
    const { duration } = await probe(out)
    await setM((x) => {
      x.status = 'done'
      x.output = rel(out)
      x.duration = Math.round(duration * 10) / 10
      x.error = undefined
    })
  } catch (e) {
    await setM((x) => {
      x.status = 'failed'
      x.error = String((e as Error).message).slice(0, 600)
    })
  }
}

// ---------- 4. 剪辑合成 ----------

class DeliveryError extends Error {
  constructor(message: string, readonly part?: Shot | MontageBlock) { super(message) }
}

async function playableVideo(file: string) {
  const info = await probe(file)
  if (!Number.isFinite(info.duration) || info.duration <= 0 || !info.width || !info.height || !info.hasAudio)
    throw new Error('成片素材缺少有效的音视频流。')
  return info
}

async function renderFinal(p: Project, outputDir: string, onActivity: (text:string) => Promise<void>, out = join(outputDir, 'final.mp4')) {
  const sb = p.storyboard!
  const delivery = inspectProductionDelivery(p)
  if (!delivery.ready || !delivery.assets) throw new DeliveryError(delivery.problem || '成片素材未就绪。')
  const work = join(outputDir, 'assemble')
  rmSync(work, { recursive: true, force: true })
  mkdirSync(work, { recursive: true })

  const quality = sb.exportQuality ?? p.brief.exportQuality ?? '720p'
  const colorGrade = sb.colorGrade ?? p.brief.colorGrade ?? 'natural'
  const transition = sb.transition ?? p.brief.transition ?? 'cut'
  const captionStyle = sb.captionStyle ?? p.brief.captionStyle ?? getTemplate(sb.templateId).captionStyle
  const safeZone = sb.safeZone ?? p.brief.safeZone
  // 时间线：镜头按顺序排，快闪 / 拼图插在指定镜头之后
  const timeline: { file: string; assetPages: string[][]; caption?: string; part?: Shot | MontageBlock }[] = []
  for (const part of orderedStoryboardParts(sb)) {
    if ('kind' in part) {
      const assetId = shotCoverageAssetId(part)
      timeline.push({ file: dataPath(part.output!), assetPages: assetId ? [[assetId]] : [], part,
        caption: p.brief.captions === false ? undefined : part.caption })
    } else {
      const assetPages = part.style === 'flash' ? part.assetIds.map(id => [id]) : gridPages(part.assetIds)
      timeline.push({ file: dataPath(part.output!), assetPages, part })
    }
  }

  const durations: number[] = []
  for (const part of timeline) {
    const info = await playableVideo(part.file).catch(() => {
      throw new DeliveryError('有镜头或穿插素材无法播放，请先恢复。', part.part)
    })
    durations.push(info.duration)
  }

  const ec = visibleEndCard(sb, p.brief.captions)
  let endText: EndCardText | undefined
  if (ec) {
    await onActivity('正在做片尾落版')
    const bgClip = join(work, 'endcard.mp4')
    await endCardBackground(timeline[timeline.length - 1].file, bgClip, p.brief.ratio, ec.duration, work, quality)
    timeline.push({ file: bgClip, assetPages: [] })
    durations.push((await playableVideo(bgClip)).duration)
    endText = { ...ec, start: 0, end: 0 }
  }
  const { starts, overlaps, totalDuration } = transitionTimeline(durations, transition)
  if (endText) {
    endText.start = starts[timeline.length - 1]
    endText.end = totalDuration
  }
  const firstAt = new Map<string, number>()
  const captions: CaptionEvent[] = []
  timeline.forEach((part, i) => {
    const duration = durations[i]
    const start = starts[i]
    part.assetPages.forEach((assetIds, page) => {
      const at = Math.round((start + duration * page / part.assetPages.length) * 10) / 10
      for (const id of assetIds) if (!firstAt.has(id)) firstAt.set(id, at)
    })
    if (part.caption?.trim()) captions.push({ start: start + Math.min(0.35, duration * 0.1),
      end: start + duration - Math.max(overlaps[i], 0.15), text: part.caption })
  })
  const coverage = coverageReport(sb, delivery.assets)
  coverage.items.forEach(item => { item.at = firstAt.get(item.assetId) })
  coverage.covered = coverage.items.filter(item => item.at !== undefined).length
  if (coverage.covered !== coverage.total) throw new DeliveryError('成片未覆盖全部已确认素材，请先补做。')

  requireProduction(p)
  const bgm = productionMusic(p)
  const staged = join(work, 'final.mp4')
  const needText = captions.length > 0 || Boolean(endText)
  const mixed = needText ? join(work, 'mixed.mp4') : staged
  try {
    await assemble(timeline.map(x => x.file), mixed, work, bgm, { colorGrade, transition, ratio: p.brief.ratio, quality })
    if (needText) {
      await onActivity('正在加字幕')
      await burnCaptions(mixed, staged, p.brief.ratio, captionStyle, captions, endText, join(work, 'subs'), { quality, safeZone })
    }
    const final = await playableVideo(staged)
    if (final.duration < totalDuration - Math.max(0.25, timeline.length * 0.05)) throw new Error('导出视频不完整，未发布成片。')
    mkdirSync(dirname(out), { recursive: true })
    renameSync(staged, out)
    return {final:rel(out), coverage, seconds:final.duration}
  } finally {
    rmSync(staged, { force: true })
  }
}

async function doAssemble(id: string) {
  const reportActivity = async (activity:string) => { await updateProject(id, p => { p.activity = activity }) }
  await reportActivity('正在剪辑合成')
  const p = (await getProject(id))!
  let result: Awaited<ReturnType<typeof renderFinal>>
  try {
    result = await renderFinal(p, projectDir(id), reportActivity, join(projectDir(id), 'finals', `${randomUUID()}.mp4`))
  } catch (error) {
    if (!(error instanceof DeliveryError)) throw error
    await updateProject(id, q => {
      preservePublishedFinal(q)
      const part = error.part
      const broken = part && ('kind' in part ? q.storyboard?.shots : q.storyboard?.montages)?.find(s => s.id === part.id)
      if (broken) {
        broken.status = 'failed'
        broken.error = error.message
        broken.output = undefined
      }
      q.stage = 'review_shots'
      q.activity = undefined
      q.error = error.message
    })
    return
  }
  await updateProject(id, q => {
    q.coverage = result.coverage
    q.final = result.final
    q.verifiedFinal = result.final
    q.stage = 'done'
    q.activity = undefined
    q.error = undefined
    logLine(q, `成片完成，时长 ${result.seconds.toFixed(1)} 秒，素材出场 ${result.coverage.covered}/${result.coverage.total}`)
  })
}

function preservePublishedFinal(p: Project) {
  if (publishedProductionFinal(p)) p.verifiedFinal = p.final
}

const revisionRenderer = {
  renderFinal,
  async renderShot(id:string, shot:Shot, revisionId:string) {
    if (shot.kind.startsWith('ai_')) await runAiShot(id, shot.id, revisionId)
    else await runLocalShot(id, shot.id, revisionId)
  },
}

export async function confirmRevision(id:string, plan:RevisionPlan) {
  const p = await getProject(id)
  if (!p) throw new Error('项目不存在')
  requireProduction(p)
  return reserveRevision(id, plan, revisionRenderer)
}

export async function recoverRevision(id: string, revisionId: string) {
  const p = await getProject(id)
  if (!p) throw new Error('项目不存在')
  requireProduction(p)
  return recoverReservedRevision(id, revisionId, revisionRenderer)
}

function editProject(id:string, edit:(p:Project)=>void | Promise<void>, durable = false) {
  return updateProject(id, p => {
    if (p.productionScope) requireProduction(p)
    requireIdleRevision(p)
    return edit(p)
  }, durable)
}

// ---------- 用户在页面上的操作 ----------

export async function chooseConcept(id: string, conceptId: string) {
  const confirmed = await editProject(id, (p) => {
    requireProduction(p)
    commitConcept(p, conceptId)
  }, true)
  advance(id)
  return confirmed
}

export class StoryboardApprovalConflict extends Error {}

export async function approveStoryboard(id: string, token: unknown) {
  await editProject(id, (p) => {
    requireProduction(p)
    const settings = loadSettings().xyq
    if (p.stage !== 'storyboard' || !p.storyboard || token !== revisionSnapshot(p, settings))
      throw new StoryboardApprovalConflict('分镜或生成设置已变化，请重新审阅后确认。')
    const delivery = inspectProductionDelivery(p)
    if (!delivery.assets) throw new Error(delivery.problem)
    const { videoModel, resolution, creditsPerSecond } = settings
    p.approvedStoryboardSettings = { videoModel, resolution, creditsPerSecond }
    p.stage = 'generating'
  }, true)
  advance(id)
}

export async function redoStoryboard(id: string) {
  await editProject(id, (p) => {
    requireProduction(p)
    if (!['storyboard', 'review_shots', 'done', 'error'].includes(p.stage)) throw new Error('现在不能重新出分镜')
    if (p.storyboard?.shots.some(shotRecovery)) throw new Error('请先恢复或核实待处理的原任务。')
    p.stage = 'storyboarding'
    p.storyboard = undefined
    delete p.approvedStoryboardSettings
    p.final = undefined
    p.verifiedFinal = undefined
  })
  advance(id)
}

export async function recoverShot(id: string, shotId: string) {
  if (isOffline()) throw new Error('离线模式无法查询原供应商任务。')
  await editProject(id, p => {
    requireProduction(p)
    if (p.stage === 'generating' && p.recoverShotId === shotId) return
    if (!['review_shots', 'done', 'error'].includes(p.stage)) throw new Error('现在不能恢复镜头')
    const shot = p.storyboard?.shots.find(s => s.id === shotId)
    if (!shot) throw new Error('没有这个镜头')
    const receipt = providerReceipt(shot.job)
    if (shot.status === 'done' && receipt && usableProjectVideo(p, shot.output)) return
    if (!(receipt && shot.status === 'done') && shotRecovery(shot) !== 'query')
      throw new Error('这个镜头没有可查询的原任务，请核对供应商记录。')
    preservePublishedFinal(p)
    p.recoverShotId = shotId
    delete p.rerollShotId
    delete p.repairLocal
    p.stage = 'generating'
    p.error = undefined
    shot.status = 'running'
    shot.error = undefined
  })
  advance(id)
}

/** 重抽一个镜头：清掉旧任务，重新生成 */
export async function rerollShot(id: string, shotId: string, newPrompt?: string) {
  await editProject(id, (p) => {
    requireProduction(p)
    if (!['review_shots', 'done', 'error'].includes(p.stage)) throw new Error('现在不能重抽镜头')
    const s = p.storyboard?.shots.find((x) => x.id === shotId)
    if (!s) throw new Error('没有这个镜头')
    const recovery = shotRecovery(s)
    if (recovery === 'query' || (s.status === 'done' && providerReceipt(s.job) && !usableProjectVideo(p, s.output)))
      throw new Error('请先继续查询这个镜头的原任务。')
    if (recovery === 'verify') throw new Error('提交结果待核实，请先核对供应商记录。')
    const delivery = inspectProductionDelivery(p)
    if (!delivery.assets) throw new Error(delivery.problem)
    preservePublishedFinal(p)
    p.rerollShotId = shotId
    delete p.recoverShotId
    delete p.repairLocal
    if (newPrompt?.trim()) s.prompt = newPrompt.trim()
    s.job = undefined
    s.providerState = undefined
    s.status = 'pending'
    s.output = undefined
    s.error = undefined
    p.stage = 'generating'
    p.error = undefined
  })
  advance(id)
}

export class StoryboardEditConflict extends Error {
  constructor(readonly project: Project) { super('其他窗口已修改正在编辑的字段，请核对后再次保存。') }
}

function checkEditBase(project: Project, patch: object, expected: unknown, current: Record<string, unknown>) {
  if (expected === undefined) return // Older clients send only the changes.
  const keys = Object.keys(patch)
  if (!expected || typeof expected !== 'object' || Array.isArray(expected) || !keys.length ||
      Object.keys(expected).length !== keys.length || keys.some(key => !Object.hasOwn(current, key) || !Object.hasOwn(expected, key)))
    throw new Error('保存时缺少所修改字段的原值。')
  const base = expected as Record<string, unknown>
  if (keys.some(key => current[key] !== base[key])) throw new StoryboardEditConflict(project)
}

export async function editShot(id: string, shotId: string, patch: { description?: string; prompt?: string; duration?: number; caption?: string; endFrameAssetId?: string }, expected?: unknown) {
  return editProject(id, (p) => {
    const s = p.storyboard?.shots.find((x) => x.id === shotId)
    if (!s) throw new Error('没有这个镜头')
    const onlyCaption = Object.keys(patch).every((k) => k === 'caption')
    if (onlyCaption) {
      if (!['storyboard', 'review_shots', 'done'].includes(p.stage)) throw new Error('现在不能改字幕')
    } else if (p.stage !== 'storyboard') {
      throw new Error('只有在确认分镜之前可以修改镜头内容；字幕随时可以改')
    }
    checkEditBase(p, patch, expected, {description:s.description ?? '', prompt:s.prompt ?? '', duration:s.duration, caption:s.caption ?? '', endFrameAssetId:s.endFrameAssetId ?? ''})
    if (patch.caption !== undefined) s.caption = patch.caption.trim().slice(0, 40) || undefined
    if (patch.description !== undefined) s.description = patch.description
    if (patch.prompt !== undefined) s.prompt = patch.prompt
    if (patch.endFrameAssetId !== undefined) {
      const id = patch.endFrameAssetId
      if (typeof id !== 'string' || s.kind !== 'ai_first_frame' || !s.frameAssetId ||
          (id && (id === s.frameAssetId || productionAsset(p, id).kind !== 'image')))
        throw new Error('尾帧须从本批图片中选择，并与首帧不同。')
      s.endFrameAssetId = id || undefined
      s.prompt = firstFramePrompt(s.prompt, Boolean(id))
    }
    if (patch.duration !== undefined) {
      if (!Number.isFinite(patch.duration)) throw new Error('请输入有效的镜头时长')
      if (s.kind === 'source_video' && s.source) {
        const asset = productionAsset(p, s.source.assetId)
        if (!asset?.duration || asset.duration <= s.source.start) throw new Error('无法读取原视频的可用时长')
        const available = asset.duration - s.source.start
        s.duration = Math.min(available, Math.max(6, s.duration), Math.max(Math.min(1.5, s.duration), patch.duration))
        s.source.end = s.source.start + s.duration
      } else {
        s.duration = s.kind.startsWith('ai_') ? Math.min(15, Math.max(4, Math.round(patch.duration))) : Math.min(6, Math.max(1.5, patch.duration))
      }
    }
  })
}

export async function editEndCard(id: string, patch: Partial<Pick<EndCard, 'enabled' | 'slogan' | 'brand' | 'subline'>>, expected?: unknown) {
  return editProject(id, (p) => {
    if (!p.storyboard) throw new Error('还没有分镜')
    if (!['storyboard', 'review_shots', 'done'].includes(p.stage)) throw new Error('现在不能改落版')
    const cur = p.storyboard.endCard ?? { enabled: false, slogan: '', brand: '', subline: '', duration: 3 }
    checkEditBase(p, patch, expected, {enabled:cur.enabled ?? false, slogan:cur.slogan ?? '', brand:cur.brand ?? '', subline:cur.subline ?? ''})
    p.storyboard.endCard = {
      ...cur,
      ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
      ...(patch.slogan !== undefined ? { slogan: String(patch.slogan).slice(0, 20) } : {}),
      ...(patch.brand !== undefined ? { brand: String(patch.brand).slice(0, 20) } : {}),
      ...(patch.subline !== undefined ? { subline: String(patch.subline).slice(0, 40) } : {}),
    }
  })
}

export async function assembleNow(id: string) {
  await editProject(id, (p) => {
    requireProduction(p)
    if (!['review_shots', 'done'].includes(p.stage)) throw new Error('现在不能合成')
    const delivery = inspectProductionDelivery(p)
    if (!delivery.ready) throw new Error(delivery.problem)
    p.stage = 'assembling'
    p.error = undefined
  })
  advance(id)
}

export async function repairLocal(id: string) {
  await editProject(id, p => {
    requireProduction(p)
    if (p.stage === 'generating' && p.repairLocal) return
    if (!p.storyboard || !['review_shots', 'done', 'error'].includes(p.stage)) throw new Error('现在不能补做本地素材')
    const delivery = inspectProductionDelivery(p)
    if (!delivery.canRepairLocal || !delivery.assets) throw new Error(delivery.problem || '没有需要补做的本地素材。')
    preservePublishedFinal(p)
    if (delivery.uncovered) ensureCoverage(p.storyboard, delivery.assets, getTemplate(p.storyboard.templateId))
    for (const part of [...delivery.missingShots.filter(isLocalShot), ...delivery.missingMontages]) {
      part.status = 'pending'
      part.error = undefined
    }
    delete p.rerollShotId
    delete p.recoverShotId
    p.repairLocal = true
    p.stage = 'generating'
    p.error = undefined
  })
  advance(id)
}

export async function retry(id: string) {
  await editProject(id, (p) => {
    requireProduction(p)
    if (p.stage !== 'error') return
    // 回到出错之前最近的一步
    if (p.storyboard) {
      const delivery = inspectProductionDelivery(p)
      if (!delivery.assets && !p.recoverShotId) throw new Error(delivery.problem)
      p.stage = delivery.ready ? 'assembling' : 'generating'
    } else p.stage = p.conceptId ? 'storyboarding' : 'created'
    p.error = undefined
  })
  advance(id)
}

async function resumeProject(p: Project) {
  if (!productionModeMatches(p)) return
  if (p.revision?.status === 'running') {
    resumeRevision(p.id, p.revision.id, revisionRenderer)
    return
  }
  if (p.storyboard?.shots.some((s) => s.keyframeStatus === 'running')) {
    await updateProject(p.id, (q) => {
      for (const s of q.storyboard?.shots ?? []) if (s.keyframeStatus === 'running') {
        s.keyframeStatus = 'failed'
        s.keyframeError = '画到一半程序重启了，请重画'
        delete s.keyframeJobId
      }
    })
  }
  // The language provider has no recoverable receipt for an interrupted director
  // request. Reissuing it automatically could bill twice after a restart.
  if (!isOffline() && (p.stage === 'analyzing' || p.stage === 'storyboarding')) {
    await updateProject(p.id, q => {
      if (running.has(q.id) || q.stage !== p.stage) return
      q.stage = 'error'
      q.error = 'director_request_interrupted'
      delete q.activity
    }, true)
    return
  }
  if ((p.stage === 'concepts' && p.conceptId) ||
      ['created', 'analyzing', 'storyboarding', 'generating', 'assembling'].includes(p.stage)) advance(p.id)
}

/** 服务器启动时：把做到一半的项目接着做 */
export async function resumeAll() {
  for (const project of await listProjects()) {
    try { await resumeProject(project) }
    catch { console.warn('项目恢复失败，其他项目将继续处理：', project.id) }
  }
}
