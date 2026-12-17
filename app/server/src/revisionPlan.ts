import { createHash, randomUUID } from 'node:crypto'
import { aiShotCredits } from './coverage.js'
import type { CaptionStyle, ColorGrade, ExportQuality, Project, Shot, TransitionStyle, VideoSettings } from './types.js'
import type { PostStyleChange, RevisionChange, RevisionPlan, ShotReorderChange } from './revisionTypes.js'
import { getTemplate } from './templates.js'
import { shotRecovery } from './shotRecovery.js'

type Pricing = Pick<VideoSettings, 'videoModel' | 'resolution' | 'creditsPerSecond'>

const GRADE_LABEL: Record<ColorGrade, string> = {
  natural: '原色通透', warm_film: '暖调胶片', cool_cinema: '冷冽电影', soft_mood: '柔和空气感', vivid_promo: '鲜明促销', bw_art: '黑白银盐',
}
const TRANS_LABEL: Record<TransitionStyle, string> = {
  cut: '干脆硬切', dissolve: '电影叠化', smooth: '柔滑推移', whip: '动感闪切',
}
const CAP_LABEL: Record<CaptionStyle, string> = {
  cinema: '电影宋体', bold: '醒目黑体', editorial: '极简杂志', kinetic: '动感卡点', minimal_tag: '质感标签',
}

// Saving or cancelling a preview may change bookkeeping and updatedAt. Only
// compare the inputs that influence what will actually be rendered or billed.
export function revisionSnapshot(project: Project, pricing: Pricing, priorRevisionId = project.revision?.id ?? null): string {
  const inputs = [project.id, project.stage, project.brief, project.storyboard, project.final, priorRevisionId,
    pricing.videoModel, pricing.resolution, pricing.creditsPerSecond]
  return createHash('sha256').update(JSON.stringify(inputs)).digest('hex')
}

const digits = '零一二三四五六七八九'
const integerPattern = '[0-9０-９零〇一二两三四五六七八九十]+'
const secondsPattern = '(?:[0-9０-９]+(?:[.．][0-9０-９]+)?|[零〇一二两三四五六七八九十]+(?:点[零一二三四五六七八九]+)?|半)'
const shotTarget = '(?:第\\s*' + integerPattern + '\\s*(?:个|号)?\\s*(?:镜头|分镜|镜)|(?:镜头|分镜)\\s*(?:第\\s*)?' + integerPattern
  + '|'+integerPattern+'\\s*号镜头|(?:最后(?:一个)?|首个|首)镜头)'
const endTarget = '(?:片尾|结尾|落版)'
const targetStart = new RegExp('^(?:(?:我想(?:要)?|请|麻烦|帮我)\\s*)*(?:把|将|让|给)?\\s*(' + shotTarget + '|' + endTarget + ')\\s*(.*)$','u')
const nextTarget = new RegExp('(?:然后|接着|另外|同时|以及|并且|还有|再|并|和|、)\\s*(?=(?:把|将|让)?\\s*(?:'+shotTarget+'|'+endTarget+'))','gu')
const shotBeforeConjunction = new RegExp('(?:' + shotTarget + '|第\\s*' + integerPattern + ')\\s*$', 'u')
const anotherTarget = new RegExp(shotTarget+'|'+endTarget,'u')
const quotedEnd: Record<string,string> = {'「':'」','『':'』','“':'”','‘':'’','"':'"'}

function numberValue(text:string):number {
  text=text.normalize('NFKC')
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text)
  if (text==='半') return 0.5
  const [whole, fraction]=text.replaceAll('两','二').replaceAll('〇','零').split('点')
  let n=whole.length===1 ? digits.indexOf(whole) : -1
  const tens=whole.match(/^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/)
  if(tens) n=(tens[1]?digits.indexOf(tens[1]):1)*10+(tens[2]?digits.indexOf(tens[2]):0)
  if(n<0) return NaN
  return fraction ? n + Number('0.'+[...fraction].map(char=>digits.indexOf(char)).join('')) : n
}

