import sharp from 'sharp'
import { z } from 'zod'
import { detectTemplateFromPrompt, isNegatedAt, namedShotCount, parsePromptDuration } from '../../shared/trialParsing.js'
import { MAX_TRIAL_SECONDS, MIN_TRIAL_SECONDS, TRIAL_FPS, maxTrialShotSeconds, trialFrame } from '../../shared/trialTiming.js'
import { creativeDirection } from './creativeDirection.js'
import { brandProductionDefaults } from './brandMemory.js'
import type { FastifyInstance } from 'fastify'
import { fail, getContainer, key, selectedAssets } from './workflowStore.js'
import { getTrialPlanningContext } from './trialBrief.js'
import { localTrialSourceFrames } from './trialRender.js'
import { validateOwner } from './trialStore.js'
import { isOffline, ModelServiceError, structuredReply, type InputPart } from './operatorModel.js'
import { coverAssets, LOOP_BUDGET_MS, LOOP_BUDGET_PLAIN_MS, loopStageLabels, runDirectorLoop, settleDurations, type LoopStage, type SelfReview } from './trialDirectorLoop.js'
import { TEMPLATES, type Template } from './templates.js'
import type { TrialDirectorBible, TrialShootingMode } from './trialTypes.js'

export function resolveTrialTemplate(templateId:string|undefined, prompt:string):{template?:Template;explicit:boolean;forbiddenStyles:string[]} {
  const detected = detectTemplateFromPrompt(prompt)
  if(templateId && templateId!=='auto') {
    const found=TEMPLATES.find(t=>t.id===templateId)
    if(!found) throw new Error('所选成片风格不存在。')
    return {template:found,explicit:true,forbiddenStyles:detected.forbiddenStyles}
  }
  if (detected.templateId) {
    return {template:TEMPLATES.find(t=>t.id===detected.templateId),explicit:false,forbiddenStyles:detected.forbiddenStyles}
  }
  // Secondary keyword scan (negation-safe so "不要探店" / "别拍成促销" never misfires).
  let best: Template | undefined
  let bestScore = 0
  for (const t of TEMPLATES) {
    if (detected.forbiddenStyles.includes(t.name)) continue
    let score = 0
    for (const kw of t.keywords) {
      let from = 0
      while (from < prompt.length) {
        const at = prompt.indexOf(kw, from)
        if (at < 0) break
        if (!isNegatedAt(prompt, at)) score++
        from = at + kw.length
      }
    }
    if (score > bestScore) { bestScore = score; best = t }
  }
  return {template:best,explicit:false,forbiddenStyles:detected.forbiddenStyles}
}

export function explicitPromptSeconds(prompt:string):number|undefined {
  return parsePromptDuration(prompt).total
}
export function requestedTotalSeconds(prompt:string,fallback:number) {
  return explicitPromptSeconds(prompt) ?? fallback
}
export function fitDurations(total:number,count:number) {
  const frames=trialFrame(total)
  if (!Number.isFinite(total) || total < MIN_TRIAL_SECONDS*count || total > maxTrialShotSeconds(false)*count)
    throw new Error('请调整总时长或镜头数，每镜可见画面为 0.5 至 14.5 秒，另留两端源帧。')
  return Array.from({length:count},(_,i)=>(Math.floor(frames/count)+(i<frames%count?1:0))/TRIAL_FPS)
}
export function suggestedPrompts(prompt:string,count:number,template?:Template) {
  const parts=prompt.split(/(?:第[一二两三四五六七八九十\d]{1,3}(?:个)?镜(?:头)?\s*[:：]?|(?:随后|然后|接着|最后)[,，]?)/).map(x=>x.trim()).filter(Boolean)
  const actions=parts.length===count?parts:parts.length===count+1?parts.slice(1):[]
  if(actions.length===count) return actions
  if(template) {
    return Array.from({length:count},(_,i)=>{
      const beat=template.beats[i%template.beats.length]
      return beat.name+'（'+beat.intent+'）· '+prompt+' · '+template.camera
    })
  }
  return Array.from({length:count},(_,i)=>actions[i] || '第 '+(i+1)+' 镜 · '+prompt)
}

const localRoleSet=new Set(['local','local_video','本地原片'])
const firstRoleRx=/^(?:first_frame|first|first frame|首帧|第一帧)$/i

