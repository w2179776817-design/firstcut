import { rootPrompt } from '../../shared/trialStory.js'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import sharp from 'sharp'
import { operatorLanguageModel } from './config.js'
import { drawTrialFrame, reviewTrialFrame, type FrameReviewResult } from './trialDirectorFrames.js'
import { extractTrialFrame, TRIAL_FPS } from './trialRender.js'
import { canvasSize } from './media.js'
import { getTemplate } from './templates.js'
import { isOffline } from './operatorModel.js'
import { folder, mayShareTrialShot, persist, settings, shotFolder, transaction, type Job, type RecordState, type ReferenceFiles } from './trialStore.js'
import type { TrialDirectorReview, TrialQuote, TrialScope, TrialShot, TrialVersion } from './trialTypes.js'
import type { Ratio } from './types.js'
import { directFile, fail, newId, privateDir, processEpoch, selectedAssets, type Container, type ResolvedMedia } from './workflowStore.js'
import { slots } from './workerSlots.js'

type Draw = typeof drawTrialFrame
type Review = typeof reviewTrialFrame
type Progress = NonNullable<TrialDirectorReview['progress']>
const hash = (items:unknown) => createHash('sha256').update(JSON.stringify(items)).digest('hex')
const imageDigest = (file:string) => createHash('sha256').update(readFileSync(file)).digest('hex')
const activeOwners = new Map<string, Promise<void>>()
const withDrawingSlot = slots(2)
const validKey = /^[a-f0-9]{64}$/
const cacheDir = (scope: TrialScope, owner: string) => join(folder(scope, owner), 'director-frames')
export function hasReferenceWork(scope: TrialScope, ownerId: string) {
  return activeOwners.has(scope + '/' + ownerId)
}

const expiry = () => new Date(Date.now() + 10 * 60_000).toISOString()

export function plannedReferenceShots(q: TrialQuote) {
  return q.shots.filter(s => q.affectedShotIds.includes(s.id) && !s.localVideoId)
}

export function referenceFile(scope: TrialScope, owner: string, fileKey: string | undefined) {
  if (!fileKey || !validKey.test(fileKey)) return fail(409, '缺少本镜已确认的参考图，请重新核对。')
  return directFile(cacheDir(scope, owner), fileKey + '.jpg')
}

function reviewable(r: RecordState, box: Container, quoteId: string, upgradeLegacyQuote = false) {
  const q = r.state.quote, pending = r.pending
  if (!q || q.id !== quoteId || !pending || pending.ownerVersion !== box.version || q.revision !== r.state.revision)
    return fail(409, '这份分镜或运行条件已变化，请重新核对。')
  const current=settings()
  if(JSON.stringify(pending.settings)!==JSON.stringify(current)){
    // Only an explicit request to inspect this rehearsal can switch the mode. Pricing,
    // generation model and resolution must still be exactly what the film maker saw.
    if(!upgradeLegacyQuote || !q.directorReview || !pending.settings.offline || current.offline ||
      q.directorReview.status==='drawing' ||
      JSON.stringify({...pending.settings,offline:false})!==JSON.stringify(current))
      return fail(409,'运行条件已变化，请重新核对本次分镜和报价。')
    pending.settings=current
    pending.referenceGeneration=newId('board')
    Object.assign(q,{offline:false})
    q.directorReview={status:'pending',images:[]}
    delete pending.referenceBases
    delete pending.referenceFiles
    delete pending.referenceProofs
    delete pending.referenceReviews
    delete pending.imageInFlight
    delete pending.drawingRun
    delete pending.drawingEpoch
  }
  if (!q.directorReview) {
    if (!upgradeLegacyQuote) return fail(409, '请先为当前报价开启分镜参考图审阅。')
    if (!['create','reroll','insert'].includes(q.operation) || !plannedReferenceShots(q).length)
      return fail(409, '这份方案只在本地剪辑，无需绘制参考图。')
    q.directorReview = {status:'pending',images:[]}
  }
  return { q, review: q.directorReview, pending }
}