// Quoted subtitles often contain commas and even another shot number.
// Split the command outside quotations so their contents stay literal.
function clauses(request:string):string[] {
  const parts:string[]=[]
  let plain='', whole='', closing=''
  function flushPlain() {
    // A conjunction immediately following a shot number is part of a swap
    // ("第一镜和第二镜调换"). A conjunction following an edit starts the next edit.
    const segments = plain.replace(nextTarget, (word, offset) =>
      word.trim() === '和' && shotBeforeConjunction.test(plain.slice(0, offset)) ? word : '，'
    ).split(/[，,。！？!?;；\n]+/)
    whole+=segments[0]
    for(const segment of segments.slice(1)) {
      if(whole.trim()) parts.push(whole.trim())
      whole=segment
    }
    plain=''
  }
  for(const char of request) {
    if(closing) {
      whole+=char
      if(char===closing) closing=''
    } else if(quotedEnd[char]) {
      flushPlain()
      whole+=char
      closing=quotedEnd[char]
    } else plain+=char
  }
  if(closing) throw new Error('字幕引号没有闭合，请补全引号再预览。')
  flushPlain()
  if(whole.trim()) parts.push(whole.trim())
  return parts
}

function shotFor(target:string,project:Project):Shot {
  const shots=project.storyboard!.shots
  const n=target.startsWith('最后') ? shots.length : target.startsWith('首') ? 1
    : numberValue(target.match(new RegExp(integerPattern))![0])
  const shot=shots.find(s=>s.index===n-1)
  if(!shot) throw new Error('找不到「'+target+'」。这个项目有 '+shots.length+' 个镜头，请按分镜序号指定。')
  return shot
}

function captionChange(shot:Shot,text:string,project:Project):Extract<RevisionChange, {kind: 'shot_caption'}> {
  if(project.brief.captions===false) throw new Error('这个项目已关闭字幕。可修改镜头画面，也可以在新建项目时启用字幕。')
  let caption=''
  if(!/^(?:删除|去掉|移除|清空)(?:这一镜的?)?字幕$|^字幕(?:删除|去掉|清空)$/.test(text)) {
    const match=text.match(/^(?:的)?字幕\s*(?:(?:文字)?(?:改成|改为|换成|换为|替换为|替换成|设为|写成|写为)|[：:])\s*[：:]?\s*(.+)$/u)
    if(!match) throw new Error('请写明完整字幕，例如「第 3 镜字幕改为『慢下来，喝杯茶』」。')
    const value=match[1].trim()
    const end=quotedEnd[value[0]]
    if(end && (value.indexOf(end,1)!==value.length-1)) throw new Error('请把新字幕放在一对引号内，其他修改另写一句。')
    if(!end && (anotherTarget.test(value) || /并且|顺便|同时|然后/.test(value)))
      throw new Error('请用引号括住字幕，并把其他修改另写一句。')
    caption=(end ? value.slice(1,-1) : value).trim()
    if(!caption || caption.length>40) throw new Error('每条镜头字幕需要 1 至 40 个字符。若要清空，请说「删除字幕」。')
  }
  if((shot.caption||'')===caption) throw new Error('第 '+(shot.index+1)+' 镜已是这条字幕，请说明希望修改的内容。')
  return {kind:'shot_caption',shotId:shot.id,shotNumber:shot.index+1,label:'第 '+(shot.index+1)+' 镜 · 字幕',
    before:shot.caption||'无字幕',after:caption||'清空字幕',caption,credits:0}
}