/**
 * Picks a sensible total duration and shot count when the user leaves duration on "auto".
 * Uses 2.0 Fast VIP's sweet spot:
 * - Multi-photo inputs (2+ photos) keep 1 shot per photo (3.5s visible = 4s provider min) unless forced continuous.
 * - Single/text continuous scenes prefer 10s–14s continuous segments so face, mood, and audio never break at micro-cuts!
 */
export function autoPlanDefaults(
  assetIds:string[],
  roles:Record<string,string>={},
  kinds:Record<string,'image'|'video'>={},
  requestedCount?:number,
  template?:Template,
  shootingMode:TrialShootingMode='auto',
):{seconds:number;shotHint:number} {
  const locals=assetIds.filter(id=>localRoleSet.has(roles[id]||''))
  const firsts=assetIds.filter(id=>!locals.includes(id)&&(kinds[id]??'image')==='image'&&firstRoleRx.test(roles[id]||''))
  const refs=assetIds.filter(id=>!locals.includes(id)&&!firsts.includes(id))
  const refBuckets=refs.length?Math.ceil(refs.length/8):0
  const aiMin=locals.length>0&&!firsts.length&&!refs.length?0:Math.max(1,firsts.length+refBuckets)
  const minShots=Math.min(16,locals.length+aiMin)
  if(requestedCount){
    const count=Math.min(16,Math.max(minShots,requestedCount))
    return {shotHint:count,seconds:Math.min(MAX_TRIAL_SECONDS,Number((count*3.5).toFixed(2)))}
  }
  if(shootingMode==='continuous'){
    const count=Math.max(1,minShots)
    const perSeg=count===1?10:8
    return {shotHint:count,seconds:Math.min(MAX_TRIAL_SECONDS,Number((count*perSeg).toFixed(2)))}
  }
  if(assetIds.length>=2){
    const count=Math.min(12,Math.max(minShots,assetIds.length))
    const perShot=count===2&&template?4.5:3.5
    return {shotHint:count,seconds:Math.min(MAX_TRIAL_SECONDS,Number((count*perShot).toFixed(2)))}
  }
  if(shootingMode==='shot_by_shot'&&template){
    const count=Math.min(4,Math.max(minShots,Math.min(template.beats.length,4)))
    return {shotHint:count,seconds:Number((count*3.5).toFixed(2))}
  }
  if(template){
    // Single-scene/text brief on 2.0 Fast VIP: prefer 10s continuous segment (or 2x6s for story TVC) to eliminate cut breaks.
    if(template.id==='tvc'||template.id==='brand') return {shotHint:Math.max(minShots,2),seconds:12}
    return {shotHint:Math.max(minShots,1),seconds:10}
  }
  return {shotHint:Math.max(minShots,1),seconds:8}
}

/**
 * Distributes up to 64 selected assets across shots while keeping <= 8 references per shot,
 * giving each local video its own 1-asset local shot and each first-frame image its own 1-image shot.
 */
export function distributeTrialAssets(assetIds:string[], roles:Record<string,string>={}, kinds:Record<string,'image'|'video'>={}, requestedCount?:number, totalSeconds=6):string[][] {
  const locals=assetIds.filter(id=>localRoleSet.has(roles[id]||''))
  const firsts=assetIds.filter(id=>!locals.includes(id)&&(kinds[id]??'image')==='image'&&firstRoleRx.test(roles[id]||''))
  const refs=assetIds.filter(id=>!locals.includes(id)&&!firsts.includes(id))
  if(locals.length===1&&assetIds.length===1&&(!requestedCount||requestedCount===1))return [[locals[0]]]
  const refBuckets=refs.length?Math.ceil(refs.length/8):0
  const aiMin=locals.length>0&&!firsts.length&&!refs.length?0:Math.max(1,firsts.length+refBuckets)
  if(locals.length+aiMin>16)fail(422,'本次素材按所选分工需要超过 16 个镜头，请减少本地原片、首帧或参考素材。')
  const base=requestedCount??Math.min(8,Math.max(1,Math.ceil(totalSeconds/10)))
  const count=Math.min(16,Math.max(locals.length+aiMin,base))
  const aiCount=Math.max(0,count-locals.length)
  const aiSlots:string[][]=[]
  for(const id of firsts)aiSlots.push([id])
  const remain=aiCount-aiSlots.length
  if(remain>0){
    if(!refs.length){
      for(let i=0;i<remain;i++)aiSlots.push([])
    }else if(remain===1||refs.length===1){
      for(let i=0;i<remain;i++)aiSlots.push(refs.slice(0,8))
    }else{
      for(let i=0;i<remain;i++){
        const from=Math.floor(i*refs.length/remain),to=Math.floor((i+1)*refs.length/remain)
        const slice=to>from?refs.slice(from,to):[refs[Math.floor(i*refs.length/remain)]]
        aiSlots.push(slice.slice(0,8))
      }
    }
  }
  if(!locals.length)return aiSlots
  if(!aiSlots.length)return locals.map(id=>[id])
  const at=aiSlots.length>=2?aiSlots.length-1:1
  return [...aiSlots.slice(0,at),...locals.map(id=>[id]),...aiSlots.slice(at)]
}

