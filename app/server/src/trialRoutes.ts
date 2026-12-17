import { statSync } from 'node:fs'
import { z } from 'zod'
import type { FastifyInstance,FastifyRequest } from 'fastify'
import { key, newId, now, directFile, fail } from './workflowStore.js'
import { sendMedia } from './workflowMedia.js'
import { trialDisposition } from './trialDownload.js'
import { snapshotTrialMusic } from './trialMusic.js'
import { validateTrialLocalVideos } from './trialWorker.js'
import type { drawTrialFrame, reviewTrialFrame } from './trialDirectorFrames.js'
import { checkReferenceApproval, reviewedMedia, startReferenceReview, stopReferenceReview } from './trialReferences.js'
import { inspectTrialCuts } from './trialCutReview.js'
import { buildQuote } from './trialQuote.js'
import { resumeOwner,resumeTrials,schedule } from './trialQueue.js'
import { event,indexItems,persist,readTrialState,settings,shotFolder,transaction,trialScope,versionFolder } from './trialStore.js'
import type {TrialVersion} from './trialTypes.js'

const owner=(req:FastifyRequest)=>{
  const p=req.params as {scope:string;id:string}
  return {s:trialScope(p.scope),id:key(p.id)}
}
const confirmed=z.literal(true)
function input<T>(spec:z.ZodType<T>,raw:unknown):T {
  const result=spec.safeParse(raw)
  return result.success?result.data:fail(400,'请明确确认选定的内容和范围')
}
const token=z.string().regex(/^[A-Za-z0-9_-]{1,96}$/)
export async function registerTrial(app:FastifyInstance, drawReference?:typeof drawTrialFrame, reviewReference?:typeof reviewTrialFrame) {
  await app.register(async api=>{
    api.addHook('onRequest',async(_req,reply)=>{reply.header('cache-control','private, no-store')})
    api.setErrorHandler((err:Error&{statusCode?:number},_req,reply)=>{
      const code=err.statusCode&&err.statusCode>=400&&err.statusCode<=499?err.statusCode:500
      reply.code(code).send({error:code===500?'创作请求未完成，请查看当前记录。':err.message})
    })
    api.get('/index/:scope',async req=>({items:indexItems(trialScope((req.params as {scope:string}).scope))}))
    api.get('/:scope/:id',async req=>{const {s,id}=owner(req);return readTrialState(s,id)})
    api.post('/:scope/:id/quote',async req=>{
      const {s,id}=owner(req)
      return transaction(s,id,async(r,b)=>{
        if(r.state.versions.length>=256)fail(409,'该制作空间的版本已满')
        const q=buildQuote(r,b,req.body)
        const localInputs=q.shots.filter(shot=>shot.localVideoId&&q.affectedShotIds.includes(shot.id)&&['create','insert'].includes(q.operation))
        if(localInputs.length)await validateTrialLocalVideos(s,id,localInputs)
        r.pending={settings:settings(),ownerVersion:b.version};r.state.quote=q;persist(r);return q
      })
    })
    api.post('/:scope/:id/references',async req=>{
      const {s,id}=owner(req)
      const {quoteId}=input(z.object({quoteId:token}).strict(),req.body)
      return startReferenceReview(s,id,quoteId,drawReference,reviewReference)
    })
    api.post('/:scope/:id/references/stop',async req=>{
      const {s,id}=owner(req)
      const {quoteId}=input(z.object({quoteId:token}).strict(),req.body)
      return stopReferenceReview(s,id,quoteId)
    })
    api.get('/:scope/:id/references/:quoteId/:shotId',async(req,reply)=>{
      const {s,id}=owner(req)
      const {quoteId,shotId}=req.params as {quoteId:string;shotId:string}
      const file=await transaction(s,id,r=>reviewedMedia(r,key(quoteId),key(shotId),(req.query as {v?:string}).v))
      return sendMedia(req,reply,{id:shotId,name:'分镜参考.jpg',path:file,kind:'image',mime:'image/jpeg',size:statSync(file).size})
    })
    api.post('/:scope/:id/confirm',async req=>{
      const {s,id}=owner(req)
      const b=input(z.object({
        quoteId:token,confirmed,
        approvedReferenceQuoteId:token.optional(),
        skipReferenceReview:z.boolean().optional(),
        overrideReferenceWarnings:z.boolean().optional(),
        referenceMode:z.enum(['first_frame','reference']).optional(),
        maxCredits:z.number().int().min(0).max(1e7).optional(),
      }).strict(),req.body)
      return transaction(s,id,(r,box)=>{
        const prior=r.state.versions.find(v=>v.quoteId===b.quoteId)
        if(prior){
          if(prior.status==='queued'||prior.status==='working')schedule(s,id,prior.id)
          return r.state
        }
        const q=r.state.quote,p=r.pending
        if(!q||!p||q.id!==b.quoteId||q.revision!==r.state.revision||p.ownerVersion!==box.version||Date.parse(q.expiresAt)<=Date.now())
          fail(409,'报价过期或制作内容已变更，请重新核对')
        if(JSON.stringify(p.settings)!==JSON.stringify(settings()))fail(409,'Fast 运行条件或定价已变更，请重新报价')
        const skipRefs = Boolean(b.skipReferenceReview)
        const overrideWarnings = Boolean(b.overrideReferenceWarnings)
        checkReferenceApproval(r,q,b.approvedReferenceQuoteId,{skip:skipRefs,overrideWarnings})
        const max=b.maxCredits??q.estimatedCredits
        if(max<q.estimatedCredits)fail(409,'预计积分超过确认上限')
        if(q.bgmId){
          try{snapshotTrialMusic(s,id,q.bgmId)}
          catch{fail(409,'无法保留这首配乐，请重新选择或核对音乐库。')}
        }
        const effectiveQuote = structuredClone(q)
        if (skipRefs) delete effectiveQuote.directorReview
        if (b.referenceMode) effectiveQuote.referenceMode = b.referenceMode
        const version:TrialVersion={id:newId('version'),createdAt:now(),quoteId:q.id,parentId:q.versionId,
          status:'queued',operation:q.operation,prompt:q.prompt,ratio:q.ratio,estimatedCredits:q.estimatedCredits,
          actualCredits:p.settings.offline||(!q.estimatedCredits && q.operation!=='erase_subtitle')?0:null,shots:structuredClone(q.shots),
          ...(!skipRefs && q.directorReview?{reviewedImages:q.directorReview.images.map(({shotId,url})=>({shotId,url}))}:{}),
          ...(q.directorMessage?{directorMessage:q.directorMessage}:{}),
          ...(q.bible?{bible:structuredClone(q.bible)}:{}),
          ...(q.colorGrade?{colorGrade:q.colorGrade}:{}),
          ...(q.templateId?{templateId:q.templateId}:{}),...(q.bgmId?{bgmId:q.bgmId,bgmName:q.bgmName}:{}),
          ...(q.endCard?{endCard:structuredClone(q.endCard)}:{})}
        r.state.versions.push(version)
        r.jobs[version.id]={quote:effectiveQuote,settings:p.settings,maxCredits:max,receipts:{},submitted:{},
          ...(!skipRefs && overrideWarnings ? {overrideReferenceWarnings:true} : {}),
          ...(!skipRefs && p.referenceFiles?{referenceFiles:p.referenceFiles}:{}),
          ...(!skipRefs && p.referenceProofs?{referenceProofs:p.referenceProofs}:{})}
        r.state.ledger.push({quoteId:q.id,versionId:version.id,estimatedCredits:q.estimatedCredits,actualCredits:version.actualCredits??null,approvedMaxCredits:max,status:'reserved',at:now()})
        event(r,'confirm','已确认制作清单和积分上限 '+max,version.id)
        delete r.pending;delete r.state.quote;r.state.revision++;persist(r)
        schedule(s,id,version.id)
        return r.state
      })
    })
    for(const action of ['adopt','reject'] as const){
      api.post('/:scope/:id/'+action,async req=>{
        const {s,id}=owner(req)
        const b=input(z.object({versionId:token,confirmed}).strict(),req.body)
        return transaction(s,id,r=>{
          const v=r.state.versions.find(ver=>ver.id===b.versionId)
          if(!v)fail(404,'该版本不属于当前作品')
          if(v.status!=='ready')fail(409,'候选尚未就绪')
          if(action==='reject'){
            if(r.state.currentVersionId===v.id)fail(409,'当前成片须先选择替代版本')
            const prior=r.state.events.findLast(e=>e.versionId===v.id&&['adopt','rollback','reject'].includes(e.kind))
            if(prior?.kind==='reject')return r.state
            event(r,'reject','保留候选供比较，已记录不采纳。',v.id)
          }else{
            if(r.state.currentVersionId===v.id)return r.state
            const rollback=r.state.events.some(e=>e.versionId===v.id&&['adopt','rollback'].includes(e.kind))
            r.state.currentVersionId=v.id;event(r,rollback?'rollback':'adopt',rollback?'已回到先前版本。':'已采纳为当前成片。',v.id)
          }
          r.state.revision++;delete r.state.quote;delete r.pending;persist(r);return r.state
        })
      })
    }
    api.post('/:scope/:id/archive',async req=>{
      const {s,id}=owner(req)
      const b=input(z.object({group:z.string().trim().min(1).max(40).default('已归档'),confirmed}).strict(),req.body)
      return transaction(s,id,r=>{
        if(r.state.archive?.group!==b.group){r.state.archive={group:b.group,at:now()};event(r,'archive','已归档到 '+b.group);persist(r)}
        return r.state
      })
    })
    api.post('/:scope/:id/refresh',async req=>{
      const {s,id}=owner(req)
      const {versionId}=input(z.object({versionId:token.optional()}).strict(),req.body??{})
      const state=readTrialState(s,id)
      if(versionId&&!state.versions.some(v=>v.id===versionId))fail(404,'没有这个制作版本')
      if (versionId && state.versions.some(v=>v.id===versionId && v.status==='ready' && v.cutReview?.retryable)) {
        await inspectTrialCuts(s,id,versionId,true)
        return readTrialState(s,id)
      }
      resumeOwner(s,id,true,versionId)
      return state
    })
    for(const kind of ['file','poster'] as const){
      api.get('/:scope/:id/'+kind+'/:versionId/:shotId',async(req,reply)=>{
        const {s,id}=owner(req), {versionId,shotId}=req.params as {versionId:string;shotId:string}
        const state=readTrialState(s,id),versionKey=key(versionId)
        const versionIndex=state.versions.findIndex(v=>v.id===versionKey)
        const v=state.versions[versionIndex]
        if(!v)fail(404,'没有这个制作版本')
        const final=shotId==='final'
        const shotKey=final?'':key(shotId)
        const shotIndex=final?undefined:v.shots.findIndex(x=>x.id===shotKey&&x.status==='ready')
        if(final?v.status!=='ready':shotIndex===-1)fail(404,'该媒体尚不可用')
        const d=final?versionFolder(s,id,v.id):shotFolder(s,id,v.id,shotId)
        const name=kind==='poster'?'poster.jpg':final?'final.mp4':'clip.mp4'
        const file=directFile(d,name)
        if(kind==='file'&&(req.query as {download?:string}).download==='1')
          reply.header('content-disposition',trialDisposition(state.title,versionIndex,shotIndex))
        return sendMedia(req,reply,{id:shotId,name,path:file,kind:kind==='poster'?'image':'video',mime:kind==='poster'?'image/jpeg':'video/mp4',size:statSync(file).size})
      })
    }
    api.addHook('onReady',async()=>{resumeTrials()})
  },{prefix:'/api/trial'})
}
