import { existsSync, linkSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isOffline } from './operatorModel.js'
import { loadSettings } from './config.js'
import { brandProductionDefaults } from './brandMemory.js'
import { slots, withVideoProvider } from './workerSlots.js'
import { getTemplate } from './templates.js'
import { directFile, getContainer, scopeDir, privateDir, selectedAssets } from './workflowStore.js'
import { assembleTrialVersion, executeTrialShot, readTrialSubmission, TrialExecutionError, TrialProviderPaused, type TrialWorkerInput } from './trialWorker.js'
import { extractTrialFrame, TRIAL_FPS } from './trialRender.js'
import { event,folder,hasLocalTrialFailure,persist,readRecord,repairIndex,shotFolder,transaction,usesTrialProvider,versionFolder,videoUrl,type Job,type Receipt,type RecordState } from './trialStore.js'
import { videoReference } from './trialReferences.js'
import { inspectTrialCuts } from './trialCutReview.js'
import { snapshotTrialMusic } from './trialMusic.js'
import type {TrialScope,TrialShot,TrialVersion} from './trialTypes.js'

const active=new Set<string>()
const {concurrency}=loadSettings().xyq
const withProcessing=slots(concurrency)
const paid=(op:string)=>['create','reroll','insert'].includes(op)
const ledgerFor=(r:RecordState,v:TrialVersion)=>r.state.ledger.find(l=>l.versionId===v.id)!
function stageDetail(phase:string,shotIndex:number) {
  const num='镜头 '+String(shotIndex+1).padStart(2,'0')
  if(phase==='submitting')return num+' 正在提交生成'
  if(phase==='generating')return num+' 正在生成画面'
  if(phase==='retrieving')return num+' 已取回素材，正在整理'
  if(phase==='ready')return num+' 已就绪'
  return num+' 状态更新'
}
function publicReady(scope:TrialScope,id:string,v:string,s:TrialShot) {
  s.status='ready';delete s.error
  s.url=videoUrl(scope,id,v,s.id);s.posterUrl=videoUrl(scope,id,v,s.id,true)
}
function restoreWindow(dir:string) {
  if(!existsSync(join(dir,'source-window.json')))return
  for(const name of ['clip.mp4','source.mp4','poster.jpg'])directFile(dir,name)
  const meta=JSON.parse(readFileSync(directFile(dir,'source-window.json'),'utf8')) as Record<string,number>
  if(!['sourceFrames','timelineFrames','sourceStartFrame'].every(i=>Number.isInteger(meta[i])&&meta[i]>=0)||!meta.timelineFrames)throw Error('帧窗口未完成')
  return {sourceFrames:meta.sourceFrames,sourceStartFrame:meta.sourceStartFrame,timelineFrames:meta.timelineFrames}
}

async function resolveChainedPrevFrame(
  scope: TrialScope,
  id: string,
  v: TrialVersion,
  prevShot: TrialShot,
  dir: string,
): Promise<string> {
  const prevDir = shotFolder(scope, id, v.id, prevShot.id)
  const prevClip = directFile(prevDir, 'clip.mp4')
  const lastFrame = Math.max(0, (prevShot.timelineFrames ?? Math.round(prevShot.seconds * TRIAL_FPS)) - 1)
  const dest = join(dir, 'chained-prev-last.jpg')
  await extractTrialFrame(prevClip, lastFrame, dest)
  return dest
}

