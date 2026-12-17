import { copyFile, lstat, mkdir, mkdtemp, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import sharp from 'sharp'
import { loadSettings } from './config.js'
import { isOffline } from './operatorModel.js'
import { canvasSize, type CaptionStyle } from './media.js'
import type { Ratio } from './types.js'
import type { TrialColorGrade, TrialDirectorBible, TrialEndCard, TrialOperation, TrialReferenceMode, TrialScope, TrialShot } from './trialTypes.js'
import { compileTrialSeedancePrompt } from './trialPromptCompiler.js'

/**
 * What the video model should take from a reference photo, and what it must not copy: Seedance 2.0 follows a
 * reference's role plus an exclusion far better than a bare label (Volcengine 2.0 prompt guide, via the MIT
 * Seedance 2.0 skill by Emily2040). A specific role the creator chose is kept as written.
 */
export function referenceRole(role?: string) {
  const r = (role ?? '').trim()
  if (!r || /^(?:reference|参考|视觉参考|画面参考)$/i.test(r))
    return '画面参考：沿用其中真实的人物、商品、店面外观和光线；不照搬图片上的文字、花字、水印或手机界面。'
  return r.slice(0, 80)
}
import { containerDir, fail, getContainer, key, privateDir, selectedAssets, type ResolvedMedia } from './workflowStore.js'
import { assembleTrial, countFrames, extractTrialFrame, localTrialSourceFrames, renderOfflineSource, renderShot, renderTrialEndCard, sliceTrialPicture, TRIAL_FPS } from './trialRender.js'
import * as xyq from './xyq.js'
import { retainTrialOutput, releaseTrialOutput } from './trialOutputCache.js'

export const FAST_MODEL = 'seedance2.0_fast_vision'
const ratios = new Set(['9:16','16:9','1:1','3:4','4:3'])
type Receipt = { threadId: string; runId: string }
type Phase = 'submitting' | 'generating' | 'retrieving'
type Shot = Pick<TrialShot,'id'|'prompt'|'seconds'|'assetIds'|'roles'|'caption'|'localVideoId'|'sourceFrames'|'timelineFrames'|'providerSeconds'|'handleFrames'>
type Original = { path: string; seconds: number; rawPath?: string; sourceStartFrame?: number; sourceFrames?: number; audioPath?: string }
type ProcessingSlot = <T>(work: () => Promise<T>) => Promise<T>
const processImmediately: ProcessingSlot = work => work()
export interface TrialWorkerInput {
  operation: TrialOperation; scope: TrialScope; ownerId: string; versionId: string; shot: Shot
  ratio: string; captionStyle?: CaptionStyle; offline?: boolean; model?: string; resolution?: '480p'|'720p'; media: ResolvedMedia[]; outDir: string; source?: Original
  range?: { start: number; end: number }; receipt?: Receipt; keepOriginalAudio?: boolean
  onStage: (stage: Phase, receipt?: Receipt) => Promise<void>
  reviewedReference?: string
  chainedFirstFrame?: string
  referenceMode?: TrialReferenceMode
  bible?: TrialDirectorBible
  shootingNote?: string
  hasBgm?: boolean
  withProcessing?: ProcessingSlot
}

export class TrialExecutionError extends Error {
  constructor(message: string, readonly uncertain: boolean, readonly submitted: boolean | null, readonly receipt?: Receipt) { super(message) }
}
// This is not a rejection or an ambiguous submission. The original authorization remains intact.
export class TrialProviderPaused extends TrialExecutionError {
  constructor(receipt?: Receipt) {
    super(receipt ? '工作室当前离线；已保留原回执，联网后只取回原镜头。'
                  : '工作室当前离线；此镜头尚未提交，保留原确认单。',true,!!receipt,receipt)
  }
}
export function providerSecondsFor(frames: number) {
  if (!Number.isInteger(frames) || frames < 1 || frames > 15 * TRIAL_FPS) throw new Error('镜头时长超出 Fast 的可提交范围')
  return Math.max(4, Math.ceil(frames / TRIAL_FPS))
}
function inside(root: string, child: string) {
  const path = relative(root, child)
  return !!path && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
}
async function verifiedFile(root: string, file: string) {
  const path = resolve(file)
  const base = await realpath(root)
  if (!inside(base, path) || await realpath(path) !== path || !(await lstat(path)).isFile()) throw new Error('媒体文件归属无效')
  return path
}
function framesOf(shot: Shot) {
  const n = shot.timelineFrames ?? Math.round(shot.seconds * TRIAL_FPS)
  if (!Number.isInteger(n) || n < 1 || n > 15 * TRIAL_FPS) throw new Error('时间线帧数无效')
  return n
}
function rangeFrames(range: TrialWorkerInput['range'], length: number) {
  if (!range) return undefined
  const startFrame = Math.round(range.start * TRIAL_FPS), endFrame = Math.round(range.end * TRIAL_FPS)
  if (!Number.isInteger(startFrame) || !Number.isInteger(endFrame) || startFrame < 0 || endFrame <= startFrame || endFrame > length)
    throw new Error('所选范围超出该镜头的帧时间线')
  return { startFrame, endFrame }
}

const localRoles = new Set(['local','local_video','本地原片'])
const inspectingLocal = new Map<string, { active: number; waiting: (() => void)[] }>()

function localSource(scope:TrialScope, ownerId:string, shot:Shot) {
  const id = shot.localVideoId
  if (!id || shot.assetIds.length!==1 || shot.assetIds[0]!==id || !localRoles.has(shot.roles[id]) ||
      shot.providerSeconds!==0 || (shot.handleFrames ?? 0)!==0) fail(400,'本地镜头必须只包含一个已确认的原片，且供应商秒数为零')
  const [a] = selectedAssets(getContainer(scope,ownerId),[key(id)])
  if (a.kind!=='video' || !['video/mp4','video/quicktime','video/webm'].includes(a.mime)) fail(415,'本地原片必须是此制作空间中的视频')
  return a
}

async function inspectLocal(ownerId: string, source:ResolvedMedia, onBusy: 'wait' | 'reject') {
  const slots = inspectingLocal.get(ownerId) ?? { active: 0, waiting: [] }
  if (slots.active >= 2) {
    if (onBusy === 'reject') fail(429,'本地视频正在检查，请稍后再试。')
    await new Promise<void>(resolve => slots.waiting.push(resolve))
  } else {
    slots.active++
    inspectingLocal.set(ownerId, slots)
  }
  try { return await localTrialSourceFrames(source.path) }
  catch { return fail(422,'本地原片须包含可读取的画面与时间戳，最长 10 分钟、最长边 4096 像素、最大 64 MiB。') }
  finally {
    // Transfer the occupied slot directly so an incoming quote cannot take it from a waiting shot.
    const next = slots.waiting.shift()
    if (next) next()
    else if (--slots.active === 0) inspectingLocal.delete(ownerId)
  }
}

function ensureAvailable(shot:Shot, available:number) {
  if (available<framesOf(shot)) fail(422,'原片可用于此镜的画面仅有 '+available+' 帧（'+(available/TRIAL_FPS).toFixed(2)+' 秒），请缩短镜头。')
}

/** Called while building the reviewable quote. No decoding to an external service and no provider command. */
export async function validateTrialLocalVideos(scope:TrialScope, ownerId:string, shots:readonly Shot[]):Promise<void> {
  const checked = new Map<string,number>()
  for (const shot of shots) {
    if (!shot.localVideoId) continue
    const source = localSource(scope,ownerId,shot)
    const available = checked.get(source.id) ?? await inspectLocal(ownerId, source, 'reject')
    ensureAvailable(shot,available)
    checked.set(source.id,available)
    shot.sourceFrames = available
  }
}

async function makeLocalShot(input:TrialWorkerInput,dir:string,frames:number) {
  if (input.receipt || input.operation!=='create' && input.operation!=='insert') throw new Error('原片镜头不接受供应商任务或自动重制')
  const a = localSource(input.scope,input.ownerId,input.shot)
  if (input.media.length!==1 || input.media[0].id!==a.id || input.media[0].path!==a.path)
    throw new Error('本地原片不在本次确认的素材清单')
  const available = await inspectLocal(input.ownerId, a, 'wait')
  ensureAvailable(input.shot,available)
  if (input.shot.sourceFrames!==undefined && input.shot.sourceFrames!==available) throw new Error('原片可用帧数发生变化，请重新核对。')
  await input.onStage('generating')
  const source = join(dir,'source.mp4'), clip = join(dir,'clip.mp4')
  // The original upload stays in its own container. Keep at most 15s for future edits;
  // normalize PTS and the source soundtrack together. Letterbox mismatched aspect ratios.
  await renderShot({source:a.path,out:source,sourceStartFrame:0,frames:available,ratio:input.ratio,crop:'fit',uploaded:true})
  const clean = input.shot.caption?.trim() ? join(dir,'caption-base.mp4') : clip
  if (available===frames) await copyFile(source,clean)
  else if (!await sliceTrialPicture(source,0,frames,clean)) throw new Error('原片时间线格式无效')
  if (clean!==clip) await renderShot({source:clean,out:clip,sourceStartFrame:0,frames,ratio:input.ratio,caption:input.shot.caption,captionStyle:input.captionStyle})
  await extractTrialFrame(clip,0,join(dir,'poster.jpg'))
}

async function prepareImages(input: TrialWorkerInput, temp: string) {
  const ids = input.shot.assetIds
  if (ids.some(id=>localRoles.has(input.shot.roles[id]))) throw new Error('本地原片的角色与确认清单不一致，无法提交供应商。')
  if (ids.length > 8 || new Set(ids).size !== ids.length) throw new Error('已确认图片清单无效')
  const allowed = new Map(input.media.map(m => [m.id, m.path]))
  const selected = selectedAssets(getContainer(input.scope,input.ownerId), ids)
  if (selected.some(a => allowed.get(a.id) !== a.path)) throw new Error('镜头素材与当前确认单不一致')
  const images = selected.filter(a => a.kind === 'image')
  const markedFirst = selected.filter(a => /^(?:首帧|第一帧|first|first[-_ ]?frame)$/i.test(input.shot.roles[a.id] || ''))
  if (markedFirst.length && (markedFirst.length!==1 || markedFirst[0].kind!=='image' || images.length!==1))
    throw new Error('首帧模式需要一张明确选中的图片。')
  const firstFrame = markedFirst.length===1
  const approved = input.reviewedReference
  const chained = input.chainedFirstFrame
  const lockReviewedAsFirst = Boolean(approved && (firstFrame || !images.length || input.referenceMode === 'first_frame'))

  // Helper to compile every shot prompt cleanly with Director Bible, audio discipline & no-subtitle rules.
  const compile = (labels: string[], lockedFirst: boolean, chainedPrev: boolean) => compileTrialSeedancePrompt({
    shotPrompt: input.shot.prompt,
    shootingNote: input.shootingNote,
    bible: input.bible,
    hasBgm: input.hasBgm,
    lockedFirstFrame: lockedFirst,
    chainedFromPrevious: chainedPrev,
    referenceLabels: labels,
  })

  // 1) True end-frame chaining from previous generated video clip (pixel-exact continuity!)
  if (chained && !firstFrame) {
    const size = canvasSize(input.ratio as Ratio)
    const chainedDest = join(temp, 'chained-first.jpg')
    await sharp(chained, {limitInputPixels:36_000_000,pages:1}).rotate().flatten({background:'#fff'})
      .resize(size.w, size.h, {fit:'cover'}).jpeg({quality:90}).toFile(chainedDest)
    if (!images.length || input.referenceMode === 'first_frame') {
      return { paths: [chainedDest], firstFrame: true, prompt: compile([], true, true) }
    }
    const paths: string[] = [chainedDest]
    const labels: string[] = ['参考图 1：上一镜真实视频的最后一帧，严格从此画面的人物、服装、位置和光线无缝衔接。']
    for (const [i, a] of images.slice(0, 8).entries()) {
      const dest = join(temp, 'reference-' + (i + 1) + '.jpg')
      await sharp(a.path, {limitInputPixels:36_000_000,pages:1,failOn:'error'}).rotate().flatten({background:'#fff'})
        .resize(1536,1536,{fit:'inside',withoutEnlargement:true}).jpeg({quality:88}).toFile(dest)
      paths.push(dest)
      labels.push('参考图 ' + paths.length + '：' + referenceRole(input.shot.roles[a.id]))
    }
    return { paths, firstFrame: false, prompt: compile(labels, false, true) }
  }

  // 2) Approved storyboard keyframe locked as exact First Frame (--generate-type 1)
  if (lockReviewedAsFirst && approved) {
    return { paths: [approved], firstFrame: true, prompt: compile([], true, false) }
  }

  // 3) Reference mode (user images + optional approved storyboard placed FIRST, capped at <= 9 images for 2.0 Fast)
  const paths: string[] = []
  const labels: string[] = []
  if (approved) {
    paths.push(approved)
    labels.push('参考图 1：这是已确认的本镜分镜构图，优先沿用此构图中的主体外观、位置、光线和镜头方向。')
  }
  const userCap = approved ? 8 : 8
  for (const [i,a] of images.slice(0, userCap).entries()) {
    const image = sharp(a.path, {limitInputPixels:36_000_000,pages:1,failOn:'error'}).rotate().flatten({background:'#fff'})
    if (firstFrame) {
      const size = canvasSize(input.ratio as Ratio)
      image.resize(size.w, size.h, {fit:'cover'})
    } else image.resize(1536,1536,{fit:'inside',withoutEnlargement:true})
    const dest = join(temp, 'reference-' + (i+1) + '.jpg')
    await image.jpeg({quality:88}).toFile(dest)
    paths.push(dest)
    labels.push('参考图 ' + paths.length + '：' + referenceRole(input.shot.roles[a.id]))
  }
  // Video bytes and the names of unrelated assets never enter CLI arguments.
  const prompt = compile(labels, firstFrame, false)
  return { paths, firstFrame, prompt }
}

const pollingWindowMs = 20 * 60_000
const queryTimeoutMs = 3 * 60_000

async function receiveOutput(receipt: Receipt, dir: string) {
  const download = join(dir, 'download')
  await mkdir(download)
  const deadline = performance.now() + pollingWindowMs
  let interval = 5_000
  for (let remaining = deadline - performance.now(); remaining > 0; remaining = deadline - performance.now()) {
    let result: xyq.QueryResult
    try { result = await xyq.query(receipt.threadId, receipt.runId, download, Math.min(queryTimeoutMs, Math.ceil(remaining))) }
    catch { throw new TrialExecutionError('已受理，暂时无法查询；可凭原回执再次取回。', true, true, receipt) }
    if (result.status === 'succeeded') {
      // query-result must materialize a regular file in this fresh private directory.
      if (!result.videos.length) throw new TrialExecutionError('供应商报告成功，尚未取回视频文件。', true, true, receipt)
      const file = await verifiedFile(download, result.videos[0])
      const bytes = (await lstat(file)).size
      if (!bytes || bytes > 256 * 1024 * 1024) throw new TrialExecutionError('取回的视频为空或超过处理上限。', true, true, receipt)
      return file
    }
    if (result.status === 'failed' || result.status === 'canceled')
      throw new TrialExecutionError('这次已受理的任务' + (result.status === 'failed' ? '失败。' : '已取消。'), false, true, receipt)
    if (result.status === 'input_required') throw new TrialExecutionError('原任务等待人工补充，请核对供应商记录。', true, true, receipt)
    if (result.status === 'interrupted') throw new TrialExecutionError('原任务已中断，请核对供应商记录。', true, true, receipt)
    if (result.error || result.status !== 'running') throw new TrialExecutionError('供应商状态待核对；保留原回执，仅允许查询。', true, true, receipt)
    const wait = Math.min(interval, deadline - performance.now())
    if (wait > 0) await delay(wait)
    interval = Math.min(interval * 1.5, 60_000)
  }
  throw new TrialExecutionError('该任务仍在处理中；可用原回执继续取回。', true, true, receipt)
}

const journalName = 'provider-submission.json'
type Journal = { state: 'intent' } | { state: 'declined' } | { state: 'accepted'; receipt: Receipt }

function validReceipt(receipt: Receipt | undefined): receipt is Receipt {
  return !!receipt && [receipt.threadId,receipt.runId].every(s => typeof s === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,255}$/.test(s))
}
async function readJournal(outDir: string): Promise<Journal | undefined> {
  const file = join(outDir,journalName)
  try {
    await lstat(file)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code==='ENOENT') return
    throw new TrialExecutionError('无法读取原提交记录，请核实后继续。',true,null)
  }
  try {
    const j = JSON.parse(await readFile(await verifiedFile(outDir,file),'utf8'))
    if (j?.state === 'accepted' && validReceipt(j.receipt)) return {state:'accepted',receipt:j.receipt}
    if ((j?.state === 'intent' || j?.state === 'declined') && j.receipt === undefined) return {state:j.state}
  } catch { /* An unreadable marker may represent a submitted order. */ }
  throw new TrialExecutionError('提交记录需要人工核对，不能再次下单。',true,null)
}
export async function readTrialSubmission(outDir: string, recordedReceipt?: Receipt, submitted?: boolean | null): Promise<Journal | undefined> {
  const journal = await readJournal(outDir)
  const receipt = journal?.state==='accepted' ? journal.receipt : recordedReceipt
  if (receipt) {
    if (!validReceipt(receipt) || journal?.state==='declined' ||
        (recordedReceipt && (recordedReceipt.threadId!==receipt.threadId || recordedReceipt.runId!==receipt.runId)))
      throw new TrialExecutionError('回执与该镜头的提交记录不一致。',true,null)
    return {state:'accepted',receipt}
  }
  if (journal?.state==='declined' && submitted===true)
    throw new TrialExecutionError('该镜头的提交结果记录不一致，请核实原任务。',true,true)
  return submitted===false ? {state:'declined'} : journal
}
export async function readTrialReceipt(outDir: string) {
  const journal = await readJournal(outDir)
  return journal?.state==='accepted' ? journal.receipt : undefined
}
async function saveJournal(outDir:string, dir:string, journal:Journal, exclusive=false) {
  const path = join(outDir,journalName), temp = join(dir,journalName)
  const handle = await open(exclusive ? path : temp,'wx',0o600)
  try {await handle.writeFile(JSON.stringify(journal)); await handle.sync()} finally {await handle.close()}
  if (!exclusive) await rename(temp,path)
  const folder = await open(outDir,'r')
  try {await folder.sync()} finally {await folder.close()}
}