const visualEdit = /拉近|推近|推进|推向|靠近|放大|拉远|后拉|推远|缩小|特写|近景|远景|全景|环绕|俯拍|仰拍|摇镜|跟拍|跟踪|追踪|平移|运镜|聚焦|对焦|焦点|暖色|冷色|光线|灯光|光影|构图|慢动作|逆光|改成|改为|换成|换为|改拍|切到|虚化|变亮|调暗|暖一点|冷一点|加点|加入|冒出|入画/u
function visualChange(shot:Shot,text:string,project:Project,pricing:Pricing):Extract<RevisionChange, {kind: 'shot_visual' | 'shot_motion'}> {
  const shotNumber=shot.index+1
  const edit=text.replace(/^(?:的)?(?:把|将)?(?:画面说明|画面要求|画面)?\s*[：:]?\s*/u,'').trim()
  const replacement=edit.match(/^(?:改成|改为|换成|换为)\s*(.+)$/u)
  let instruction=(replacement?.[1] || edit).trim()
  if(quotedEnd[instruction[0]]===instruction.at(-1) && instruction.length>1) instruction=instruction.slice(1,-1).trim()
  if(!instruction || (!replacement && !visualEdit.test(instruction)) || anotherTarget.test(instruction)
    || /字幕|配音|音[量乐轨]|时长|秒|删除|交换|倒序|调换|剪掉|去掉.*镜|新增镜|转场|片头|整[条部片]|所有|全片|其他镜|其它镜|[?？]/u.test(instruction))
    throw new Error('请单独写出第 '+shotNumber+' 镜的画面要求，例如「第 '+shotNumber+' 镜拉近茶壶」。改字幕或片尾时请另写一项。')
  const label='第 '+shotNumber+' 镜 · 画面'
  const before=shot.description
  if(shot.kind==='source_video' || shot.kind==='local_motion') {
    const inward=/(?:拉近|推近|推进|推向|靠近|放大)/u.test(instruction)
    const outward=/(?:拉远|后拉|推远|缩小)/u.test(instruction)
    if(inward===outward || /跟踪|追踪|锁定|跟随|跟拍|环绕|俯拍|仰拍|暖色|冷色|平移|(?:向|往)[左右上下]|光|对焦|聚焦|并|同时|顺便|然后|另外|还要|再(?:把|将|加|调|移)|不要|别|取消|禁止/u.test(instruction))
      throw new Error('第 '+shotNumber+' 镜是本地素材，可在画面中心推近或拉远。请写「第 '+shotNumber+' 镜向中心推近」或「第 '+shotNumber+' 镜向中心拉远」。')
    const motion=inward ? 'in' : 'out'
    if(shot.cameraMotion===motion) throw new Error('第 '+shotNumber+' 镜已经采用这个中心运镜。本地素材只能围绕画面中心推近或拉远。')
    const description='围绕画面中心'+(inward?'推近':'拉远')+'，取景中心固定'
    return {kind:'shot_motion',shotId:shot.id,shotNumber,label,before,description,motion,credits:0,
      after:description+'。本地处理，只改变取景范围，无法追踪指定物体。'}
  }
  if(shotRecovery(shot))
    throw new Error('第 '+shotNumber+' 镜还在生成或上次提交结果待核实，请确认原任务状态后再预览。')
  if(!Number.isFinite(shot.duration) || shot.duration<=0) throw new Error('这个镜头缺少有效时长，无法给出预计积分。')
  if(!Number.isFinite(pricing.creditsPerSecond) || pricing.creditsPerSecond<=0)
    throw new Error('暂时无法估算视频积分，请联系工作室管理员。')
  const description=instruction
  const directive='本次镜头画面要求（优先于原设定中冲突的画面或运镜要求）：'+instruction+'。'
  if(description===shot.description && shot.prompt.startsWith(directive))
    throw new Error('第 '+shotNumber+' 镜已是这项画面要求，请说明希望修改的内容。')
  const prompt=directive+'\n\n原镜头设定：'+(shot.prompt||shot.description)
  const shotCredits=aiShotCredits(shot.duration,pricing.creditsPerSecond)
  const draft=project.stage==='storyboard'
  return {kind:'shot_visual',shotId:shot.id,shotNumber,label,before,after:description,description,prompt,
    credits:draft ? 0 : shotCredits, ...(draft ? {deferredCredits:shotCredits} : {})}
}

const timing = new RegExp('^(?:的)?(店名|品牌名|品牌名称|品牌|落版|画面|时长)?(?:的)?(?:显示|展示|停留)?(?:时间|时长)?\\s*(?:再)?'
  +'(延长到|延长至|缩短到|缩短至|改成|改为|改到|设为|调整为|保持|停留|延长|增加|加长|加|多停留|多停|多留|多显示|多展示|多放|多保留|缩短|减少|减短|减|少停留|少留)'
  +'\\s*(?:了)?\\s*('+secondsPattern+')\\s*秒(?:钟)?(?:左右|整)?$','u')