function accepted(r:RecordState, q:TrialQuote, shot:TrialShot, allowBlocked = false) {
  const proof=r.pending?.referenceProofs?.[shot.id]
  const check=q.directorReview?.checks?.find(c=>c.shotId===shot.id)
  if (!proof || !check || check.verdict!==proof.verdict || proof.file!==r.pending?.referenceFiles?.[shot.id] ||
    (check.verdict!=='pass' && !(allowBlocked && check.verdict==='blocked') && !(r.pending.settings.offline && isOffline() && check.verdict==='offline')) ||
    !q.directorReview?.images.some(i=>i.shotId===shot.id)) return false
  try { return proof.digest===imageDigest(referenceFile(q.scope,q.ownerId,proof.file)) }
  catch { return false }
}

export function checkReferenceApproval(
  r: RecordState,
  q: TrialQuote,
  approvedId?: string,
  opts?: { skip?: boolean; overrideWarnings?: boolean },
) {
  if (!q.directorReview || opts?.skip) return
  if (opts?.overrideWarnings) {
    if (approvedId !== q.id || (q.directorReview.status !== 'ready' && q.directorReview.status !== 'blocked') ||
      !plannedReferenceShots(q).every(s => accepted(r, q, s, true)))
      fail(409, '还有镜头未生成参考图，请先完成参考图或选择直接开拍。')
    return
  }
  if (approvedId !== q.id || q.directorReview.status !== 'ready' || !plannedReferenceShots(q).every(s=>accepted(r,q,s)))
    fail(409, '请先让导演核对本版每张参考图，再确认按这些图制作。')
}

type FrameSources = Pick<Parameters<Draw>[0],'refs'|'firstAnchor'|'originalReference'|'previousFrame'|'nextFrame'> & {
  castFrames:{shot:number;path:string}[]
}

// An inherited shot can have been approved before a caption or trimming version was created.
function approvedAncestor(r:RecordState, v:TrialVersion, shot:TrialShot):string|undefined {
  let current:TrialVersion|undefined=v
  const seen=new Set<string>()
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    const job=r.jobs[current.id]
    const cached=job?.referenceFiles?.[shot.id]
    if(cached && job.quote.directorReview?.images.some(i=>i.shotId===shot.id)) {
      try {return referenceFile(r.state.scope,r.state.ownerId,cached)} catch {return}
    }
    if(!current.parentId || (['reroll','insert'].includes(current.operation) && job?.quote.affectedShotIds.includes(shot.id)))return
    current=r.state.versions.find(v=>v.id===current!.parentId)
  }
}

async function sourceFrame(r:RecordState, parent:TrialVersion|undefined, target:TrialShot|undefined, frame:number) {
  const shot=parent?.shots.find(s=>s.id===target?.id)
  if(!parent || !shot || !mayShareTrialShot(r,parent,shot))return
  const {scope,ownerId}=r.state
  const dir=shotFolder(scope,ownerId,parent.id,shot.id)
  const clip=join(dir,'clip.mp4')
  if(frame===0 && existsSync(join(dir,'poster.jpg')))return directFile(dir,'poster.jpg')
  if(!existsSync(clip))return frame===0 ? approvedAncestor(r,parent,shot) : undefined
  const directory=privateDir(cacheDir(scope,ownerId))
  const cache=join(directory,hash(['parent-frame',parent.id,shot.id,frame])+'.jpg')
  if(!existsSync(cache)) {
    const work=mkdtempSync(join(directory,'.drawing-'))
    try {
      const temp=join(work,'frame.jpg')
      await extractTrialFrame(directFile(dir,'clip.mp4'),frame,temp)
      await rename(temp,cache)
    } finally {await rm(work,{force:true,recursive:true})}
  }
  return cache
}

// Keep the upload independent of the mutable cache path once these exact bytes have been checked.
export async function videoReference(scope:TrialScope, ownerId:string, shotId:string, job:Job, outDir:string) {
  const file=referenceFile(scope,ownerId,job.referenceFiles?.[shotId])
  const proof=job.referenceProofs?.[shotId]
  if(!proof && !job.quote.directorReview?.checks?.length)return file // previously confirmed, before visual checks
  if(!proof || proof.file!==job.referenceFiles?.[shotId] ||
    !(proof.verdict==='pass'||(job.overrideReferenceWarnings&&proof.verdict==='blocked')||(job.settings.offline&&proof.verdict==='offline')))return fail(409,'缺少本镜已确认的审图记录。')
  const bytes=readFileSync(file)
  if(createHash('sha256').update(bytes).digest('hex')!==proof.digest)return fail(409,'已审核的图发生变化，请重新核对。')
  const copy=join(outDir,'approved-reference.jpg')
  const temp=join(outDir,newId('reference')+'.tmp')
  await writeFile(temp,bytes,{flag:'wx',mode:0o600})
  await rename(temp,copy)
  return copy
}