async function generate(input: TrialWorkerInput, dir: string, frames: number, withProcessing: ProcessingSlot): Promise<{file:string;receipt?:Receipt}> {
  const seconds = input.shot.providerSeconds ?? providerSecondsFor(frames)
  if (!Number.isInteger(seconds) || seconds < providerSecondsFor(frames) || seconds > 15) throw new Error('报价中的 Fast 时长不足或无效')
  // A confirmation made in simulation can never become a paid order after a restart.
  const offline = input.offline === true || isOffline()
  const journal = await readTrialSubmission(input.outDir,input.receipt)
  if (journal?.state === 'declined') throw new TrialExecutionError('上次提交已被明确拒绝。',false,false)
  let receipt = journal?.state==='accepted' ? journal.receipt : undefined
  if (journal?.state === 'intent') throw new TrialExecutionError('已有待核实提交记录，不能重复下单。',true,null)
  if (input.offline===false && isOffline() && !receipt)
    throw new TrialProviderPaused()
  if (receipt && input.offline===true) throw new TrialExecutionError('模拟任务不能使用供应商回执。',true,true,receipt)
  const retrieve = async (accepted:Receipt) => {
    try {
      const file = await retainTrialOutput(input.outDir,accepted,() => {
        // A previous verified local download needs no provider, even during maintenance.
        if (isOffline()) throw new TrialProviderPaused(accepted)
        return receiveOutput(accepted,dir)
      },async original => {
        if (await withProcessing(() => countFrames(original)) < frames) throw new Error('供应商素材未达到已确认的前后帧余量')
      })
      await input.onStage('retrieving',accepted)
      return {file,receipt:accepted}
    } catch (e) {
      if (e instanceof TrialExecutionError) throw e
      throw new TrialExecutionError('原任务已受理，取回或本地处理未完成；可继续恢复原任务。',true,true,accepted)
    }
  }
  if (receipt) return retrieve(receipt)
  if (offline) {
    return withProcessing(async () => {
      const refs = await prepareImages(input,dir)
      await input.onStage('generating')
      const file = join(dir,'simulation.mp4')
      await renderOfflineSource({out:file,images:refs.paths,prompt:refs.prompt,seconds,ratio:input.ratio})
      await input.onStage('retrieving')
      return { file }
    })
  }
  const refs = await withProcessing(() => prepareImages(input,dir))
  if (isOffline()) throw new TrialProviderPaused()
  const resolution = input.resolution ?? loadSettings().xyq.resolution
  if (resolution!=='480p' && resolution!=='720p') throw new Error('报价中的 Fast 分辨率无效')
  // The caller fsyncs this marker before invoking the external, non-idempotent command.
  await input.onStage('submitting')
  try { await saveJournal(input.outDir,dir,{state:'intent'},true) }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code==='EEXIST') throw new TrialExecutionError('该镜头已有下单记录，请核实原任务。',true,null)
    throw e
  }
  try {
    if (isOffline()) throw new xyq.NotSubmittedError('离线模式已关闭视频供应商')
    receipt = await xyq.submitVideo({model:FAST_MODEL,resolution,
      ratio:input.ratio,duration:seconds,prompt:refs.prompt,images:refs.paths,firstFrame:refs.firstFrame})
  } catch (error) {
    const declined = error instanceof xyq.NotSubmittedError || error instanceof xyq.RejectedError
    if (declined) await saveJournal(input.outDir,dir,{state:'declined'}).catch(() => {
      // The caller can still persist the definite rejection in the version state.
    })
    throw new TrialExecutionError(declined ? '供应商明确未受理本次提交。' : '无法确定是否受理；请先核实供应商记录。',
      !declined,declined ? false : null)
  }
  try {
    await saveJournal(input.outDir,dir,{state:'accepted',receipt})
    await input.onStage('generating',receipt)
    return await retrieve(receipt)
  } catch (e) {
    if (e instanceof TrialExecutionError) throw e
    throw new TrialExecutionError('任务已受理，处理未完成；保留原回执。',true,true,receipt)
  }
}