export function parseRequestedShots(prompt:string,totalSeconds:number,assetIds:string[],roles:Record<string,string>={},kinds:Record<string,'image'|'video'>={},template?:Template) {
  const count=namedShotCount(prompt)
  if(!count || count<2)return
  const parsed=parsePromptDuration(prompt)
  const total=parsed.total ?? totalSeconds
  const slots=distributeTrialAssets(assetIds,roles,kinds,count,total)
  let durations:number[]
  if(parsed.perShot && parsed.perShot.length===slots.length && parsed.perShot.every(d=>d>=MIN_TRIAL_SECONDS && d<=maxTrialShotSeconds(false))) {
    durations=parsed.perShot
  } else {
    durations=fitDurations(total,slots.length)
  }
  return suggestedPrompts(prompt,slots.length,template).map((p,i)=>({prompt:p,seconds:durations[i],assetIds:slots[i]}))
}

const MAX_PLAN_VISION_IMAGES = 16
/** Up to this many photos are sent large and in high detail, so the director reads signs, dishes and faces. */
const CLOSE_LOOK_IMAGES = 10
async function buildPlanImageParts(selected:ReturnType<typeof selectedAssets>):Promise<{parts:InputPart[];previewedIds:string[]}> {
  const images=selected.filter(a=>a.kind==='image').slice(0,MAX_PLAN_VISION_IMAGES)
  const close=images.length<=CLOSE_LOOK_IMAGES
  const parts:InputPart[]=[]
  const previewedIds:string[]=[]
  for(const asset of images){
    try{
      const buf=await sharp(asset.path,{limitInputPixels:36_000_000,pages:1,failOn:'error'})
        .rotate()
        .flatten({background:'#ffffff'})
        .resize(close?1024:640,close?1024:640,{fit:'inside',withoutEnlargement:true})
        .jpeg({quality:close?82:75})
        .toBuffer()
      parts.push(
        {type:'input_text',text:`图片素材 ID：${asset.id}（文件名：${asset.name}）`},
        {type:'input_image',image_url:'data:image/jpeg;base64,'+buf.toString('base64'),detail:close?'high':'low'},
      )
      previewedIds.push(asset.id)
    }catch{
      // Skip non-decodable or synthetic fixture files so text-metadata planning continues safely.
    }
  }
  return {parts,previewedIds}
}