function endChange(text:string,project:Project):Extract<RevisionChange, {kind: 'end_duration'}> {
  const card=project.storyboard?.endCard
  if(!card?.enabled || project.brief.captions===false || ![card.brand,card.slogan,card.subline].some(value=>value?.trim()))
    throw new Error('片尾目前没有可显示的文字，请先在「片尾」开启落版并填写店名或口号，再预览。')
  const match=text.trim().match(timing)
  if(!match) throw new Error('请写明片尾调整的秒数，例如「片尾店名多留一秒」或「片尾改为 4 秒」。可以先在「片尾」填写或修改店名。')
  const [,subject='',verb,raw]=match
  const brand=card.brand?.trim()||''
  const named=/店名|品牌/.test(subject)
  const brandOnly=named && Boolean(brand)
  const amount=numberValue(raw)
  const increase=/^(?:延长|增加|加长|加|多停留|多停|多留|多显示|多展示|多放|多保留)$/.test(verb)
  const decrease=/^(?:缩短|减少|减短|减|少停留|少留)$/.test(verb)
  if(brandOnly && !increase && !decrease) throw new Error('店名在片尾开始后淡入。请说希望店名「多留几秒」，或指定整张片尾的总时长。')
  const delta=increase ? amount : decrease ? -amount : amount-card.duration
  const duration=Number((card.duration+delta).toFixed(2))
  if(!Number.isFinite(amount) || amount<=0 || duration<1 || duration>30)
    throw new Error('片尾调整后的总时长须在 1 至 30 秒之间，请换一个时长。')
  if(duration===card.duration) throw new Error('片尾已经是 '+duration+' 秒，请指定新的时长。')
  const currentHold=card.brandHoldSeconds??0
  if(brandOnly && delta<0 && currentHold+delta<0)
    throw new Error('店名当前独自停留 '+currentHold+' 秒。若要缩短整张片尾，请写「片尾缩短 '+amount+' 秒」。')
  const brandHoldSeconds=brandOnly ? Number((currentHold+delta).toFixed(2)) : Math.min(currentHold, Math.max(0,duration-1))
  const content=brand || card.slogan?.trim() || card.subline?.trim()
  const label=brandOnly ? '片尾 · 店名停留' : '片尾 · 整张落版时长'
  const before='整张片尾 '+card.duration+' 秒 · '+(brand?'店名「'+brand+'」':'当前文字「'+content+'」')
  let after='整张片尾 '+duration+' 秒'
  if(brandOnly) after+=brandHoldSeconds ? '，末尾 '+brandHoldSeconds+' 秒仅显示「'+brand+'」' : '，店名与其他文字同时结束'
  else if(named) after+='。当前未填写店名，此处调整现有整张片尾。如需单独调整店名，请先在「片尾」填写。'
  return {kind:'end_duration',label,before,after,credits:0,duration,brandHoldSeconds}
}

const shortShotTarget = '(?:' + shotTarget + '|第\\s*' + integerPattern + '\\s*(?:个|号)?)'
const swapPattern = new RegExp('^(?:(?:请|帮我|麻烦)\\s*)*(?:把|将)?\\s*(' + shortShotTarget + ')\\s*(?:和|与|跟)\\s*(' + shotTarget + ')\\s*(?:调换|交换|对调|互换)(?:一下)?(?:顺序|位置)?$', 'u')
const swapVerbFirstPattern = new RegExp('^(?:(?:请|帮我|麻烦)\\s*)*(?:调换|交换|对调|互换)(?:一下)?\\s*(' + shortShotTarget + ')\\s*(?:和|与|跟)\\s*(' + shotTarget + ')(?:的?(?:顺序|位置))?$', 'u')
const movePattern = new RegExp('^(?:(?:请|帮我|麻烦)\\s*)*(?:把|将)?\\s*(' + shotTarget + ')\\s*(?:移到|放到|挪到|调到)\\s*(' + shotTarget + ')\\s*(前|前面|之前|后|后面|之后)$', 'u')

function tryReorderChange(clause: string, project: Project): ShotReorderChange | undefined {
  const shots = project.storyboard!.shots
  const swap = clause.match(swapPattern) ?? clause.match(swapVerbFirstPattern)
  const move = clause.match(movePattern)
  const match = swap || move
  if (!match) return
  const source = shotFor(match[1], project)
  const target = shotFor(match[2], project)
  if (source.id === target.id) throw new Error('两个镜头相同，无需调整。')
  const ids = shots.map(s => s.id)
  const from = ids.indexOf(source.id)
  if (swap) {
    ids[from] = target.id
    ids[shots.indexOf(target)] = source.id
  } else {
    ids.splice(from, 1)
    ids.splice(ids.indexOf(target.id) + (match[3].includes('后') ? 1 : 0), 0, source.id)
  }
  if (ids.every((id, index) => id === shots[index].id)) throw new Error('当前已是这个镜头顺序。')
  const numbers = new Map(shots.map(s => [s.id, `镜${s.index + 1}`]))
  return {
    kind: 'shot_reorder', label: '全片 · 调整镜头顺序', order: ids, credits: 0,
    before: shots.map(s => numbers.get(s.id)).join(' → '), after: ids.map(id => numbers.get(id)).join(' → '),
  }
}