async function savedOffset(source: Original) {
  if (source.sourceStartFrame !== undefined) {
    if (!Number.isInteger(source.sourceStartFrame) || source.sourceStartFrame<0) throw new Error('原片起点无效')
    return source.sourceStartFrame
  }
  try {
    const value = JSON.parse(await readFile(join(dirname(source.path),'source-window.json'),'utf8'))
    if (!Number.isInteger(value.sourceStartFrame) || value.sourceStartFrame<0) throw new Error('原片帧窗口无效')
    return value.sourceStartFrame as number
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code==='ENOENT') return 0
    throw e
  }
}
async function priorCaptionBase(root:string, parent:string) {
  const file = join(dirname(parent),'caption-base.mp4')
  try { return await verifiedFile(root,file) }
  catch (e) { if ((e as NodeJS.ErrnoException).code==='ENOENT') return undefined; throw e }
}

async function editLocal(input: TrialWorkerInput, root: string, temp: string, frames: number) {
  const original = input.source
  if (!original) throw new Error('此编辑需要上一版镜头')
  const parent = await verifiedFile(root,original.path)
  const raw = original.rawPath ? await verifiedFile(root,original.rawPath) : parent
  const rawFrames = await countFrames(raw), parentFrames = await countFrames(parent)
  const sourceStart = await savedOffset(original)
  const previousBase = await priorCaptionBase(root,parent)
  const clip = join(temp,'clip.mp4'), base = join(temp,'caption-base.mp4')
  let newStart = sourceStart
  await copyFile(raw,join(temp,'source.mp4'))
  if (input.operation === 'trim') {
    if (!input.range) throw new Error('需要选择裁剪区间')
    const from = Math.round(input.range.start * TRIAL_FPS), to = Math.round(input.range.end * TRIAL_FPS)
    newStart = sourceStart + from
    if (!Number.isInteger(from) || !Number.isInteger(to) || to-from!==frames || newStart<0 || sourceStart+to>rawFrames)
      throw new Error('裁剪区间与可用源帧或确认时长不一致')
    async function trimTrack(current:string,out:string,tag:string) {
      // Reuse the already edited material where the intervals overlap. Only additional
      // head/tail frames come from the retained original source.
      const pieces = [
        {source:raw, start:sourceStart+from, frames:Math.min(to,0)-from},
        {source:current, start:Math.max(from,0), frames:Math.min(to,parentFrames)-Math.max(from,0)},
        {source:raw, start:sourceStart+Math.max(from,parentFrames), frames:to-Math.max(from,parentFrames)},
      ].filter(p=>p.frames>0)
      const parts:string[] = []
      for (const p of pieces) {
        const piece = pieces.length===1 ? out : join(temp,tag+'-'+parts.length+'.mp4')
        const copied = p.source===current && await sliceTrialPicture(current,p.start,p.frames,piece)
        if (!copied) await renderShot({source:p.source,sourceStartFrame:p.start,frames:p.frames,ratio:input.ratio,out:piece})
        parts.push(piece)
      }
      if (parts.length>1) await assembleTrial({parts,out,frames,ratio:input.ratio})
    }
    await trimTrack(parent,clip,'trim')
    if (previousBase) await trimTrack(previousBase,base,'base-trim')
  } else {
    if (!['caption','crop','mute'].includes(input.operation) || frames!==parentFrames)
      throw new Error('此操作不适用于当前镜头')
    const effectRange = rangeFrames(input.range,frames)
    if (input.operation==='caption') {
      const clean = previousBase ?? parent
      await copyFile(clean,base)
      if (effectRange) {
        const replacement = join(temp,'new-caption.mp4')
        await renderShot({source:clean,sourceStartFrame:effectRange.startFrame,frames:effectRange.endFrame-effectRange.startFrame,
          caption:input.shot.caption,captionStyle:input.captionStyle,ratio:input.ratio,out:replacement})
        await patchRange(input,parent,replacement,temp,effectRange,frames,0,'clip')
      } else await renderShot({source:clean,sourceStartFrame:0,frames,ratio:input.ratio,
        caption:input.shot.caption,captionStyle:input.captionStyle,effectRange,out:clip})
    } else {
      const applyEffect = async (current:string, name:'clip'|'caption-base') => {
        const result = join(temp,name+'.mp4')
        if (input.operation==='mute') {
          const muted = join(temp,name+'-sound.mp4')
          await renderShot({source:current,sourceStartFrame:0,frames,ratio:input.ratio,mute:true,effectRange,out:muted})
          await assembleTrial({parts:[current],out:result,frames,ratio:input.ratio,audioMaster:muted})
        } else if (effectRange) {
          const replacement = join(temp,name+'-crop.mp4')
          await renderShot({source:current,sourceStartFrame:effectRange.startFrame,frames:effectRange.endFrame-effectRange.startFrame,
            ratio:input.ratio,crop:'close',out:replacement})
          await patchRange(input,current,replacement,temp,effectRange,frames,0,name)
        } else await renderShot({source:current,sourceStartFrame:0,frames,ratio:input.ratio,crop:'close',out:result})
      }
      await applyEffect(parent,'clip')
      if (previousBase) await applyEffect(previousBase,'caption-base')
    }
    if (input.operation!=='mute') {
      const lockedSound = join(temp,'locked-audio.mp4')
      await assembleTrial({parts:[clip],out:lockedSound,frames,ratio:input.ratio,audioMaster:parent})
      await rename(lockedSound,clip)
    }
  }
  await extractTrialFrame(clip,0,join(temp,'poster.jpg'))
  return newStart
}