const requestSchema=z.object({
  prompt:z.string().trim().min(1).max(6000),seconds:z.number().min(MIN_TRIAL_SECONDS).max(MAX_TRIAL_SECONDS).optional(),
  ratio:z.enum(['9:16','16:9','1:1','3:4','4:3']),assetIds:z.array(z.string().max(96)).max(64),
  roles:z.record(z.string(),z.string().max(80)).optional(),
  templateId:z.string().max(40).optional(),
  shootingMode:z.enum(['auto','continuous','shot_by_shot']).optional(),
  hasBgm:z.boolean().optional(),
  directorReview:z.boolean().optional(),
}).strict()
const plannedShot = z.object({prompt:z.string().trim().min(1).max(1800),assetIds:z.array(z.string()).max(8)})
const planSchema=z.object({shots:z.array(plannedShot).min(1).max(16)})
const bibleSchema = z.object({
  storyArc: z.string().trim().min(1).max(260),
  characterLock: z.string().trim().max(260),
  visualTone: z.string().trim().min(1).max(220),
  soundDesign: z.string().trim().min(1).max(220),
  forbidden: z.string().trim().max(220),
})
function buildLocalBible(opts: {
  prompt: string
  template?: Template
  forbiddenStyles: string[]
  hasBgm?: boolean
  allLocal: boolean
  continuous: boolean
}): TrialDirectorBible {
  const forbiddenParts = [
    ...opts.forbiddenStyles.map(s => '拍成' + s + '风格'),
    '画面内自行生成乱码字幕或水印',
  ]
  return {
    storyArc: opts.allLocal
      ? '使用本地原片直接按时间线剪辑，完整保留原画面与原声。'
      : opts.prompt.slice(0, 120),
    visualTone: opts.template ? opts.template.look : '保持整片光线方向、色温与写实质感统一，不中途跳变画风。',
    soundDesign: opts.hasBgm
      ? '已选配乐：各镜仅保留自然环境音与动作细节声，禁止模型自带背景音乐。'
      : opts.template?.sound ?? '保持统一的自然环境音与克制动作声，避免不同镜头突然冒出风格割裂的配乐。',
    forbidden: forbiddenParts.join('；'),
    shootingMode: opts.allLocal ? 'local' : opts.continuous ? 'continuous' : 'shot_by_shot',
  }
}