// When inserts grow a film beyond 16 shots, keep identified cast/product references, nearby
// scenes and an even spread of older scenes. The adapter labels the contact sheet by shot number.
function sampleCast(frames:FrameSources['castFrames'], shots:TrialShot[], current:TrialShot) {
  if(frames.length<=16)return frames
  const picked=new Set<number>()
  const withCast=frames.filter(frame=>Object.values(shots[frame.shot-1].roles).some(role=>['character','subject','product'].includes(role)))
  for(const frame of withCast.filter(f=>shots[f.shot-1].assetIds.some(id=>current.assetIds.includes(id))).reverse().slice(0,8))picked.add(frame.shot)
  for(const frame of withCast.slice(-6))picked.add(frame.shot)
  for(const frame of frames.slice(-3))if(picked.size<16)picked.add(frame.shot)
  const available=frames.filter(frame=>!picked.has(frame.shot))
  const slots=16-picked.size
  for(let i=0;i<slots;i++)picked.add(available[Math.round(i*(available.length-1)/Math.max(1,slots-1))].shot)
  return frames.filter(frame=>picked.has(frame.shot))
}

async function frameSpec(q:TrialQuote, shot:TrialShot, assets:ResolvedMedia[], r:RecordState, digestFor:(path:string)=>string) {
  const index=q.shots.findIndex(s=>s.id===shot.id)
  const parent=r.state.versions.find(v=>v.id===q.versionId)
  const previous=q.shots[index-1], next=q.shots[index+1]
  const selected=shot.assetIds.flatMap(id=>assets.filter(a=>a.id===id && a.kind==='image' && shot.roles[id]!=='local' && q.roles[id]!=='local'))
  const first=selected.find(a=>shot.roles[a.id]==='first_frame')
  const shared=assets.filter(a=>a.kind==='image' && ['character','product','subject'].includes(q.roles[a.id]) && !selected.includes(a)).slice(0,2)
  const refs=[...selected,...shared]
  const castFrames:FrameSources['castFrames']=[]
  for(const [n,earlier] of q.shots.slice(0,index).entries()) {
    if(earlier.localVideoId)continue
    const previousKey=r.pending?.referenceFiles?.[earlier.id]
    const previousCheck=q.directorReview?.checks?.find(c=>c.shotId===earlier.id)
    const updated=previousKey && previousCheck && previousCheck.verdict!=='blocked' ?
      referenceFile(q.scope,q.ownerId,previousKey) : undefined
    const inherited=parent && mayShareTrialShot(r,parent,earlier) ? approvedAncestor(r,parent,earlier) : undefined
    if(updated || inherited)castFrames.push({shot:n+1,path:(updated ?? inherited)!})
  }
  const lastFrame=(s:TrialShot)=>Math.max(0,(s.timelineFrames??Math.round(s.seconds*TRIAL_FPS))-1)
  const previousFrame=previous && !previous.localVideoId
    ? (q.affectedShotIds.includes(previous.id) ? castFrames.find(f=>f.shot===index)?.path : await sourceFrame(r,parent,previous,lastFrame(previous))) : undefined
  const range=q.operation==='reroll' ? q.range : undefined
  const source:FrameSources={
    refs:refs.map(a=>a.path),castFrames:sampleCast(castFrames,q.shots,shot),
    firstAnchor:castFrames[0]?.path ?? refs.find(a=>(shot.roles[a.id]||q.roles[a.id])==='character')?.path,
    previousFrame:range && range.start>0 ? await sourceFrame(r,parent,shot,Math.round(range.start*TRIAL_FPS)-1) : previousFrame,
    nextFrame:range && range.end*TRIAL_FPS<=lastFrame(shot) ? await sourceFrame(r,parent,shot,Math.round(range.end*TRIAL_FPS)) :
      await sourceFrame(r,parent,next,0),
    originalReference:first?.path ?? (q.operation==='reroll' ? await sourceFrame(r,parent,shot,Math.round((range?.start??0)*TRIAL_FPS)) : undefined),
  }
  const template=q.templateId && q.templateId!=='auto' ? getTemplate(q.templateId) : undefined
  const bible=q.bible
  const prompt=[
    '画一张可以开拍的单幅分镜参考图，呈现本镜开头的人物、姿势、构图和光线。不要添加拼图、旁注、水印或未要求的字。',
    '全片创作要求：'+(parent ? rootPrompt(r.state.versions,parent)+'；本次修改：'+q.prompt : q.prompt),
    bible?.storyArc && '全片故事与情绪走向：'+bible.storyArc,
    bible?.characterLock && '人物与核心主体锁定：'+bible.characterLock,
    bible?.visualTone && '全片色调与光线锁定：'+bible.visualTone,
    bible?.forbidden && '全片严禁事项（优先级高于任何模板）：'+bible.forbidden,
    q.operation==='reroll' && parent && '原镜拍摄安排（与本次要求冲突处以本次要求为准）：'+(parent.shots.find(s=>s.id===shot.id)?.prompt ?? ''),
    template && (!bible?.forbidden || !bible.forbidden.includes(template.name)) && '画面风格：'+template.name+'。视觉与光线：'+template.look+'。机位：'+template.camera+'。',
    '镜头在全片中的顺序：'+(index+1)+'/'+q.shots.length,
    previous && '上一镜安排：'+previous.prompt,
    previous && !source.previousFrame && '没有提供上一镜的画面，只能参考文字。',
    next && !q.affectedShotIds.includes(next.id) && '下一镜安排：'+next.prompt,
    next && !q.affectedShotIds.includes(next.id) && !source.nextFrame && '没有提供下一镜的画面，只能参考文字。',
    '此镜的动作、情绪与承接：'+shot.prompt,
    ...refs.map((a,i)=>'图'+(i+1)+'：'+a.name+'，用途 '+(shot.roles[a.id]||q.roles[a.id]||'画面参考')+'。'),
  ].filter(Boolean).join('\n')
  const model=operatorLanguageModel()
  const mode=isOffline() ? 'offline' : [model.model,model.baseUrl]
  const paths=[...source.refs,source.firstAnchor,source.previousFrame,source.nextFrame,source.originalReference,...source.castFrames.map(f=>f.path)]
  const digests=new Map([...new Set(paths.filter((p):p is string=>!!p))].map(p=>[p,digestFor(p)]))
  const signature=hash(['director-frames-v3',mode,q.ratio,q.templateId,prompt,paths.map(p=>p && digests.get(p)),source.castFrames.map(f=>f.shot)])
  const key=first ? hash(['fixed-cover-v4',q.ratio,digests.get(first.path)]) : hash(['draw',signature])
  return {source,first,prompt,signature,key}
}

