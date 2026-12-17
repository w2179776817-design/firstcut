import { z } from 'zod'
import { MAX_TRIAL_SECONDS, MIN_TRIAL_SECONDS, TRIAL_FPS, maxTrialShotSeconds, trialFrame as frame } from '../../shared/trialTiming.js'
import { distributeTrialAssets, fitDurations, parseRequestedShots, requestedTotalSeconds, resolveTrialTemplate, suggestedPrompts } from './trialPlan.js'
import { TEMPLATES } from './templates.js'
import { fail,newId,selectedAssets,type Container } from './workflowStore.js'
import { musicName,resolveMusic,settings,type RecordState } from './trialStore.js'
import type { TrialColorGrade, TrialEndCard, TrialQuote, TrialShot } from './trialTypes.js'

const id=z.string().regex(/^[A-Za-z0-9_-]{1,96}$/)
const quoteIds=z.array(id).max(64).refine(x=>new Set(x).size===x.length)
const shotIds=z.array(id).max(8).refine(x=>new Set(x).size===x.length)
const aliases:Record<string,string>={'local_video':'local','本地原片':'local','首帧':'first_frame','第一帧':'first_frame','first frame':'first_frame','first':'first_frame','主体参考':'subject','风格参考':'style','构图参考':'composition','参考':'reference','数字人':'character','本地素材':'local','场景':'scene','产品':'product','运动':'motion'}
const role=z.preprocess(v=>typeof v==='string'&&Object.hasOwn(aliases,v)?aliases[v]:v,z.enum(['reference','subject','style','first_frame','composition','character','scene','product','motion','local']))
const colorGradeEnum=z.enum(['natural','warm_film','cool_cinema','soft_mood','vivid_promo','bw_art'])
const bibleInput=z.object({
  storyArc:z.string().trim().min(1).max(260),
  characterLock:z.string().trim().max(260).optional(),
  visualTone:z.string().trim().min(1).max(220),
  soundDesign:z.string().trim().min(1).max(220),
  forbidden:z.string().trim().max(260).optional(),
  shootingMode:z.enum(['continuous','shot_by_shot','local']).default('shot_by_shot'),
}).strict()
const endCardInput=z.object({
  brand:z.string().trim().max(30).optional(),
  endLine:z.string().trim().max(60).optional(),
  seconds:z.number().min(1).max(6).optional(),
}).strict()
const input=z.object({
  directorReview:z.boolean().optional(),directorMessage:z.string().trim().min(1).max(220).optional(),
  selfReview:z.object({rounds:z.number().int().min(0).max(3),score:z.number().int().min(1).max(10).optional(),
    notes:z.array(z.string().trim().min(1).max(120)).max(6)}).strict().optional(),
  bible:bibleInput.optional(),
  referenceMode:z.enum(['first_frame','reference']).optional(),
  colorGrade:colorGradeEnum.nullable().optional(),
  shootingMode:z.enum(['auto','continuous','shot_by_shot']).optional(),
  chainFromPrevious:z.boolean().optional(),
  operation:z.enum(['create','reroll','insert','delete','trim','caption','reorder','mute','crop','music','endcard','grade','erase_subtitle']).default('create'),
  prompt:z.string().trim().max(6000).default(''),assetIds:quoteIds.default([]),roles:z.record(id,role).default({}),
  ratio:z.enum(['9:16','16:9','1:1','3:4','4:3']).optional(),seconds:z.number().positive().max(MAX_TRIAL_SECONDS).optional(),
  versionId:id.optional(),shotId:id.optional(),at:z.number().min(0).max(120).optional(),
  range:z.object({start:z.number().min(-15).max(120),end:z.number().min(0).max(120)}).strict().optional(),
  locks:z.array(id).max(32).optional(),order:z.array(id).max(32).optional(),caption:z.string().trim().max(240).optional(),
  templateId:z.string().trim().max(40).optional(),
  bgmId:z.string().trim().max(240).nullable().optional(),
  endCard:endCardInput.nullable().optional(),
  keepOriginalAudio:z.boolean().optional(),
  maxCredits:z.number().int().min(0).max(1e7).optional(),
  shots:z.array(z.object({
    prompt:z.string().trim().min(1).max(6000),
    seconds:z.number().min(MIN_TRIAL_SECONDS).max(maxTrialShotSeconds(true)),
    assetIds:shotIds.optional(),
    caption:z.string().max(240).optional(),
    chainFromPrevious:z.boolean().optional(),
  }).strict()).min(1).max(16).optional()
}).strict()
export { frame }
// Older saved versions stored seconds only and used per-shot rounding.
function duration(s:TrialShot){return s.timelineFrames??Math.round(s.seconds*TRIAL_FPS)}
function amount(shot:TrialShot,requested:number) {
  // Fast accepts whole seconds, at most 15, including both six-frame handles.
  const handles=6
  if(requested+2*handles>360||requested<1)fail(400,'单镜最多 14.5 秒，前后另预留 0.25 秒剪辑余量；请调整镜头长度')
  shot.handleFrames=handles
  shot.providerSeconds=Math.max(4,Math.ceil((requested+handles*2)/TRIAL_FPS))
}
function normalizeEndCard(raw:z.infer<typeof endCardInput>|null|undefined):TrialEndCard|undefined {
  if(!raw)return undefined
  const brand=raw.brand?.trim()||undefined, endLine=raw.endLine?.trim()||undefined
  if(!brand&&!endLine)return undefined
  const seconds=frame(raw.seconds??2.5)/24
  return {...(brand?{brand}:{}),...(endLine?{endLine}:{}),seconds}
}
export function buildQuote(r:RecordState,box:Container,raw:unknown):TrialQuote {
  const result=input.safeParse(raw)
  if(!result.success)fail(400,'制作清单包含无效选项、时长或编号')
  const b=result.data,op=b.operation,paid=op==='create'||op==='insert'||op==='reroll'
  if(paid&&!b.prompt)fail(400,'请填写生成提示')
  if(!paid&&(b.assetIds.length||Object.keys(b.roles).length))fail(400,'本地编辑不接受额外生成素材')
  if(Object.keys(b.roles).some(i=>!b.assetIds.includes(i)))fail(400,'角色必须属于本次勾选素材')
  if(b.templateId!==undefined&&b.templateId!=='auto'&&!TEMPLATES.some(t=>t.id===b.templateId))fail(400,'所选成片风格不存在')
  const media=selectedAssets(box,b.assetIds)
  const kinds=Object.fromEntries(media.map(m=>[m.id,m.kind]))
  for(const m of media) {
    if(b.roles[m.id]==='first_frame'&&m.kind!=='image')fail(400,'首帧必须是图片')
    if(b.roles[m.id]==='local'&&m.kind!=='video')fail(400,'本地原片角色需选择视频')
    if(b.roles[m.id]==='local'&&op!=='create'&&op!=='insert')fail(400,'本地原片可用于新增或插入镜头')
  }
  function frameRole(selected:string[]) {
    if(selected.length>8)fail(400,'单个镜头最多关联 8 份参考素材')
    if(selected.some(i=>b.roles[i]==='first_frame')&&media.filter(m=>selected.includes(m.id)&&m.kind==='image').length!==1)fail(400,'每个首帧镜头只能选一张图片')
  }
  const base=b.versionId?r.state.versions.find(v=>v.id===b.versionId):undefined
  if(op==='create'&&(b.versionId||b.shotId||b.range||b.locks?.length||b.order))fail(400,'首次制作不能包含修改目标')
  if(op!=='create'&&(!base||base.status!=='ready'))fail(409,'请先选择已就绪的版本')
  if(op!=='create'&&b.shots)fail(400,'改片不能替换整份分镜表')
  if(op!=='trim'&&!['reroll','caption','mute','crop'].includes(op)&&b.range)fail(400,'该操作不接受局部时间范围')
  if(op!=='reorder'&&b.order)fail(400,'仅排序操作接受镜头顺序')
  if(base&&b.ratio&&b.ratio!==base.ratio)fail(409,'此局部修改须保留原画幅')
  let bgmId:string|undefined, bgmName:string|undefined
  if(b.bgmId===null||b.bgmId===''){bgmId=undefined;bgmName=undefined}
  else if(b.bgmId!==undefined){
    const confirmed=r.state.versions.find(v=>v.bgmId===b.bgmId)
    bgmId=b.bgmId;bgmName=confirmed?(confirmed.bgmName??musicName(bgmId)):resolveMusic(bgmId).name
  }
  else if(base?.bgmId){bgmId=base.bgmId;bgmName=base.bgmName??musicName(base.bgmId)}
  const endCard=b.endCard===null?undefined:b.endCard!==undefined?normalizeEndCard(b.endCard):(base?.endCard?structuredClone(base.endCard):undefined)
  const colorGrade:TrialColorGrade|undefined=b.colorGrade===null?undefined:b.colorGrade!==undefined?(b.colorGrade==='natural'?undefined:b.colorGrade):base?.colorGrade
  const resolvedTpl=op==='create'?resolveTrialTemplate(b.templateId,b.prompt).template:undefined
  const templateId=op==='create'?(b.templateId&&b.templateId!=='auto'?b.templateId:resolvedTpl?.id):base?.templateId
  const ratio=base?.ratio??b.ratio??'9:16'
  const bible=b.bible??(base?.bible?structuredClone(base.bible):undefined)
  let shots:TrialShot[]=base?structuredClone(base.shots):[]
  for(const s of shots){s.status='queued';delete s.url;delete s.posterUrl;delete s.error}
  const inherited=shots.filter(s=>s.locked).map(s=>s.id)
  const locks=b.locks??inherited
  if(new Set(locks).size!==locks.length||locks.some(i=>!shots.some(s=>s.id===i)))fail(400,'锁定镜头不属于当前版本')
  for(const s of shots)s.locked=locks.includes(s.id)
  const t=shots.find(s=>s.id===b.shotId)
  if(op!=='create'&&op!=='reorder'&&op!=='music'&&op!=='endcard'&&op!=='grade'&&!t)fail(404,'选定镜头不属于该版本')
  if(t&&t.locked&&op!=='insert')fail(409,'请先解除目标镜头锁定并重新核对')
  let start=0,end=0
  if(b.range&&t) {
    start=frame(b.range.start);end=frame(b.range.end)
    const lo=op==='trim'?-(t.startFrame??0):0
    const hi=op==='trim'?(t.sourceFrames??duration(t))-(t.startFrame??0):duration(t)
    if(start<lo||end>hi||end<=start||end-start>360)fail(400,'所选区间超出可用帧范围')
  }
  const affected:string[]=[]
  const make=(p:string,sec:number,selected:string[],n:number,caption?:string,chainFromPrevious?:boolean):TrialShot=>{
    if(selected.some(i=>!b.assetIds.includes(i)))fail(400,'镜头包含未经勾选的素材')
    const local=selected.find(i=>b.roles[i]==='local')
    if(sec<MIN_TRIAL_SECONDS||sec>maxTrialShotSeconds(!!local))
      fail(400,'新增镜头时长需在 0.5 到 '+maxTrialShotSeconds(!!local)+' 秒之间')
    const shot:TrialShot={id:newId('shot'),prompt:p,seconds:n/TRIAL_FPS,timelineFrames:n,assetIds:selected,
      roles:Object.fromEntries(selected.map(i=>[i,b.roles[i]??'reference'])),caption,
      ...(chainFromPrevious && !local ? {chainFromPrevious:true} : {}),
      status:'queued'}
    frameRole(selected)
    if(local) {
      if(selected.length!==1||n>360)fail(400,'本地镜头只可选择一段视频，最长 15 秒')
      shot.localVideoId=local;shot.providerSeconds=0;shot.handleFrames=0
    }else amount(shot,n)
    affected.push(shot.id);return shot
  }
  if(op==='create') {
    const sec=b.shots ? (b.seconds??b.shots.reduce((n,s)=>n+s.seconds,0)) : requestedTotalSeconds(b.prompt,b.seconds??6)
    if(sec<MIN_TRIAL_SECONDS||sec>MAX_TRIAL_SECONDS)fail(400,'生成总时长需在 0.5 到 120 秒之间')
    const total=frame(sec)
    let plan:{prompt:string;seconds:number;assetIds?:string[];caption?:string;chainFromPrevious?:boolean}[]|undefined=b.shots
    if(!plan) {
      let parsed:ReturnType<typeof parseRequestedShots>
      try{parsed=parseRequestedShots(b.prompt,sec,b.assetIds,b.roles,kinds,resolvedTpl)}catch{fail(400,'镜头数与时长不匹配，每镜请保留 0.5 至 14.5 秒')}
      if(parsed) plan=parsed
      else {
        const oneLocal=b.assetIds.length===1&&b.roles[b.assetIds[0]]==='local'
        const minByDuration=oneLocal?1:Math.max(1,Math.ceil(sec/maxTrialShotSeconds(false)))
        const slots=distributeTrialAssets(b.assetIds,b.roles,kinds,minByDuration,sec)
        let durations:number[]
        try{durations=fitDurations(sec,slots.length)}catch{fail(400,'所选素材较多，请适当延长总时长或减少勾选素材')}
        const prompts=suggestedPrompts(b.prompt,slots.length,resolvedTpl)
        plan=slots.map((ids,i)=>({
          prompt:ids.length===1&&b.roles[ids[0]]==='local'?'原片片段 · '+(media.find(m=>m.id===ids[0])?.name??'视频'):(slots.length===1?b.prompt:prompts[i]),
          seconds:durations[i],assetIds:ids,
        }))
      }
    }
    const fallbackSlots=b.shots?.some(s=>s.assetIds===undefined)?distributeTrialAssets(b.assetIds,b.roles,kinds,b.shots.length,sec):[]
    if(b.shots&&fallbackSlots.length>b.shots.length)fail(400,'镜头数不足以分配本次参考素材，请增加镜头或逐镜指定素材')
    // Round cut points on the whole timeline. Rounding each shot independently loses partial frames.
    let cursor=0
    shots=plan.map((p,i)=>{
      const start=frame(cursor)
      cursor+=p.seconds
      const canChain=i>0 && Boolean(p.chainFromPrevious)
      return make(p.prompt,p.seconds,p.assetIds??(fallbackSlots[i]??b.assetIds.slice(0,8)),frame(cursor)-start,'caption' in p?String(p.caption??''):undefined,canChain)
    })
    // Ensure shot 0 or any shot after a local video never requests chaining.
    for(let i=0;i<shots.length;i++){
      if(shots[i].chainFromPrevious && (i===0 || shots[i-1].localVideoId || shots[i].roles[shots[i].assetIds[0]]==='first_frame')) {
        delete shots[i].chainFromPrevious
      }
    }
    // Two explicit draft durations must agree before quantization as well. Only
    // allow the floating-point error of adding the submitted decimal numbers.
    const secondsMismatch=b.shots && b.seconds!==undefined &&
      Math.abs(cursor-sec)>Number.EPSILON*Math.max(cursor,sec)*b.shots.length
    if(secondsMismatch||frame(cursor)!==total)fail(400,'分镜时长之和与总时长不一致')
  }else if(op==='insert') {
    const parent=t!
    let pos=shots.indexOf(parent)+1
    if(b.at!==undefined){
      let cursor=0
      const bounds=[0,...shots.map(s=>cursor+=duration(s))]
      pos=bounds.indexOf(frame(b.at))
      if(pos<0)fail(400,'插入点必须位于镜头边界')
    }
    if(b.assetIds.length>8)fail(400,'单个插入镜头最多关联 8 份参考素材')
    const seconds=b.seconds??4
    const canChain=pos>0 && Boolean(b.chainFromPrevious) && !shots[pos-1]?.localVideoId
    shots.splice(pos,0,make(b.prompt,seconds,b.assetIds,frame(seconds),undefined,canChain))
  }else if(op==='reorder') {
    const order=b.order??[]
    if(order.length!==shots.length||new Set(order).size!==shots.length||order.some(id=>!shots.some(s=>s.id===id)))fail(400,'请提交整版镜头的完整顺序')
    if(locks.some(id=>order.indexOf(id)!==shots.findIndex(s=>s.id===id)))fail(409,'锁定的镜头不能移动')
    affected.push(...order.filter((id,i)=>id!==shots[i].id))
    if(!affected.length)fail(400,'镜头顺序没有变化')
    shots=order.map(id=>shots.find(s=>s.id===id)!)
  }else if(op==='music') {
    if((bgmId??'')===(base!.bgmId??''))fail(400,bgmId?'这一版已经是这首配乐了':'这一版本来就没有配乐')
  }else if(op==='endcard') {
    if(JSON.stringify(endCard??null)===JSON.stringify(base!.endCard??null))fail(400,endCard?'片尾内容没有变化':'这一版本来就没有片尾')
  }else if(op==='grade') {
    if((colorGrade??'natural')===(base!.colorGrade??'natural'))fail(400,'这一版已经是这种调色风格了')
  }else if(op==='erase_subtitle') {
    const target=t!
    if(target.localVideoId)fail(400,'本地原片不上传擦字幕，可在剪辑软件中处理')
    affected.push(target.id)
    target.providerSeconds=0
  }else {
    const target=t!;affected.push(target.id)
    if(op==='delete'){if(shots.length===1)fail(400,'至少保留一个镜头');shots=shots.filter(s=>s.id!==target.id)}
    if(op==='trim'){
      if(!b.range)fail(400,'裁剪需要明确的起止时间')
      target.timelineFrames=end-start;target.seconds=(end-start)/TRIAL_FPS
    }
    if(op==='caption')target.caption=(b.caption??b.prompt).slice(0,240)
    if(op==='reroll'){
      frameRole(b.assetIds)
      delete target.localVideoId
      target.prompt=b.prompt;target.assetIds=b.assetIds;target.roles=b.roles
      const idx=shots.indexOf(target)
      if(b.chainFromPrevious && idx>0 && !shots[idx-1].localVideoId) target.chainFromPrevious=true
      else delete target.chainFromPrevious
      amount(target,b.range?end-start:duration(target))
    }else {target.providerSeconds=0}
  }
  const length=shots.reduce((n,s)=>n+duration(s),0)
  if(length<1||length>MAX_TRIAL_SECONDS*TRIAL_FPS||shots.length>32)fail(400,'每版最多 120 秒、32 镜')
  const before=new Map<string,number>();let c=0
  for(const s of base?.shots??[]){before.set(s.id,c);c+=duration(s)}
  c=0;for(const s of shots){if(s.locked&&before.get(s.id)!==c)fail(409,'修改会移动锁定镜头的时间位置');c+=duration(s)}
  const frozen=settings()
  const estimate=paid?Math.ceil(shots.filter(s=>affected.includes(s.id)).reduce((v,s)=>v+(s.providerSeconds??0),0)*frozen.creditsPerSecond):0
  if(b.maxCredits!==undefined&&estimate>b.maxCredits)fail(409,'预计积分超过预设上限')
  const gradeNames:Record<TrialColorGrade,string>={natural:'原色自然',warm_film:'暖调胶片',cool_cinema:'冷调电影',soft_mood:'柔和氛围',vivid_promo:'鲜明通透',bw_art:'黑白质感'}
  const promptText=b.prompt||(op==='music'?(bgmName?'配乐：'+bgmName:'去掉配乐'):op==='endcard'?(endCard?'修改片尾':'去掉片尾'):op==='grade'?('调色：'+gradeNames[colorGrade??'natural']):op==='erase_subtitle'?'擦除画内字幕':'')
  const keepOriginalAudio=op==='reroll'?(b.range?true:(b.keepOriginalAudio??false)):undefined
  return {id:newId('quote'),scope:box.scope,ownerId:box.id,revision:r.state.revision,operation:op,prompt:promptText,
    assetIds:b.assetIds,roles:b.roles,ratio,seconds:length/TRIAL_FPS,shots,affectedShotIds:affected,estimatedCredits:estimate,
    ...(b.directorMessage?{directorMessage:b.directorMessage}:{}),
    ...(b.selfReview?{selfReview:b.selfReview}:{}),
    ...(bible?{bible}:{}),
    ...(b.referenceMode?{referenceMode:b.referenceMode}:{}),
    ...(b.shootingMode?{shootingMode:b.shootingMode}:{}),
    ...(b.chainFromPrevious?{chainFromPrevious:true}:{}),
    ...(colorGrade?{colorGrade}:{}),
    ...(b.directorReview && paid && shots.some(s=>affected.includes(s.id)&&!s.localVideoId)
      ? {directorReview:{status:'pending' as const,images:[]}} : {}),
    expiresAt:new Date(Date.now()+600000).toISOString(),versionId:b.versionId,shotId:b.shotId,at:b.at,
    range:b.range?{start:start/TRIAL_FPS,end:end/TRIAL_FPS}:undefined,locks,
    ...(keepOriginalAudio!==undefined?{keepOriginalAudio}:{}),
    ...(templateId?{templateId}:{}),...(bgmId?{bgmId,bgmName}:{}),...(endCard?{endCard}:{}),...frozen}
}