export function registerTrialPlan(app:FastifyInstance) {
  app.post('/api/trial/:scope/:id/plan',async(req,reply)=>{
    const {scope,id}=req.params as {scope:string;id:string}
    if(scope!=='projects'&&scope!=='work')return reply.code(404).send({error:'创作空间不存在。'})
    const parsed=requestSchema.safeParse(req.body)
    if(!parsed.success)return reply.code(400).send({error:'请核对创作需求、时长与素材。'})
    const {prompt,seconds,ratio,assetIds,roles={},templateId,shootingMode='auto',hasBgm,directorReview}=parsed.data
    if(new Set(assetIds).size!==assetIds.length || Object.keys(roles).some(k=>!assetIds.includes(k)))return reply.code(400).send({error:'素材选择与分工不一致。'})
    let chosenTemplate:Template|undefined
    let forbiddenStyles:string[]=[]
    try{
      const resolved=resolveTrialTemplate(templateId,prompt)
      chosenTemplate=resolved.template
      forbiddenStyles=resolved.forbiddenStyles
    }catch(e){return reply.code(400).send({error:(e as Error).message})}
    validateOwner(scope,id)
    const box=getContainer(scope,key(id))
    const selected=selectedAssets(box,assetIds)
    const kinds=Object.fromEntries(selected.map(a=>[a.id,a.kind]))
    const references=selected.map(a=>({id:a.id,kind:a.kind,name:a.name,role:roles[a.id]}))
    const parsedDur=parsePromptDuration(prompt)
    const statedTotal=parsedDur.total ?? seconds
    const named=namedShotCount(prompt)
    let total:number
    let shotHint:number
    if(statedTotal===undefined){
      const auto=autoPlanDefaults(assetIds,roles,kinds,named,chosenTemplate,shootingMode)
      total=auto.seconds
      shotHint=auto.shotHint
    }else{
      total=statedTotal
      if(named){
        shotHint=named
      }else if(shootingMode==='continuous'){
        shotHint=Math.min(12,Math.max(1,Math.ceil(total/12)))
      }else if(shootingMode==='shot_by_shot'){
        const byDuration=Math.min(12,Math.max(2,Math.ceil(total/(chosenTemplate?.shotLength??5))))
        const preferAssetShots=assetIds.length>=2&&assetIds.length<=12&&total>=assetIds.length*3?assetIds.length:1
        shotHint=Math.max(byDuration,preferAssetShots)
      }else{
        // Smart default for Seedance 2.0 Fast VIP:
        // - Multiple uploaded assets keep per-asset shot spread so every photo gets featured.
        // - Text-only / single-reference briefs up to 14.5s stay ONE continuous segment (zero cut jump!),
        //   and 15–29s split cleanly into 2 continuous segments (e.g., 2x10s or 2x14.5s).
        const nonLocalCount=assetIds.filter(aid=>!localRoleSet.has(roles[aid]||'')).length
        if(nonLocalCount<=1){
          shotHint=total<=14.5 ? 1 : total<=29 ? 2 : Math.min(12,Math.ceil(total/12))
        }else{
          const byDuration=Math.min(12,Math.max(1,Math.ceil(total/(chosenTemplate?.shotLength??6))))
          const preferAssetShots=assetIds.length>=2&&assetIds.length<=12&&total>=assetIds.length*3?assetIds.length:1
          shotHint=Math.max(byDuration,preferAssetShots)
        }
      }
    }
    if(!Number.isFinite(total)||total<MIN_TRIAL_SECONDS||total>MAX_TRIAL_SECONDS)
      return reply.code(422).send({error:'请调整总时长或镜头数，每镜可见画面为 0.5 至 14.5 秒，另留两端源帧。'})
    let slots:string[][]
    try { slots=distributeTrialAssets(assetIds,roles,kinds,shotHint,total) }
    catch (error) { return reply.code(422).send({error:(error as Error).message}) }
    const count=slots.length
    const effectiveTotal=!named&&total<count*MIN_TRIAL_SECONDS?Math.min(MAX_TRIAL_SECONDS,count*2):total
    let durations:number[]
    try{
      if(parsedDur.perShot && parsedDur.perShot.length===count && parsedDur.perShot.every(d=>d>=MIN_TRIAL_SECONDS && d<=maxTrialShotSeconds(false))) {
        durations=parsedDur.perShot
      } else {
        durations=fitDurations(effectiveTotal,count)
      }
    }catch(e){return reply.code(422).send({error:(e as Error).message})}
    let freedFrames=0
    const isLocalSlot=slots.map(ids=>ids.length===1&&localRoleSet.has(roles[ids[0]]||''))
    for(let i=0;i<slots.length;i++){
      if(!isLocalSlot[i])continue
      const mediaItem=selected.find(a=>a.id===slots[i][0])
      if(!mediaItem)continue
      try{
        const avail=await localTrialSourceFrames(mediaItem.path)
        const curFrames=Math.round(durations[i]*TRIAL_FPS)
        if(avail>=12&&avail<curFrames){freedFrames+=curFrames-avail;durations[i]=avail/TRIAL_FPS}
      }catch{/* Validated with actionable message during quote. */}
    }
    if(freedFrames>0){
      const aiIdx=slots.map((_,i)=>i).filter(i=>!isLocalSlot[i])
      for(let k=0;freedFrames>0&&k<aiIdx.length*348;k++){
        const idx=aiIdx[k%aiIdx.length]
        if(idx===undefined)break
        const f=Math.round(durations[idx]*TRIAL_FPS)
        if(f<348){durations[idx]=(f+1)/TRIAL_FPS;freedFrames--}
        else if(aiIdx.every(j=>Math.round(durations[j]*TRIAL_FPS)>=348))break
      }
    }
    const plannedTotal=Number(durations.reduce((s,d)=>s+d,0).toFixed(4))
    const fallbackPrompts=suggestedPrompts(prompt,count,chosenTemplate)
    const localShots=slots.map((ids,i)=>isLocalSlot[i]?
      {prompt:'原片片段 · '+(selected.find(a=>a.id===ids[0])?.name??'视频'),seconds:durations[i],assetIds:ids,chainFromPrevious:false}:undefined)
    const allLocal=localShots.every(Boolean)
    const continuousMode=!allLocal && (shootingMode==='continuous' || (count<=2 && durations.some(d=>d>=7.5)))
    const localBible=buildLocalBible({prompt,template:chosenTemplate,forbiddenStyles,hasBgm,allLocal,continuous:continuousMode})
    // The director chooses the shot count and lengths unless she fixed them, or files have roles that pin shots.
    const pinnedRoles=assetIds.some(aid=>localRoleSet.has(roles[aid]||'')||firstRoleRx.test(roles[aid]||''))
    const free=Boolean(directorReview)&&!named&&!parsedDur.perShot&&!pinnedRoles&&shootingMode==='auto'
    if(isOffline()){
      const message = allLocal
        ? '我把你选的原片排进了时间线，会直接保留原来的画面和声音。'
        : continuousMode && count===1
          ? `这条 ${plannedTotal} 秒的戏我用一段连贯长镜拍完，人物、光线和声音都在同一气口里，不会切镜跳戏。`
          : `我把这条片排成了 ${count} 个镜头。你可以先核对定调和分镜，想直接开拍或先画参考图都行。`
      return {mode:'local',seconds:plannedTotal,templateId:chosenTemplate?.id,
        ...(directorReview ? {directorMessage:message,bible:localBible} : {}),
        shots:slots.map((ids,i)=>localShots[i]??{prompt:fallbackPrompts[i],seconds:durations[i],assetIds:ids,chainFromPrevious:i>0 && continuousMode})}
    }
    // Progress for a browser that asked for it: one JSON line per step, then the result line.
    const streaming=String(req.headers.accept??'').includes('application/x-ndjson')
    const stop=new AbortController()
    reply.raw.on('close',()=>{ if(!reply.raw.writableFinished) stop.abort() })
    let beat:ReturnType<typeof setInterval>|undefined
    const line=(body:object)=>{ if(!reply.raw.writableEnded&&!reply.raw.destroyed) reply.raw.write(JSON.stringify(body)+'\n') }
    if(streaming){
      reply.hijack()
      reply.raw.writeHead(200,{'Content-Type':'application/x-ndjson; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-Accel-Buffering':'no'})
      // Keeps proxies and phones from treating a long, quiet review as a dead connection.
      beat=setInterval(()=>line({tick:true}),15_000)
    }
    const finish=(status:number,body:object)=>{
      clearInterval(beat)
      if(!streaming) return reply.code(status).send(body)
      line(status===200?{result:body}:{error:(body as {error?:string}).error??'分镜建议暂时不可用。',status})
      reply.raw.end()
      return reply
    }
    const onStage=(stage:LoopStage)=>{ if(streaming) line({progress:{stage,label:loopStageLabels[stage]}}) }
    try{
      const templateContext=chosenTemplate?{id:chosenTemplate.id,name:chosenTemplate.name,look:chosenTemplate.look,camera:chosenTemplate.camera,beats:chosenTemplate.beats.map(b=>b.name+'：'+b.intent)}:undefined
      const brandDefaults=brandProductionDefaults()
      const brandContext=(brandDefaults.brand||brandDefaults.endLine||brandDefaults.brandDirection)
        ?{brand:brandDefaults.brand,endLine:brandDefaults.endLine,direction:brandDefaults.brandDirection}:undefined
      const {parts:imageParts,previewedIds}=await buildPlanImageParts(selected)
      const hasVision=imageParts.length>0
      const userJson=JSON.stringify({
        prompt,ratio,
        ...(free
          ? {structure:{mode:'director_decides',targetSeconds:statedTotal,shotSeconds:[3.5,14.5],maxShots:12,selectedAssetCount:assetIds.length}}
          : {seconds:plannedTotal,shotDurations:durations,suggestedShotAssets:slots,shootingMode:continuousMode?'continuous':'shot_by_shot'}),
        hasBgm:Boolean(hasBgm),
        forbiddenStyles:forbiddenStyles.length?forbiddenStyles:undefined,
        template:templateContext,brandMemory:brandContext,references,
        previewedImageIds:hasVision?previewedIds:undefined,
        memory:getTrialPlanningContext(box,assetIds,roles),
      })
      const userContent:string|InputPart[]=hasVision?[{type:'input_text',text:userJson},...imageParts]:userJson
      const visionGuidance=hasVision
        ?'你已收到本次勾选图片的预览（每张图前已标明素材 ID）。先认真看清每张图的真实内容（门头外景、室内环境、招牌菜品、产品细节、人物互动、截图或海报等），再按叙事需要把素材分配到镜头：同一场景的几张图可以放进同一镜互相补充，但不要把无关的照片堆进同一镜；每镜提示词必须贴合该镜所选图片的真实场景与光线，且保证所有勾选素材都被安排出镜；视频未发送画面，勿声称看过视频；不编造未给出的价格、功效或店名。'
        :'素材是标签和职责，没有发送图像或视频；勿声称看过素材，不添加产品功效、价格或品牌。'
      const brandGuidance=brandContext?'若上下文包含 brandMemory（品牌记忆卡），请尊重其视觉气质偏好并严格避开严禁表述，但不要在画面中凭空塞入未要求的文字或广告语。':''
      const directorGuidance = directorReview
        ? '在 directorMessage 里直接和创作者说一两句中文，像开拍前跟对方讲戏一样。用本片的具体人物、物件或动作，说清你安排了什么、接下来值得看哪一处。只讲创作者可见的决定，不写内心推演、不复述整段需求，不声称参考图或视频已经生成。在 bible 中先锁定全片规则：storyArc（一句话写清全片故事与情绪走向，无反转就明确全程克制）、characterLock（固定人物外貌/服装或商品特征，没有人物则写核心主体特征）、visualTone（锁定全片色调、光源方向和质感，绝不允许后镜突然漂成欢快暖光）、soundDesign（统一声音方案；若 hasBgm=true 必须明确“仅留自然环境音与动作声，不生成背景音乐”）、forbidden（列出用户明确禁止的风格及禁画内字幕/水印）。用户的事件、情绪和 forbiddenStyles 优先级高于一切模板。'
        : ''
      const cutGuidance = directorReview
        ? '先确定谁是同一个角色，再写每镜。单镜若超过 7 秒（长段连拍）需要内部切镜，用“镜头1：…镜头2：…”按事情顺序写并用文字写明切换，不写秒数，保证人物和声音浑然一体。相邻两镜若在同一场景且需要切换，必须明显拉开景别或机位角度（例如中景切近景特写、侧后方切正面或手部特写），避免同机位微小变动造成跳切！若本镜需要直接从上一镜的真实结束画面无缝接着演（同场连续动作、情绪延续、无转场），把 chainFromPrevious 设为 true（第 1 镜恒为 false，换场景/换人物时设为 false）。每镜必须写 cutIn（进镜时主体位置、朝向、动作起点）与 cutOut（停在哪个具体动作或视线、下一镜如何接）。所有镜头一律要求不生成画内字幕或水印。台词写进 prompt 时用中文引号“”括起来，并标明谁现场说、谁画外说。'
        : ''
      const director='你是短片导演。按照用户已明确的事实、风格参考给出可审阅的中文拍摄计划。每镜写出主体、动作和机位，每镜最多关联 8 份参考素材 ID；标记为 local 的视频镜头只放该视频 1 个 ID；标记为 first_frame 的首帧图片镜头只放该图片 1 个 ID；多份素材请合理分配到不同镜头使每份都被用上。'+visionGuidance+brandGuidance+'只使用给出的素材 ID，可选空清单。不会启动视频制作。' + creativeDirection('shots') + directorGuidance
      let proposed:{directorMessage?:string;bible?:z.infer<typeof bibleSchema>;skipped?:{assetId:string}[];shots:(z.infer<typeof plannedShot> & {seconds?:number;cutIn?:string;cutOut?:string;chainFromPrevious?:boolean})[]}
      let selfReview:SelfReview|undefined
      if(directorReview){
        const assetNames=Object.fromEntries(selected.map(a=>[a.id,a.name]))
        const loop=await runDirectorLoop({userContent,director,cuts:cutGuidance,free,count,durations,stated:statedTotal,
          assetIds,assetNames,signal:stop.signal,onStage,budgetMs:streaming?LOOP_BUDGET_MS:LOOP_BUDGET_PLAIN_MS})
        proposed=loop.plan
        selfReview=loop.selfReview
      }else{
        proposed=await structuredReply({name:'trial_shot_plan',schema:planSchema,maxTokens:3800,input:[
          {role:'developer',content:director},{role:'user',content:userContent}]})
      }
      if(stop.signal.aborted) return finish(499,{error:'已停止。'})
      const freeShots=free&&directorReview
      if(!freeShots && (proposed.shots.length!==count || proposed.shots.some(s=>new Set(s.assetIds).size!==s.assetIds.length||s.assetIds.some(a=>!assetIds.includes(a)))))
        return finish(422,{error:'导演返回的镜头数或参考清单不匹配，请重试或手动调整。'})
      // A plan the director structured itself: lengths within the limits and every selected file on screen.
      const finalDurations=freeShots?settleDurations(proposed.shots.map(s=>s.seconds??0),statedTotal):durations
      // Files the director left out on purpose (screenshots, duplicates) are not forced back into a shot.
      const skipped=new Set((proposed.skipped??[]).map(s=>s.assetId).filter(id=>assetIds.includes(id)))
      const mustShow=skipped.size<assetIds.length?assetIds.filter(id=>!skipped.has(id)):assetIds
      const finalSlots=freeShots?coverAssets(proposed.shots.map(s=>s.assetIds.filter(id=>assetIds.includes(id))),mustShow):slots
      const finalContinuous=freeShots?(proposed.shots.length<=2&&finalDurations.some(d=>d>=7.5)):continuousMode
      const shots=proposed.shots.map((s,i)=>{
        if(!freeShots&&localShots[i])return localShots[i]!
        // Guarantee per-shot constraints (<=8 refs, single image for first_frame) even if the model over-packed a shot.
        const validIds=(freeShots?finalSlots[i]:s.assetIds).filter(id=>!localRoleSet.has(roles[id]||''))
        const hasFirst=validIds.find(id=>kinds[id]==='image'&&firstRoleRx.test(roles[id]||''))
        const normalized=hasFirst?[hasFirst]:(validIds.length?validIds.slice(0,8):(freeShots?[]:slots[i]))
        const shotPrompt = s.cutIn && s.cutOut ? [s.prompt,'入镜：'+s.cutIn,'出镜：'+s.cutOut].join('\n') : s.prompt
        const canChain = i > 0 && (freeShots || !localShots[i-1]) && !hasFirst && Boolean(s.chainFromPrevious)
        return {prompt:shotPrompt,assetIds:normalized,seconds:finalDurations[i],...(canChain ? {chainFromPrevious:true} : {})}
      })
      if(!freeShots){
        const covered=new Set([...shots.flatMap(shot=>shot.assetIds),...(skipped.size<assetIds.length?skipped:[])])
        const hasSpecialRole=assetIds.some(aid=>localRoleSet.has(roles[aid]||'')||firstRoleRx.test(roles[aid]||''))
        const allIdenticalPack=count>1&&assetIds.length>1&&!hasSpecialRole&&shots.every(shot=>shot.assetIds.length===assetIds.length)
        // Keep the selected media evenly distributed in the review if the director omitted a reference or dumped all assets into every shot.
        if(assetIds.some(id=>!covered.has(id))||allIdenticalPack)shots.forEach((shot,i)=>{shot.assetIds=slots[i]})
      }
      const mergedBible: TrialDirectorBible | undefined = proposed.bible ? {
        storyArc: proposed.bible.storyArc,
        ...(proposed.bible.characterLock ? {characterLock: proposed.bible.characterLock} : {}),
        visualTone: proposed.bible.visualTone,
        soundDesign: proposed.bible.soundDesign,
        forbidden: (() => {
          const baseForbid = (proposed.bible?.forbidden ?? '').trim().replace(/[。；;]+$/, '')
          const extra = forbiddenStyles.filter(s => !baseForbid.includes(s) && !baseForbid.includes(s.slice(0, 2))).map(s => '严禁拍成' + s + '风格')
          return [baseForbid, ...extra].filter(Boolean).join('；') || undefined
        })(),
        shootingMode: allLocal ? 'local' : finalContinuous ? 'continuous' : 'shot_by_shot',
      } : undefined
      const seconds=Number(finalDurations.reduce((n,d)=>n+d,0).toFixed(4))
      return finish(200,{mode:'model',seconds,templateId:chosenTemplate?.id,shots,
        ...(proposed.directorMessage ? {directorMessage:proposed.directorMessage} : {}),
        ...(mergedBible ? {bible:mergedBible} : {}),
        ...(selfReview ? {selfReview} : {})})
    }catch(e){
      if(stop.signal.aborted) return finish(499,{error:'已停止。'})
      return finish(e instanceof ModelServiceError?e.statusCode:e instanceof Error&&e.message.startsWith('导演给的')?422:502,
        {error:e instanceof ModelServiceError||(e instanceof Error&&e.message.startsWith('导演给的'))?(e as Error).message:'分镜建议暂时不可用。'})
    }
  })
}