async function materialize(q:TrialQuote, key:string, first:string|undefined, draw:()=>Promise<void>, raw:string) {
  const dir=privateDir(cacheDir(q.scope,q.ownerId))
  const target=join(dir,key+'.jpg')
  if(!existsSync(target)){
    if(!first)await draw()
    const {w,h}=canvasSize(q.ratio as Ratio)
    const ready=join(raw,'normalized.jpg')
    // Always fill the target canvas cleanly (cover) so Seedance first_frame never inherits ugly gray letterbox bars.
    await sharp(first ?? join(raw,'drawn.jpg'),{limitInputPixels:36_000_000,pages:1})
      .rotate().flatten({background:'#fff'}).resize(w,h,{fit:'cover'}).jpeg({quality:90}).toFile(ready)
    await rename(ready,target)
  }
  return referenceFile(q.scope,q.ownerId,key)
}

// Keep approved history and the recent unused cache for amended proposals.
async function trimCache(r: RecordState) {
  const dir = cacheDir(r.state.scope, r.state.ownerId)
  if (!existsSync(dir)) return
  const keep = new Set(Object.values(r.jobs).flatMap(j => Object.values(j.referenceFiles ?? {})))
  for (const k of [...Object.values(r.pending?.referenceFiles ?? {}),...Object.values(r.pending?.referenceBases ?? {})]) keep.add(k)
  const entries = await readdir(dir,{withFileTypes:true})
  // Draws for this owner are serialized; remaining temporary directories belong to interrupted runs.
  for (const entry of entries) {
    if (entry.isDirectory() && /^\.drawing-[A-Za-z0-9]{6}$/.test(entry.name))
      await rm(join(dir,entry.name), {recursive:true,force:true})
  }
  const keepReviews=new Set(r.pending?.referenceReviews??[])
  for(const [suffix,limit,protectedKeys] of [['.jpg',64,keep],['.review.json',128,keepReviews]] as const) {
    const spare=entries.filter(e=>e.isFile()&&e.name.endsWith(suffix)).map(e=>e.name)
      .filter(name=>validKey.test(name.slice(0,-suffix.length)) && !protectedKeys.has(name.slice(0,-suffix.length)))
    if(spare.length<=limit)continue
    const dated=await Promise.all(spare.map(async name=>({name,at:(await stat(directFile(dir,name))).mtimeMs})))
    dated.sort((a,b)=>b.at-a.at)
    await Promise.all(dated.slice(limit).map(f=>rm(directFile(dir,f.name),{force:true})))
  }
}