const postStyleFields = ['colorGrade', 'transition', 'captionStyle', 'exportQuality', 'safeZone'] as const

function tryPostStyleChange(clause: string, project: Project): PostStyleChange | undefined {
  const board = project.storyboard!
  const command = clause.replace(/\s+/g, '').replace(/^(?:请|帮我|麻烦|把|将|全片|全局|整体|的)+/u, '')
  const style = command.match(/^(调色|色调|滤镜|转场|字幕(?:样式|风格)?|导出(?:画质|分辨率)?|画质)?(?:改成|改为|换成|换为|设为|改|换|用)?(.+)$/u)
  if (!style) return
  const [, subject, value] = style
  const patch: Partial<Pick<PostStyleChange, typeof postStyleFields[number]>> = {}
  let before = '', after = ''

  if (!subject || ['调色', '色调', '滤镜'].includes(subject)) {
    const grades: [ColorGrade, RegExp][] = [
      ['natural', /^(?:原色(?:通透)?|自然(?:原色)?|取消调色)$/],
      ['warm_film', /^(?:暖调(?:胶片)?|暖色胶片|胶片)$/],
      ['cool_cinema', /^(?:冷冽电影|冷调(?:电影)?|青橙)$/],
      ['soft_mood', /^(?:柔和(?:空气感)?|低饱和|空气感)$/],
      ['vivid_promo', /^(?:鲜明(?:促销)?|高饱和|鲜艳)$/],
      ['bw_art', /^(?:黑白(?:银盐|胶片)?|银盐|单色)$/],
    ]
    const grade = grades.find(([, alias]) => alias.test(value))?.[0]
    if (grade) {
      const current = board.colorGrade ?? project.brief.colorGrade ?? 'natural'
      patch.colorGrade = grade
      before = GRADE_LABEL[current]; after = GRADE_LABEL[grade]
    }
  }
  if (!subject || subject === '转场') {
    const transitions: [TransitionStyle, RegExp][] = [
      ['cut', /^(?:硬切|干脆硬切|取消转场)$/], ['dissolve', /^(?:(?:丝滑|电影)?叠化|淡入淡出|溶解)$/],
      ['smooth', /^(?:柔滑(?:推移)?|推移|丝滑)$/], ['whip', /^(?:甩镜|(?:动感)?闪切|快切)$/],
    ]
    const transition = transitions.find(([, alias]) => alias.test(value))?.[0]
    if (transition) {
      const current = board.transition ?? project.brief.transition ?? 'cut'
      patch.transition = transition
      before = TRANS_LABEL[current]; after = TRANS_LABEL[transition]
    }
  }
  if (subject?.startsWith('字幕')) {
    const styles: [CaptionStyle, RegExp][] = [
      ['kinetic', /^(?:动感(?:卡点|弹跳)?|卡点|弹跳)$/], ['editorial', /^(?:(?:极简)?杂志)$/],
      ['minimal_tag', /^(?:(?:质感)?标签|胶囊|底框)$/], ['bold', /^(?:(?:醒目)?黑体|醒目)$/],
      ['cinema', /^(?:(?:电影)?宋体|电影|衬线)$/],
    ]
    const caption = styles.find(([, alias]) => alias.test(value))?.[0]
    if (caption) {
      if (project.brief.captions === false) throw new Error('这个项目已关闭字幕。')
      const current = board.captionStyle ?? project.brief.captionStyle ?? getTemplate(board.templateId).captionStyle
      patch.captionStyle = caption
      before = CAP_LABEL[current]; after = CAP_LABEL[caption]
    }
  }
  if (!subject || /^(?:导出|画质)/.test(subject)) {
    const quality = value.match(/^(1080p|720p)(?:高清)?$/i)?.[1].toLowerCase() as ExportQuality | undefined
    if (quality) {
      patch.exportQuality = quality
      before = board.exportQuality ?? project.brief.exportQuality ?? '720p'; after = quality
    }
  }
  const safe = command.match(/^(开启|打开|启用|关闭|取消)(?:抖音|小红书|平台)?(?:防遮挡)?安全区$/)
  if (safe) {
    patch.safeZone = !['关闭', '取消'].includes(safe[1])
    before = (board.safeZone ?? project.brief.safeZone) ? '开启安全区' : '关闭安全区'
    after = patch.safeZone ? '开启安全区' : '关闭安全区'
  }
  if (!after) return
  if (before === after) throw new Error('全片已使用这个后期设置。')
  return { kind: 'post_style', label: '全片 · 后期设置', before, after, credits: 0, ...patch }
}

