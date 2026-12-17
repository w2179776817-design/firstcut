import { closeSync, existsSync, fsyncSync, openSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { dirs, loadSettings } from './config.js'
import { AUDIO_EXT } from './media.js'
import { isOffline } from './operatorModel.js'
import { containerDir, directFile, fail, getContainer, key, locked, newId, now, privateDir, processEpoch, scopeDir, type Container } from './workflowStore.js'
import type { TrialIndexItem, TrialMusic, TrialQuote, TrialScope, TrialShot, TrialState, TrialVersion } from './trialTypes.js'

export type Receipt = {threadId:string;runId:string}
export type Frozen = {model:string;resolution:'480p'|'720p';creditsPerSecond:number;offline:boolean}
export interface BillingLine { lineId:string; shotId:string; threadId:string; runId:string; credits:number }
export interface BillingAudit { digest:string; at:string; entries:BillingLine[] }
export type ReferenceFiles = Record<string, string>
export type Job = {
  referenceProofs?:Record<string,FrameProof>;cutReviewEpoch?:string;referenceFiles?:ReferenceFiles
  overrideReferenceWarnings?:boolean
  quote:TrialQuote;settings:Frozen;maxCredits:number;receipts:Record<string,Receipt>;submitted:Record<string,boolean|null>;billing?:BillingAudit
}
type FrameProof = {shootingNote?:string;file:string; digest:string; verdict:'pass'|'offline'|'blocked'}
export type RecordState = {state:TrialState;jobs:Record<string,Job>;pending?:{settings:Frozen;ownerVersion:number;referenceGeneration?:string;referenceReviews?:string[];referenceFiles?:ReferenceFiles;referenceBases?:ReferenceFiles;referenceProofs?:Record<string,FrameProof>;drawingEpoch?:string;drawingRun?:string;imageInFlight?:{epoch:string;runId:string;artifact?:string}};updatedAt:string}
export function usesTrialProvider(v:TrialVersion,j:Job,shot:TrialShot) {
  return ['create','reroll','insert','erase_subtitle'].includes(v.operation)&&j.quote.affectedShotIds.includes(shot.id)&&!shot.localVideoId&&!j.settings.offline
}
// Partial replacements can retain the original pictures before and after the new segment.
export function mayShareTrialShot(r:RecordState, version:TrialVersion, shot:TrialShot) {
  let current:TrialVersion|undefined=version
  const seen=new Set<string>()
  while(current) {
    if(seen.has(current.id))return false
    seen.add(current.id)
    const source=current.shots.find(s=>s.id===shot.id)
    if(!source || source.localVideoId || Object.values(source.roles??{}).includes('local'))return false
    const q=r.jobs[current.id]?.quote
    if(current.operation==='create')return true
    if(!current.parentId)return false
    if(q?.affectedShotIds.includes(shot.id) && (q.operation==='insert' || (q.operation==='reroll'&&!q.range)))return true
    current=r.state.versions.find(v=>v.id===current!.parentId)
  }
  return false
}
export function hasLocalTrialFailure(v:TrialVersion,j:Job) {
  return v.shots.some(shot=>shot.status==='failed'&&!usesTrialProvider(v,j,shot))
}
export const settings = ():Frozen => {
  const {resolution,creditsPerSecond}=loadSettings().xyq
  return {model:'seedance2.0_fast_vision',resolution,creditsPerSecond,offline:isOffline()}
}
export function trialScope(scope:unknown):TrialScope {
  return scope==='work'||scope==='projects'?scope:fail(404,'创作入口不存在')
}
export function validateOwner(scope:TrialScope,id:string) {
  key(id)
  if (scope==='work'&&!/^filmwork_/.test(id)) fail(404,'此对话没有直接创作空间')
}
export function folder(s:TrialScope,id:string) {return join(containerDir(s,id),'trial')}
export function versionFolder(s:TrialScope,id:string,v:string) {return join(folder(s,id),'versions',key(v))}
export function shotFolder(s:TrialScope,id:string,v:string,shot:string) {return join(versionFolder(s,id,v),'shots',key(shot))}
export const musicName=(id:string)=>id.replace(/^[\w-]{8}_/,'')
export function listMusic():TrialMusic[] {
  if(!existsSync(dirs.music))return []
  const out:TrialMusic[]=[]
  for(const entry of readdirSync(dirs.music,{withFileTypes:true})) {
    if(!entry.isFile()||!AUDIO_EXT.has(extname(entry.name).toLowerCase()))continue
    try{out.push({id:entry.name,name:musicName(entry.name),size:statSync(join(dirs.music,entry.name)).size})}catch{/* ignore vanished track */}
  }
  return out
}
export function resolveMusic(bgmId:string) {
  if(bgmId.includes('\\')||/[\u0000-\u001f]/.test(bgmId)||!AUDIO_EXT.has(extname(bgmId).toLowerCase()))fail(400,'配乐文件无效')
  return {id:bgmId,name:musicName(bgmId),path:directFile(dirs.music,bgmId)}
}
function empty(box:Container):RecordState {
  return {state:{scope:box.scope,ownerId:box.id,title:box.title,revision:0,creditsPerSecond:settings().creditsPerSecond,offline:isOffline(),
    versions:[],ledger:[],events:[],music:listMusic()},jobs:{},updatedAt:box.updatedAt}
}
export function readRecord(box:Container):RecordState {
  validateOwner(box.scope,box.id)
  const dir=folder(box.scope,box.id)
  if (!existsSync(join(dir,'state.json'))) return empty(box)
  const record=JSON.parse(readFileSync(directFile(dir,'state.json'),'utf8')) as RecordState
  if(record.state.scope!==box.scope||record.state.ownerId!==box.id) fail(409,'创作记录归属不一致')
  record.state.title=box.title
  record.state.offline=isOffline()
  record.state.creditsPerSecond=settings().creditsPerSecond
  record.state.music=listMusic()
  const review = record.state.quote?.directorReview
  const pending = record.pending
  if (review?.status === 'ready' && pending && record.state.quote!.shots
    .filter(s => record.state.quote!.affectedShotIds.includes(s.id) && !s.localVideoId)
    .some(s => {
      const grade = review.checks?.find(c => c.shotId === s.id)
      const proof = pending.referenceProofs?.[s.id]
      return !proof || proof.file !== pending.referenceFiles?.[s.id] || !grade || proof.verdict !== grade.verdict ||
        (grade.verdict !== 'pass' && !(pending.settings.offline && isOffline() && grade.verdict === 'offline'))
    })) review.status = 'pending'
  if (review?.status === 'drawing' && record.pending?.drawingEpoch !== processEpoch) {
    review.status = 'failed'
    review.error = '绘图被中断。已完成的图会保留，重新补画缺少的图可能产生生图费用。'
  }
  if (review && record.pending?.imageInFlight?.epoch !== processEpoch) {
    const artifact = record.pending?.imageInFlight?.artifact
    if (artifact && /^[a-f0-9]{64}\.(jpg|review\.json)$/.test(artifact) && !existsSync(join(dir,'director-frames',artifact))) {
      review.status = 'blocked'
      review.error = '上次服务请求已发出，重启后没有找到返回结果。为避免重复计费，已停止。请核实服务记录后重新核对方案。'
    }
    delete review.finishingCurrent
    if (record.pending) delete record.pending.imageInFlight
  }
  const {state,jobs}=record
  for(const v of state.versions) {
    const job=jobs[v.id]
    if (v.cutReview?.status==='checking' && job?.cutReviewEpoch!==processEpoch) {
      v.cutReview = {...v.cutReview,status:'unavailable',retryable:true,note:'上次切点检查中断，成片已保留。可以单独重试检查。'}
    }
    if(!job||(v.status!=='failed'&&v.status!=='unknown'))continue
    if(hasLocalTrialFailure(v,job)||(v.status==='unknown'&&v.shots.every(s=>s.status==='ready')))v.retryableLocal=true
    if(v.status==='unknown'&&!v.providerRecovery&&v.shots.some(s=>s.status==='unknown'&&job.receipts[s.id]&&job.submitted[s.id]===true))
      v.providerRecovery='query'
    // A legacy unknown may still have an accepted or declined journal to read on refresh.
  }
  return record
}
export function readTrialState(scope:TrialScope,id:string):TrialState {
  validateOwner(scope,id)
  return readRecord(getContainer(scope,id)).state
}
function atomic(dir:string,name:string,data:unknown) {
  const tmp=join(dir,newId('commit')+'.tmp')
  writeFileSync(tmp,JSON.stringify(data),{flag:'wx',mode:0o600,flush:true})
  renameSync(tmp,join(dir,name))
}
function indexSummary(r:RecordState):TrialIndexItem {
  const { ownerId,title,currentVersionId,versions,archive }=r.state
  // A list row shows the adopted version's poster, or else the newest finished one.
  const cover=versions.find(v=>v.id===currentVersionId&&v.finalPosterUrl)??versions.findLast(v=>!!v.finalPosterUrl)
  return { id:ownerId,title,updatedAt:r.updatedAt,stage:versions.at(-1)?.status??'draft',currentVersionId,archived:!!archive,group:archive?.group,
    versionCount:versions.length,posterUrl:cover?.finalPosterUrl,ratio:cover?.ratio }
}
function cacheSummary(dir:string,r:RecordState) {
  // An index is replaceable. Disk failures here must not strand a durable authorization.
  try{atomic(dir,'index.json',indexSummary(r))}catch{console.warn('创作目录摘要暂未更新。')}
}
export function repairIndex(r:RecordState) {
  const dir=folder(r.state.scope,r.state.ownerId)
  try{
    const cached=JSON.parse(readFileSync(directFile(dir,'index.json'),'utf8'))
    if(JSON.stringify(cached)===JSON.stringify(indexSummary(r)))return
  }catch{/* Missing or stale cache, the owner record remains authoritative. */}
  cacheSummary(dir,r)
}
export function persist(r:RecordState) {
  const dir=privateDir(folder(r.state.scope,r.state.ownerId))
  r.updatedAt=now()
  atomic(dir,'state.json',r)
  const fd=openSync(dir,'r')
  try {fsyncSync(fd)}finally{closeSync(fd)}
  cacheSummary(dir,r)
}
export function initializeTrial(box:Container) {
  validateOwner(box.scope,box.id)
  if(!existsSync(join(folder(box.scope,box.id),'state.json')))persist(empty(box))
}
export function transaction<T>(s:TrialScope,id:string,fn:(r:RecordState,b:Container)=>T|Promise<T>):Promise<T> {
  validateOwner(s,id)
  return locked(s,id,box=>fn(readRecord(box),box))
}
export function event(r:RecordState,kind:string,detail:string,versionId?:string,shotId?:string) {
  r.state.events.push({kind,detail,at:now(),versionId,shotId})
}
export function indexItems(scope:TrialScope) {
  const items:TrialIndexItem[]=[]
  for(const entry of readdirSync(scopeDir(scope),{withFileTypes:true})) {
    if(!entry.isDirectory()||!/^[A-Za-z0-9_-]{1,96}$/.test(entry.name)||(scope==='work'&&!entry.name.startsWith('filmwork_'))) continue
    const dir=folder(scope,entry.name)
    if(!existsSync(join(dir,'index.json')))continue
    try{
      const item=JSON.parse(readFileSync(directFile(dir,'index.json'),'utf8')) as TrialIndexItem
      if(item.id===entry.name&&typeof item.title==='string'&&typeof item.updatedAt==='string')items.push(item)
    }catch{/* A single damaged summary must not hide other projects. */}
  }
  return items.sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt))
}
export function videoUrl(scope:TrialScope,owner:string,v:string,shot:string,poster=false) {
  return '/api/trial/'+scope+'/'+owner+'/'+(poster?'poster/':'file/')+v+'/'+shot
}