function ownsDraw(r: RecordState, q: TrialQuote, runId: string) {
  return r.state.quote?.id === q.id && r.state.quote.directorReview?.status === 'drawing' && r.pending?.drawingRun === runId
}

async function drawMissing(q:TrialQuote, runId:string, generation:string, draw:Draw, inspect:Review) {
  const {scope,ownerId}=q
  const dir=privateDir(cacheDir(scope,ownerId))
  const digests=new Map<string,string>()
  const digestFor=(path:string)=>{
    const value=digests.get(path)??imageDigest(path)
    digests.set(path,value)
    return value
  }
  // Attach progress and the expected result before handing an operation to a service.
  const begin=(progress:Progress,artifact?:string,keepReview?:string)=>transaction(scope,ownerId,(r,box)=>{
    if(!ownsDraw(r,q,runId))return false
    const {review,pending}=reviewable(r,box,q.id)
    if(keepReview && !pending.referenceReviews?.includes(keepReview)){
      pending.referenceReviews??=[]
      pending.referenceReviews.push(keepReview)
    }
    review.progress=progress
    if(artifact)pending.imageInFlight={epoch:processEpoch,runId,artifact}
    persist(r)
    return true
  })
  const finish=(write:(r:RecordState,review:TrialDirectorReview)=>void)=>transaction(scope,ownerId,(r,box)=>{
    if(r.state.quote?.id!==q.id || r.pending?.referenceGeneration!==generation)return
    const {review,pending,q:current}=reviewable(r,box,q.id)
    if(pending.imageInFlight?.runId===runId){
      delete pending.imageInFlight
      delete review.finishingCurrent
    }
    write(r,review)
    current.expiresAt=expiry()
    persist(r)
  })
  for(const shot of plannedReferenceShots(q)) {
    const snapshot=await transaction(scope,ownerId,(r,box)=>{
      if(!ownsDraw(r,q,runId))return
      const {q:current,pending}=reviewable(r,box,q.id)
      return {r,assets:selectedAssets(box,q.assetIds),current,complete:accepted(r,current,shot),
        priorBase:pending.referenceBases?.[shot.id] ?? pending.referenceFiles?.[shot.id]}
    })
    if(!snapshot)return
    if(snapshot.complete)continue
    const spec=await frameSpec(snapshot.current,shot,snapshot.assets,snapshot.r,digestFor)
    const base=spec.first ? spec.key : snapshot.priorBase ?? spec.key
    const progress=(stage:Progress['stage'],reason?:string):Progress=>({shotId:shot.id,stage,...(reason?{reason}:{})})
    const picture=async(key:string,correction?:string,original?:string)=>{
      const state=progress(correction?'redrawing':'drawing',correction)
      const target=join(dir,key+'.jpg')
      const first=spec.first?.path
      const file=await withDrawingSlot(async()=>{
        if(!await begin(state,existsSync(target)||first?undefined:key+'.jpg'))return
        const work=mkdtempSync(join(dir,'.drawing-'))
        try {
          return await materialize(q,key,first,()=>draw({...spec.source,
            refs:original?[...spec.source.refs,original]:spec.source.refs,
            prompt:correction?spec.prompt+'\n最后一张素材图是本镜上次的画面。只修正以下问题，保留其余细节：'+correction:spec.prompt,
            ratio:q.ratio as Ratio,out:join(work,'drawn.jpg')}),work)
        } finally {await rm(work,{force:true,recursive:true})}
      })
      if(!file)return
      const bytesHash=digestFor(file)
      await finish((r,review)=>{
        const pending=r.pending!
        pending.referenceBases??={}
        pending.referenceFiles??={}
        pending.referenceBases[shot.id]=base
        pending.referenceFiles[shot.id]=key
        const url='/api/trial/'+scope+'/'+ownerId+'/references/'+q.id+'/'+shot.id+'?v='+bytesHash
        review.images=[...review.images.filter(i=>i.shotId!==shot.id),{shotId:shot.id,url}]
      })
      return file
    }
    const grade=async(file:string,reason?:string)=>{
      const digest=imageDigest(file)
      const id=hash(['inspection-v3',spec.signature,digest,!!spec.first,!!reason])
      const name=id+'.review.json'
      const path=join(dir,name)
      const result=await withDrawingSlot(async()=>{
        if(!await begin(progress('reviewing',reason),existsSync(path)?undefined:name,id))return
        if(existsSync(path))return JSON.parse(readFileSync(directFile(dir,name),'utf8')) as FrameReviewResult
        const result=await inspect({...spec.source,image:file,prompt:spec.prompt,fixedFirstFrame:!!spec.first})
        if(result.verdict==='offline'&&!isOffline())throw Error('在线导演没有返回看图结果。')
        const temp=join(dir,newId('inspection')+'.tmp')
        await writeFile(temp,JSON.stringify(result),{flag:'wx',mode:0o600,flush:true})
        await rename(temp,path)
        return result
      })
      if(result)await finish(()=>{})
      return result && {result,digest,id}
    }
    // Always resume from the immutable initial candidate and its cached critique. This keeps the
    // correction budget at one even after a service error, pause or application restart.
    let key=base, file=await picture(base)
    if(!file)return
    let checked=await grade(file)
    if(!checked)return
    let redrawn=false
    let originalIssue:string|undefined
    if(checked.result.verdict==='revise'&&!spec.first) {
      originalIssue=checked.result.reason
      const reason=checked.result.correction || originalIssue
      key=hash(['correction-v2',base,checked.id,reason])
      file=await picture(key,reason,file)
      if(!file)return
      checked=await grade(file,checked.result.reason)
      if(!checked)return
      redrawn=true
    }
    const outcome=checked.result
    const verdict=outcome.verdict==='revise'?'blocked':outcome.verdict
    const reason=verdict==='blocked' && spec.first ? '指定首帧已保留，请调整分镜或更换首帧。'+outcome.reason :
      (verdict==='blocked' && redrawn ? '这一镜已重画一次，仍未通过。'+outcome.reason : originalIssue ? '最初发现：'+originalIssue+'。重画后：'+outcome.reason : outcome.reason)
    const digest=checked.digest
    await finish((r,review)=>{
      const proof={file:key,verdict,digest,...(verdict==='pass' && outcome.shootingNote?.trim() ?
        {shootingNote:outcome.shootingNote.trim().slice(0,320)} : {})}
      r.pending!.referenceProofs??={}
      r.pending!.referenceProofs[shot.id]=proof
      review.checks=[...(review.checks??[]).filter(c=>c.shotId!==shot.id),{shotId:shot.id,verdict,reason,redrawn}]
      if(verdict==='blocked'){
        review.status='blocked'
        review.error=reason
        delete r.pending!.drawingRun
        delete r.pending!.drawingEpoch
      }
      delete review.progress
    })
    if(verdict==='blocked')return
  }
  await transaction(scope,ownerId,async(r,box)=>{
    if(!ownsDraw(r,q,runId))return
    const {q:current,review,pending}=reviewable(r,box,q.id)
    if(!plannedReferenceShots(current).every(s=>accepted(r,current,s)))throw Error('有镜头缺少检查结果。')
    review.status='ready'
    delete review.error
    delete review.progress
    delete pending.drawingEpoch
    delete pending.drawingRun
    current.expiresAt=expiry()
    persist(r)
  })
}