async function patchRange(input: TrialWorkerInput, parent: string, fresh: string, temp: string,
  range: {startFrame:number;endFrame:number}, total: number, handle: number, output: 'clip'|'source'|'caption-base') {
  const parts: string[] = []
  async function piece(source:string, from:number, frames:number) {
    if (!frames) return
    const out = join(temp,output + '-section-'+parts.length+'.mp4')
    const copied = source===parent && await sliceTrialPicture(source,from,frames,out)
    if (!copied) await renderShot({source,sourceStartFrame:from,frames,ratio:input.ratio,out})
    parts.push(out)
  }
  await piece(parent,0,range.startFrame)
  await piece(fresh,handle,range.endFrame-range.startFrame)
  await piece(parent,range.endFrame,total-range.endFrame)
  await assembleTrial({parts,out:join(temp,output+'.mp4'),frames:total,ratio:input.ratio,audioMaster:parent})
}

export async function executeTrialShot(input: TrialWorkerInput) {
  key(input.shot.id); key(input.ownerId); key(input.versionId)
  if (input.model!==undefined && input.model!==FAST_MODEL) throw new Error('报价中的 Fast 型号无效')
  if (!ratios.has(input.ratio)) throw new Error('所选画幅暂不支持')
  const root = await realpath(containerDir(input.scope,input.ownerId))
  const out = resolve(input.outDir)
  const versionRoot = join(root,'trial','versions')
  if (out!==join(versionRoot,input.versionId,'shots',input.shot.id)) throw new Error('成品目录与当前制作空间、版本或镜头不一致')
  if (input.source) {
    const parts = relative(versionRoot,resolve(input.source.path)).split(sep)
    if (parts.length!==4 || key(parts[0])===input.versionId || parts[1]!=='shots' || parts[2]!==input.shot.id ||
        parts[3]!=='clip.mp4' || (input.source.rawPath && resolve(input.source.rawPath)!==join(dirname(resolve(input.source.path)),'source.mp4')))
      throw new Error('只能引用此镜头在已确认父版本中的素材')
  }
  privateDir(out)
  if (await realpath(out)!==out) throw new Error('成品目录无效')
  const frames = framesOf(input.shot)
  const dir = await mkdtemp(join(out,'.render-'))
  const withProcessing = input.withProcessing ?? processImmediately
  let paidReceipt = input.receipt
  const publish = async (sourceStartFrame:number) => {
    const result = { sourceFrames: await countFrames(join(dir,'source.mp4')), sourceStartFrame, timelineFrames:frames }
    await writeFile(join(dir,'source-window.json'),JSON.stringify(result),{mode:0o600})
    // Storage publishes the version after the complete frame window and its media are in place.
    try { await rename(join(dir,'caption-base.mp4'),join(out,'caption-base.mp4')) }
    catch(e) { if ((e as NodeJS.ErrnoException).code!=='ENOENT') throw e }
    for (const name of ['source.mp4','clip.mp4','poster.jpg','source-window.json']) await rename(join(dir,name),join(out,name))
    if (paidReceipt) await releaseTrialOutput(out,paidReceipt)
    return result
  }
  try {
    if (input.shot.localVideoId && (input.operation==='create' || input.operation==='insert' || input.operation==='reroll')) {
      return await withProcessing(async () => {
        await makeLocalShot(input,dir,frames)
        return publish(0)
      })
    }
    if (input.operation === 'erase_subtitle') {
      const parentSource = input.source
      if (!parentSource) throw new Error('擦字幕需要已完成的上一版镜头')
      const parent = await verifiedFile(root, parentSource.path)
      if (await withProcessing(() => countFrames(parent)) !== frames) throw new Error('擦字幕须保留原镜头时间线长度')
      const offline = input.offline === true || isOffline()
      const journal = await readTrialSubmission(input.outDir, input.receipt)
      if (journal?.state === 'declined') throw new TrialExecutionError('上次擦字幕提交已被明确拒绝。', false, false)
      let receipt = journal?.state === 'accepted' ? journal.receipt : undefined
      if (journal?.state === 'intent') throw new TrialExecutionError('已有待核实的擦字幕提交记录，不能重复下单。', true, null)
      if (input.offline === false && isOffline() && !receipt) throw new TrialProviderPaused()
      if (receipt && input.offline === true) throw new TrialExecutionError('模拟任务不能使用供应商回执。', true, true, receipt)
      let cleanedFile: string
      if (receipt) {
        cleanedFile = await retainTrialOutput(input.outDir, receipt, () => {
          if (isOffline()) throw new TrialProviderPaused(receipt)
          return receiveOutput(receipt!, dir)
        }, async original => {
          if (await withProcessing(() => countFrames(original)) < frames) throw new Error('擦字幕输出帧数不足')
        })
        await input.onStage('retrieving', receipt)
        paidReceipt = receipt
      } else if (offline) {
        await input.onStage('generating')
        cleanedFile = join(dir, 'erased-offline.mp4')
        await copyFile(parent, cleanedFile)
        await input.onStage('retrieving')
      } else {
        await input.onStage('submitting')
        try { await saveJournal(input.outDir, dir, { state: 'intent' }, true) }
        catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new TrialExecutionError('该镜头已有擦字幕下单记录，请核实原任务。', true, null)
          throw e
        }
        try {
          if (isOffline()) throw new xyq.NotSubmittedError('离线模式已关闭视频供应商')
          receipt = await xyq.eraseSubtitle(parent)
        } catch (error) {
          const declined = error instanceof xyq.NotSubmittedError || error instanceof xyq.RejectedError
          if (declined) await saveJournal(input.outDir, dir, { state: 'declined' }).catch(() => {})
          throw new TrialExecutionError(declined ? '供应商明确未受理擦字幕提交。' : '无法确定擦字幕是否受理；请先核实供应商记录。', !declined, declined ? false : null)
        }
        try {
          await saveJournal(input.outDir, dir, { state: 'accepted', receipt })
          await input.onStage('generating', receipt)
          paidReceipt = receipt
          cleanedFile = await retainTrialOutput(input.outDir, receipt, () => {
            if (isOffline()) throw new TrialProviderPaused(receipt)
            return receiveOutput(receipt!, dir)
          }, async original => {
            if (await withProcessing(() => countFrames(original)) < frames) throw new Error('擦字幕输出帧数不足')
          })
          await input.onStage('retrieving', receipt)
        } catch (e) {
          if (e instanceof TrialExecutionError) throw e
          throw new TrialExecutionError('擦字幕已受理，处理未完成；保留原回执。', true, true, receipt)
        }
      }
      return await withProcessing(async () => {
        await copyFile(cleanedFile, join(dir, 'source.mp4'))
        const picture = join(dir, 'erased-picture.mp4')
        await renderShot({ source: cleanedFile, sourceStartFrame: 0, frames, ratio: input.ratio, caption: input.shot.caption, captionStyle: input.captionStyle, out: picture, poster: join(dir, 'poster.jpg') })
        if (input.shot.caption?.trim()) {
          await renderShot({ source: cleanedFile, sourceStartFrame: 0, frames, ratio: input.ratio, out: join(dir, 'caption-base.mp4') })
        }
        await assembleTrial({ parts: [picture], out: join(dir, 'clip.mp4'), ratio: input.ratio, frames, audioMaster: parent })
        return publish(0)
      })
    }
    if (input.operation === 'create' || input.operation === 'insert' || input.operation === 'reroll') {
      const rerollSource = input.operation === 'reroll' ? input.source : undefined
      const parent = rerollSource ? await verifiedFile(root,rerollSource.path) : undefined
      if (input.operation==='reroll' && !parent) throw new Error('重制需要已选择的上一版镜头')
      if (parent && await withProcessing(() => countFrames(parent))!==frames) throw new Error('重制须保留原镜头时间线长度')
      const range = parent ? rangeFrames(input.range,frames) : undefined
      const generationFrames = range ? range.endFrame-range.startFrame : frames
      const handle = input.shot.handleFrames ?? 0
      if (!Number.isInteger(handle) || handle<0 || handle>TRIAL_FPS) throw new Error('报价的源帧余量无效')
      const requiredFrames = generationFrames + 2*handle
      const generated = await generate(input,dir,requiredFrames,withProcessing)
      paidReceipt = generated.receipt
      return await withProcessing(async () => {
        if (!generated.receipt && await countFrames(generated.file)<requiredFrames) throw new Error('供应商素材未达到已确认的前后帧余量')
        if (range && parent && rerollSource) {
          // Only the approved interval is replaced. Preserve the parent's complete audio track.
          await patchRange(input,parent,generated.file,dir,range,frames,handle,'clip')
          const originalCaptionBase = await priorCaptionBase(root,parent)
          if (originalCaptionBase) await patchRange(input,originalCaptionBase,generated.file,dir,range,frames,handle,'caption-base')
          const raw = rerollSource.rawPath ? await verifiedFile(root,rerollSource.rawPath) : parent
          const offset = await savedOffset(rerollSource)
          const rawRange = {startFrame:range.startFrame+offset, endFrame:range.endFrame+offset}
          const rawCount = await countFrames(raw)
          if (rawRange.endFrame>rawCount) throw new Error('原片余量与当前剪辑不一致')
          if (raw===parent && offset===0) await copyFile(join(dir,'clip.mp4'),join(dir,'source.mp4'))
          else {
            // Provider originals can be silent or VFR. Materialize their 24fps timeline before
            // copying that soundtrack onto the composite, including the unused source handles.
            const rawTimeline = join(dir,'parent-source-timeline.mp4')
            await renderShot({source:raw,sourceStartFrame:0,frames:rawCount,ratio:input.ratio,out:rawTimeline})
            await patchRange(input,rawTimeline,generated.file,dir,rawRange,rawCount,handle,'source')
          }
          await copyFile(generated.file,join(dir,'replacement.mp4'))
          await extractTrialFrame(join(dir,'clip.mp4'),0,join(dir,'poster.jpg'))
          await rename(join(dir,'replacement.mp4'),join(out,'replacement.mp4'))
          return publish(offset)
        }
        // source.mp4 keeps every provider frame; the timeline starts after the quoted head handle.
        await copyFile(generated.file,join(dir,'source.mp4'))
        const keepParentAudio = Boolean(parent && input.keepOriginalAudio !== false)
        const picture = join(dir,keepParentAudio ? 'new-picture.mp4' : 'clip.mp4')
        if (input.shot.caption?.trim())
          await renderShot({source:generated.file,sourceStartFrame:handle,frames,ratio:input.ratio,out:join(dir,'caption-base.mp4')})
        await renderShot({source:generated.file,sourceStartFrame:handle,frames,ratio:input.ratio,caption:input.shot.caption,captionStyle:input.captionStyle,
          out:picture,poster:join(dir,'poster.jpg')})
        if (keepParentAudio) await assembleTrial({parts:[picture],out:join(dir,'clip.mp4'),ratio:input.ratio,frames,audioMaster:parent})
        return publish(handle)
      })
    }
    return await withProcessing(async () => publish(await editLocal(input,root,dir,frames)))
  } catch (e) {
    if (e instanceof TrialExecutionError || !paidReceipt) throw e
    throw new TrialExecutionError('已记录供应商受理回执，本地取回或渲染未完成。',true,true,paidReceipt)
  } finally { await rm(dir,{recursive:true,force:true}) }
}

