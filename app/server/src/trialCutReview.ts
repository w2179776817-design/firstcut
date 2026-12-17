import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { z } from 'zod'
import { isOffline, structuredReply, type InputPart } from './operatorModel.js'
import { extractTrialFrame, TRIAL_FPS } from './trialRender.js'
import { mayShareTrialShot, persist, shotFolder, transaction } from './trialStore.js'
import type { TrialCutReview, TrialScope, TrialShot } from './trialTypes.js'
import { directFile, processEpoch } from './workflowStore.js'
import { slots } from './workerSlots.js'

type Cut = { from: number; to: number; left: TrialShot; right: TrialShot }
const reviewSlots = slots(2)
const resultSchema = z.object({ joins: z.array(z.object({
  from: z.number().int().min(1), to: z.number().int().min(2),
  verdict: z.enum(['pass','issue','uncertain']), note: z.string().trim().min(1).max(220),
})).min(1).max(15) })

function changedCuts(shots: TrialShot[], affected: string[]) {
  const cuts: Cut[] = []
  for (let i = 1; i < shots.length; i++) {
    const left = shots[i - 1], right = shots[i]
    if (affected.includes(left.id) || affected.includes(right.id)) cuts.push({from:i,to:i+1,left,right})
  }
  return cuts
}

// Inspect the trimmed clips used by the final cut, never original uploads or unused handles.
export async function inspectCutPictures(cuts: Cut[], clip: (shot: TrialShot) => string) {
  const work = await mkdtemp(join(tmpdir(),'studio-cut-review-'))
  try {
    const parts: InputPart[] = []
    for (const { from, to, left, right } of cuts) {
      if (left.localVideoId || right.localVideoId) throw Error('本地原片不得上传审查')
      const frames = (s: TrialShot) => s.timelineFrames ?? Math.round(s.seconds * TRIAL_FPS)
      const leftLast = frames(left) - 1, rightLast = frames(right) - 1
      const samples = [[left, Math.max(0,leftLast - 5)], [left,leftLast], [right,0], [right,Math.min(5,rightLast)]] as const
      const images: Buffer[] = []
      for (const [shot, frame] of samples) {
        const file = join(work,from+'-'+images.length+'.jpg')
        await extractTrialFrame(clip(shot),frame,file)
        images.push(await sharp(file).resize(320,360,{fit:'contain',background:'#181818'}).jpeg().toBuffer())
      }
      const strip = await sharp({create:{width:1280,height:360,channels:3,background:'#181818'}})
        .composite(images.map((input,i)=>({input,left:i*320,top:0}))).jpeg({quality:86}).toBuffer()
      parts.push({type:'input_text',text:JSON.stringify({from,to,前镜计划:left.prompt,后镜计划:right.prompt})},
        {type:'input_image',image_url:'data:image/jpeg;base64,'+strip.toString('base64'),detail:'high'})
    }
    const result = await structuredReply({
      name:'trial_cut_review',schema:resultSchema,maxTokens:Math.max(1200,220*cuts.length),reasoningEffort:'high',
      input:[{role:'developer',content:'你是剪辑导演。每条记录有一张按时间从左到右的四格实际视频截图：前镜末尾两帧、后镜开头两帧。依据实际图像核对同一人物的脸、衣着、道具，以及动作落点、视线、运动方向、情绪和光线是否连得上；镜头文字只是创作意图，不能拿来充当看图结果。允许明确安排的转场、反打、换人或时间跳跃。逐个给出完全对应的 from、to。可见问题写清哪一侧发生了什么及怎么修；证据不足选 uncertain。只判断可见的切点，不能据静帧断言声音、全段动作或播放流畅。'}, {role:'user',content:parts}],
    })
    const verdicts = cuts.map(cut=>result.joins.find(item=>item.from===cut.from && item.to===cut.to))
    if (result.joins.length !== cuts.length || verdicts.some(item=>!item)) throw Error('剪接检查记录不完整')
    return verdicts.flatMap(item=>item && item.verdict!=='pass' ? [{
      from:item.from, to:item.to, note:item.verdict==='uncertain' ? '这几帧还看不准。'+item.note : item.note,
    }] : [])
  } finally {
    await rm(work,{recursive:true,force:true})
  }
}

export async function inspectTrialCuts(scope:TrialScope, id:string, versionId:string, retry=false) {
  const pending = await transaction(scope,id,r=>{
    const v = r.state.versions.find(item=>item.id===versionId)
    const job = r.jobs[versionId]
    // Older confirmed jobs never consented to a visual check of the generated clips.
    if (!v || !job?.quote.directorReview?.checks?.length || !v.shots.every(s=>s.status==='ready')) return
    if (retry ? v.status!=='ready' || !v.cutReview?.retryable : !!v.cutReview) return
    const cuts = changedCuts(v.shots,job.quote.affectedShotIds)
    if (!cuts.length) return
    const eligible = cuts.filter(c=>mayShareTrialShot(r,v,c.left) && mayShareTrialShot(r,v,c.right))
    const review:TrialCutReview = {status:'checking',checked:0,total:cuts.length,findings:[]}
    if (job.settings.offline) review.status='offline'
    else if (!eligible.length) Object.assign(review,{status:'unavailable',note:'切点含只保留在本地的原片，没有上传画面。'})
    else if (isOffline()) Object.assign(review,{status:'unavailable',retryable:true,note:'导演当前离线，联网后可以重新检查切点。'})
    v.cutReview = review
    job.cutReviewEpoch = processEpoch
    persist(r)
    if (review.status==='checking') return {eligible,total:cuts.length}
  })
  if (!pending) return
  let result:TrialCutReview
  try {
    const findings = await reviewSlots(()=>inspectCutPictures(pending.eligible, s=>directFile(shotFolder(scope,id,versionId,s.id),'clip.mp4')))
    result={status:findings.length?'attention':'passed',checked:pending.eligible.length,total:pending.total,findings}
    if (result.checked < result.total) result.note='涉及本地原片的切点没有上传检查。'
  } catch {
    result={status:'unavailable',checked:0,total:pending.total,findings:[],retryable:true,note:'这次没能完成画面检查。成片已保留，可以只重试检查。'}
  }
  await transaction(scope,id,r=>{
    const v=r.state.versions.find(item=>item.id===versionId)
    if (v?.cutReview?.status!=='checking') return
    v.cutReview=result
    persist(r)
  })
}