export async function startReferenceReview(scope:TrialScope,ownerId:string,quoteId:string,draw:Draw=drawTrialFrame,inspect:Review=reviewTrialFrame) {
  return transaction(scope,ownerId,(r,box) => {
    const {q,review,pending} = reviewable(r,box,quoteId,true)
    if (review.status === 'drawing' || review.status === 'blocked') return q
    if (Date.parse(q.expiresAt) <= Date.now()) return fail(409, '这份报价已过期，请重新核对。')
    if (review.status === 'ready' && plannedReferenceShots(q).every(s=>accepted(r,q,s))) return q
    review.status = 'drawing'
    delete review.finishingCurrent
    delete review.error
    const runId = newId('draw')
    const generation=pending.referenceGeneration??=newId('board')
    pending.drawingEpoch = processEpoch
    pending.drawingRun = runId
    q.expiresAt = expiry()
    persist(r)
    const owner = scope + '/' + ownerId
    const running = (activeOwners.get(owner) ?? Promise.resolve()).then(() => drawMissing(q,runId,generation,draw,inspect)).catch(async (err: unknown) => {
      await transaction(scope,ownerId,r => {
        const current = r.state.quote
        if (current?.id !== q.id || !current.directorReview || !r.pending) return
        if (r.pending.imageInFlight?.runId === runId) {
          delete r.pending.imageInFlight
          delete current.directorReview.finishingCurrent
          if (!ownsDraw(r,q,runId)) { persist(r); return }
        }
        if (!ownsDraw(r,q,runId)) return
        current.directorReview.status = 'failed'
        current.directorReview.error = err instanceof Error && err.message.includes('尚未配置')
          ? '工作室尚未配置分镜图服务，请联系管理员。已经完成的图会保留。'
          : '画图或看图服务没有完成这一步。已完成的图和检查记录会保留，可从这里继续。'
        delete r.pending.drawingEpoch
        delete r.pending.drawingRun
        current.expiresAt = expiry()
        persist(r)
      }).catch(() => undefined)
    }).finally(async () => {
      // Also bound abandoned proposals, repeated blockages and transient failures. Pending
      // candidates and critiques, plus pictures on every confirmed version, stay protected.
      await transaction(scope,ownerId,r=>trimCache(r)).catch(()=>undefined)
      if (activeOwners.get(owner) === running) activeOwners.delete(owner)
    })
    activeOwners.set(owner,running)
    return q
  })
}