export async function assembleTrialVersion(input:{clips:string[];outDir:string;ratio:string;audioMaster?:string;bgmPath?:string;endCard?:TrialEndCard;colorGrade?:TrialColorGrade}) {
  const out = resolve(input.outDir)
  if (!ratios.has(input.ratio) || !input.clips.length || input.clips.length>64) throw new Error('没有可合成的镜头或画幅无效')
  const clips:string[] = []
  let frames = 0
  for (const part of input.clips) {
    const clip = await verifiedFile(out,part)
    const segments=relative(out,clip).split(sep)
    if (segments.length!==3 || segments[0]!=='shots' || !/^[A-Za-z0-9_-]{1,96}$/.test(segments[1])) throw new Error('镜头文件与此版本不一致')
    if (basename(clip)!=='clip.mp4') throw new Error('合成只接受本版已确认的镜头')
    clips.push(clip); frames += await countFrames(clip)
  }
  const temp = await mkdtemp(join(out,'.assemble-'))
  try {
    const final = join(temp,'final.mp4')
    if (input.endCard && (input.endCard.brand?.trim() || input.endCard.endLine?.trim())) {
      const endFrames = Math.round((input.endCard.seconds ?? 2.5) * TRIAL_FPS)
      const tail = join(temp,'endcard.mp4')
      await renderTrialEndCard({lastClip:clips.at(-1)!,out:tail,frames:endFrames,ratio:input.ratio,brand:input.endCard.brand,endLine:input.endCard.endLine})
      clips.push(tail)
      frames += endFrames
    }
    // A parent soundtrack may only come from the sibling version of this owner.
    const audioMaster = input.audioMaster ? await verifiedFile(dirname(out),input.audioMaster) : undefined
    if (audioMaster && basename(audioMaster)!=='final.mp4') throw new Error('音轨必须属于原版成片')
    await assembleTrial({parts:clips,out:final,frames,ratio:input.ratio,audioMaster,bgmPath:input.bgmPath,colorGrade:input.colorGrade})
    await extractTrialFrame(final,0,join(temp,'poster.jpg'))
    await rename(join(temp,'poster.jpg'),join(out,'poster.jpg'))
    await rename(final,join(out,'final.mp4'))
  } finally { await rm(temp,{recursive:true,force:true}) }
}