async function one(
  scope:TrialScope,
  id:string,
  v:TrialVersion,
  j:Job,
  shot:TrialShot,
  shotIndex:number,
  base:TrialVersion|undefined,
  retryLocal:boolean,
  waitPrevious?: Promise<'ready' | 'paused' | 'failed'>,
): Promise<'ready' | 'paused' | 'failed'> {
  const remote=usesTrialProvider(v,j,shot)
  if(shot.status==='ready')return 'ready'
  if(shot.status==='failed'&&(!retryLocal||remote))return 'failed'
  const previous=base?.shots.find(s=>s.id===shot.id)
  const affected=j.quote.affectedShotIds.includes(shot.id)&&j.quote.operation!=='reorder'
  const previousDir=previous&&base?shotFolder(scope,id,base.id,shot.id):undefined
  const mutate=(fn:(r:RecordState,s:TrialShot,j:Job)=>void)=>transaction(scope,id,r=>{
    const target=r.state.versions.find(ver=>ver.id===v.id)!.shots.find(s=>s.id===shot.id)!
    fn(r,target,r.jobs[v.id]);persist(r)
  })
  const onStage:TrialWorkerInput['onStage']=(phase,providerReceipt)=>mutate((r,s,job)=>{
    s.status=phase
    delete s.error
    if(providerReceipt){job.receipts[s.id]=providerReceipt;job.submitted[s.id]=true}
    const idx=Math.max(0,v.shots.findIndex(x=>x.id===s.id))
    event(r,phase,stageDetail(phase,idx),v.id,s.id)
  })
  let receipt:Receipt|undefined
  let verifiedUnsubmitted=false
  try {
    const dir=privateDir(shotFolder(scope,id,v.id,shot.id))
    if(remote) {
      const submitted=j.submitted[shot.id]
      const submission=await readTrialSubmission(dir,j.receipts[shot.id],submitted)
      if(submission?.state==='declined')
        throw new TrialExecutionError('供应商明确未受理本次提交。',false,false)
      if(submission?.state==='accepted')receipt=submission.receipt
      else if(submission?.state==='intent'||submitted!==undefined||shot.status!=='queued')
        throw new TrialExecutionError('提交结果待核实；没有原回执，不会重新下单。',true,null)
      verifiedUnsubmitted=!receipt
    }
    let window=restoreWindow(dir)
    if(!affected&&!window&&previousDir) {
      for(const name of ['clip.mp4','poster.jpg','source.mp4','caption-base.mp4','replacement.mp4','source-window.json']){
        if(!existsSync(join(previousDir,name)))continue
        const file=directFile(previousDir,name)
        if(!existsSync(join(dir,name)))linkSync(file,join(dir,name))
      }
      window=restoreWindow(dir)
      if(!window)throw Error('原镜头文件不完整')
    }
    if(!window) {
      // If this shot explicitly chains from the real last frame of shot i-1, wait for shot i-1 first.
      let chainedFirstFrame: string | undefined
      if (!receipt && affected && paid(v.operation) && !shot.localVideoId && shot.chainFromPrevious && shotIndex > 0) {
        const prevOutcome = waitPrevious ? await waitPrevious : 'ready'
        if (prevOutcome === 'paused') throw new TrialProviderPaused()
        const latestState = await transaction(scope, id, r => r.state.versions.find(ver => ver.id === v.id)!)
        const prevShot = latestState.shots[shotIndex - 1]
        if (prevOutcome !== 'ready' || prevShot?.status !== 'ready') {
          throw new TrialExecutionError('上一镜尚未成功，无法提取末帧衔接本镜；本镜未提交生成，不扣费。', false, false)
        }
        if (!prevShot.localVideoId) {
          chainedFirstFrame = await withProcessing(() => resolveChainedPrevFrame(scope, id, latestState, prevShot, dir))
        }
      }
      if(remote&&!receipt&&isOffline())throw new TrialProviderPaused()
      if(receipt&&(shot.status!=='generating'||!j.receipts[shot.id]))await onStage('generating',receipt)
      const source=previousDir&&previous?{path:directFile(previousDir,'clip.mp4'),rawPath:directFile(previousDir,'source.mp4'),
        seconds:previous.seconds,sourceStartFrame:previous.startFrame??0,sourceFrames:previous.sourceFrames}:undefined
      const inputs=paid(v.operation)&&!receipt?selectedAssets(getContainer(scope,id),shot.assetIds):[]
      const brandCaption=brandProductionDefaults().captionStyle
      const fallbackCaption=brandCaption==='cinema'||brandCaption==='bold'?brandCaption:undefined
      const captionStyle=v.templateId&&v.templateId!=='auto'?getTemplate(v.templateId).captionStyle:fallbackCaption
      const execute=async()=>{
        const reviewed=!receipt && affected && paid(v.operation) && !shot.localVideoId && j.quote.directorReview
          ? await videoReference(scope,id,shot.id,j,dir).catch(()=>{
            throw new TrialExecutionError('没有取得与已审核画面一致的参考图，请重新核对本镜。本镜尚未提交视频生成。',false,false)
          }) : undefined
        const shootingNote = reviewed ? j.referenceProofs?.[shot.id]?.shootingNote : undefined
        return executeTrialShot({
          scope,ownerId:id,versionId:v.id,operation:v.operation,shot,ratio:v.ratio,captionStyle,
          resolution:j.settings.resolution,model:j.settings.model,offline:j.settings.offline,
          reviewedReference:reviewed,chainedFirstFrame,referenceMode:j.quote.referenceMode,
          bible:v.bible,shootingNote,hasBgm:Boolean(v.bgmId),
          media:inputs,outDir:dir,range:j.quote.range,source,receipt,
          keepOriginalAudio:j.quote.keepOriginalAudio,onStage,withProcessing,
        })
      }
      window=remote?await withVideoProvider(execute):await execute()
    }
    const meta=window
    await mutate((_r,s,job)=>{
      if(receipt){job.receipts[s.id]=receipt;job.submitted[s.id]=true}
      s.sourceFrames=meta.sourceFrames;s.timelineFrames=meta.timelineFrames
      s.startFrame=meta.sourceStartFrame;s.endFrame=s.startFrame+s.timelineFrames
      publicReady(scope,id,v.id,s)
    })
    return 'ready'
  }catch(err){
    if(err instanceof TrialProviderPaused) {
      await mutate((_r,s,job)=>{
        // Clean queued work must stay queued, with no submission marker. An accepted
        // receipt must never be converted to a new submission when the service returns.
        if(err.receipt){job.receipts[s.id]=err.receipt;job.submitted[s.id]=true;s.status='unknown'}
        s.error=err.message
      })
      return 'paused'
    }
    const known=err instanceof TrialExecutionError?err:undefined
    await mutate((r,s,job)=>{
      const accepted=known?.receipt??receipt
      if(accepted)job.receipts[s.id]=accepted
      if(remote){
        if(known)job.submitted[s.id]=known.submitted
        else if(job.receipts[s.id]||job.submitted[s.id]===true)job.submitted[s.id]=true
        else job.submitted[s.id]=verifiedUnsubmitted&&s.status==='queued'?false:null
      }
      const ambiguous=known?.uncertain??(remote&&job.submitted[s.id]!==false)
      s.status=ambiguous?'unknown':'failed'
      s.error=known?.message??'镜头处理未完成。'
      event(r,s.status,s.error,v.id,s.id)
    })
    return 'failed'
  }
}
async function run(scope:TrialScope,id:string,versionId:string,retryLocal:boolean) {
  const snapshot=await transaction(scope,id,r=>{
    const v=r.state.versions.find(x=>x.id===versionId)
    if(!v||v.status==='ready')return
    const job=r.jobs[v.id]
    if(!job)return
    const retryingLocal=retryLocal&&hasLocalTrialFailure(v,job)
    if(v.status==='failed'&&!retryingLocal)return
    if(v.status==='paused'&&isOffline()&&!retryingLocal)return
    v.status='working';delete v.error;delete v.providerRecovery;delete v.retryableLocal;persist(r)
    return {v,j:job,parent:r.state.versions.find(p=>p.id===v.parentId)}
  })
  if(!snapshot)return
  const {v,j,parent}=snapshot
  // Dependency-aware parallel scheduling: unchained shots run in parallel,
  // while any shot with chainFromPrevious waits for shot i-1 to finish so it can use shot i-1's real last frame!
  const promises: Promise<'ready' | 'paused' | 'failed'>[] = []
  for (let i = 0; i < v.shots.length; i++) {
    const s = v.shots[i]
    const prevPromise = s.chainFromPrevious && i > 0 ? promises[i - 1] : undefined
    promises.push(one(scope, id, v, j, s, i, parent, retryLocal, prevPromise))
  }
  const outcomes=await Promise.allSettled(promises)
  if(outcomes.some(result=>result.status==='rejected'))throw Error('有镜头的本地状态未能保存')
  const state=await transaction(scope,id,r=>r.state.versions.find(x=>x.id===v.id)!)
  const paused=outcomes.some(result=>result.status==='fulfilled'&&result.value==='paused')
  const all=state.shots.every(s=>s.status==='ready')
  let assembled=false
  let assemblyDetail=''
  if(all)try {
    const dir=privateDir(versionFolder(scope,id,v.id))
    const preserve=Boolean(parent&&(v.operation==='crop'||v.operation==='caption'||v.operation==='grade'||v.operation==='erase_subtitle'||(v.operation==='reroll'&&j.quote.keepOriginalAudio!==false))&&(v.bgmId??'')===(parent.bgmId??'')&&JSON.stringify(v.endCard??null)===JSON.stringify(parent.endCard??null))
    const bgmPath=v.bgmId?snapshotTrialMusic(scope,id,v.bgmId):undefined
    await withProcessing(()=>assembleTrialVersion({clips:state.shots.map(s=>directFile(shotFolder(scope,id,v.id,s.id),'clip.mp4')),
      ratio:v.ratio,outDir:dir,audioMaster:preserve?directFile(versionFolder(scope,id,parent!.id),'final.mp4'):undefined,
      bgmPath,endCard:v.endCard,colorGrade:v.colorGrade}))
    assembled=true
  }catch(err){
    const raw=err instanceof Error?(err.stack||err.message):String(err)
    console.error('[trialQueue] 成片合成失败',{scope,id,versionId:v.id,error:raw})
    if(/ENOSPC/i.test(raw))assemblyDetail='磁盘空间不足'
    else if(/font|字体/i.test(raw))assemblyDetail='字幕或落版字体不可用'
    else if(/bgm|music|配乐|audio/i.test(raw))assemblyDetail='配乐或音轨处理异常'
    else if(/ffmpeg|ffprobe/i.test(raw))assemblyDetail='本地转码工具执行失败'
    else assemblyDetail='本地合成发生异常'
  }
  if (assembled) await inspectTrialCuts(scope,id,v.id)
  await transaction(scope,id,r=>{
    const row=r.state.versions.find(x=>x.id===v.id)!
    const ledger=ledgerFor(r,row)
    const job=r.jobs[v.id]
    const remoteShots=row.shots.filter(s=>usesTrialProvider(row,job,s))
    if(assembled){
      row.status='ready';delete row.error;delete row.retryableLocal
      row.finalUrl=videoUrl(scope,id,v.id,'final');row.finalPosterUrl=videoUrl(scope,id,v.id,'final',true)
    }else{
      row.status=paused?'paused':all||row.shots.some(s=>s.status==='unknown')?'unknown':'failed'
      row.error=paused?'工作室当前离线，已保留原进度。在线服务恢复后会继续这张确认单；已受理镜头不会重新下单。稍后重新打开此作品即可查看。':all?'镜头已就绪，成片合成待恢复'+(assemblyDetail?'（'+assemblyDetail+'）':'')+'。':row.status==='unknown'?'部分镜头等待核实原任务。':'部分镜头处理失败。'
      if(all||hasLocalTrialFailure(row,job))row.retryableLocal=true
      else delete row.retryableLocal
      const unresolved=remoteShots.filter(s=>s.status==='unknown')
      if(unresolved.length) {
        const canQuery=unresolved.some(s=>job.receipts[s.id]&&job.submitted[s.id]===true)
        row.providerRecovery=canQuery?'query':'verify'
      }
    }
    const noSpend=j.settings.offline||(!row.estimatedCredits && row.operation!=='erase_subtitle')
    const allDeclined=remoteShots.length>0&&remoteShots.every(s=>job.submitted[s.id]===false)
    if (!job.billing) {
      row.actualCredits=noSpend||allDeclined?0:null
      ledger.actualCredits=row.actualCredits
      ledger.status=row.actualCredits===null?'unknown':assembled?'settled':'released'
    }
    event(r,row.status,assembled?'候选版已就绪，可比较或采纳。':row.error!,row.id)
    persist(r)
  })
}
export function schedule(scope:TrialScope,id:string,v:string,retryLocal=false) {
  const key=scope+'/'+id+'/'+v
  if(active.has(key))return
  active.add(key)
  setImmediate(()=>{void run(scope,id,v,retryLocal).catch(async()=>{
    await transaction(scope,id,r=>{
      const row=r.state.versions.find(x=>x.id===v)
      if(row&&row.status!=='ready'){
        row.status='unknown';row.error='制作状态待核实，请刷新原任务。'
        if (!r.jobs[v]?.billing) ledgerFor(r,row).status='unknown'
        persist(r)
      }
    }).catch(()=>undefined)
  }).finally(()=>active.delete(key))})
}
export function resumeOwner(scope:TrialScope,id:string,explicit=false,versionId?:string) {
  const r=readRecord(getContainer(scope,id))
  if(!explicit)repairIndex(r)
  for(const v of r.state.versions){
    if(versionId&&versionId!==v.id)continue
    const job=r.jobs[v.id]
    const automatic=v.status==='queued'||v.status==='working'||(v.status==='paused'&&!isOffline())
    const manual=v.status==='unknown'||((v.status==='failed'||v.status==='paused')&&job&&hasLocalTrialFailure(v,job))
    if(automatic||(explicit&&manual))schedule(scope,id,v.id,explicit)
  }
}
export function resumeTrials() {
  for(const scope of ['work','projects'] as const){
    for(const entry of readdirSync(scopeDir(scope),{withFileTypes:true})) {
      if(!entry.isDirectory()||!/^[A-Za-z0-9_-]{1,96}$/.test(entry.name))continue
      try{
        // Index files are a listing cache. Recovery considers every version in the authoritative record.
        if(existsSync(join(folder(scope,entry.name),'state.json')))resumeOwner(scope,entry.name)
      }catch{console.warn('一个制作空间暂时无法恢复，其余空间将继续处理。')}
    }
  }
}