export async function stopReferenceReview(scope: TrialScope, ownerId: string, quoteId: string) {
  return transaction(scope,ownerId,(r,box) => {
    const {q,review,pending} = reviewable(r,box,quoteId)
    if (review.status === 'paused' || review.status === 'ready') return q
    if (review.status !== 'drawing') return fail(409, '这份分镜当前没有正在绘制的图。')
    review.status = 'paused'
    if (pending.imageInFlight) review.finishingCurrent = true
    delete pending.drawingEpoch
    delete pending.drawingRun
    q.expiresAt = expiry()
    persist(r)
    return q
  })
}

export function reviewedMedia(r: RecordState, quoteId: string, shotId: string, expectedFile?:string) {
  const job = Object.values(r.jobs).find(job => job.quote.id === quoteId)
  const current = r.state.quote?.id === quoteId
  const q = current ? r.state.quote : job?.quote
  const files: ReferenceFiles | undefined = current ? r.pending?.referenceFiles : job?.referenceFiles
  if (!q?.directorReview?.images.some(image => image.shotId === shotId)) return fail(404, '这份分镜还没有该镜的参考图。')
  const file=referenceFile(q.scope,q.ownerId,files?.[shotId])
  if(expectedFile!==undefined && imageDigest(file)!==expectedFile)return fail(404, '本镜参考图已经更新。')
  return file
}