export function buildRevisionPlan(project:Project,request:string,pricing:Pricing):RevisionPlan {
  if(typeof request!=='string' || !request.trim() || request.length>2000)
    throw new Error('请输入 1 至 2000 个字符的改片要求。')
  const stage=project.stage
  if(!project.storyboard || !(stage==='storyboard' || stage==='review_shots' || stage==='done'))
    throw new Error('请等项目进入分镜确认、镜头检查或成片阶段，再预览修改。')
  const changes:RevisionChange[]=[]
  const targets=new Set<string>()
  const parts=clauses(request.trim())
  for(let i=0;i<parts.length;i++) {
    const clause=parts[i]
    if(/^(?:其他|其它|其余|剩[下余]的?)(?:镜头|部分|画面|内容)?(?:都|全部|一律)?(?:保留(?:原样)?|不[要用]?改(?:动)?|不[要用]?动|[保维]持(?:原样|不变)|不变)$/.test(clause)) continue
    if(/^(?:请)?(?:保留|不要改|别改|不要动|别动)(?:其他|其余|其它)(?:镜头|部分|画面|内容)(?:原样)?$/.test(clause)) continue
    const reorder = tryReorderChange(clause, project)
    if (reorder) {
      if (targets.has('reorder')) throw new Error('镜头顺序有重复要求，请合并成一句再预览。')
      targets.add('reorder')
      changes.push(reorder)
      continue
    }
    const postStyle = tryPostStyleChange(clause, project)
    if (postStyle) {
      const existingPost = changes.find((c): c is PostStyleChange => c.kind === 'post_style')
      if (existingPost) {
        if (postStyleFields.some(key => existingPost[key] !== undefined && postStyle[key] !== undefined))
          throw new Error('同一后期设置有重复要求，请合并成一句再预览。')
        const before = `${existingPost.before}；${postStyle.before}`
        const after = `${existingPost.after}；${postStyle.after}`
        Object.assign(existingPost, postStyle, { before, after })
      } else changes.push(postStyle)
      continue
    }
    const match=clause.match(targetStart)
    if(!match) throw new Error('未能确定「'+clause.slice(0,45)+'」要改哪一处。请指定镜头序号、片尾或全片调色/转场，每一项单独说明。')
    const target=match[1]
    let body=match[2]
    if(!body && parts[i+1] && !targetStart.test(parts[i+1])) body=parts[++i]
    let change:RevisionChange
    if(new RegExp('^'+endTarget+'$').test(target)) change=endChange(body,project)
    else {
      const shot=shotFor(target,project)
      change=/^(?:的?字幕|(?:删除|移除|清空|去掉)(?:这一镜的?)?字幕)/.test(body) ? captionChange(shot,body,project)
        : visualChange(shot,body,project,pricing)
    }
    const key=change.kind==='end_duration' ? 'end' : change.shotId+':'+change.kind
    if(targets.has(key)) throw new Error('「'+change.label+'」有重复要求，请合并成一句再预览。')
    targets.add(key)
    changes.push(change)
  }
  if(!changes.length) throw new Error('请写出至少一处具体修改。')
  const estimatedCredits=changes.reduce((total,c)=>total+c.credits,0)
  const deferredCredits=changes.reduce((total,c)=>total+(c.deferredCredits??0),0)
  return {id:randomUUID(),projectId:project.id,stage,request:request.trim(),snapshot:revisionSnapshot(project,pricing),
    changes,estimatedCredits,deferredCredits}
}
