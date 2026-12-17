/**
 * Turns one sentence about a finished cut into one change to it, such as "第 2 镜换成俯拍" or
 * "第 1 镜字幕改成「早安」". The sentence is read on this device; the server prices and checks the
 * change as it does for the edit panel. A sentence that names no shot asks which one; a sentence about
 * the whole film ("改成横屏", "再做一版更暖的") is a new version.
 */
import type { ProjectMedia } from '../pages/projectData'
import type { TrialMusic, TrialShot, TrialVersion } from '../../../server/src/trialTypes'
import type { QuoteInput } from './api'
import { colorGradeName, detectColorGrade, matchMusicTrack, readBrief, splitEndCardText } from './brief'
import { referencesOf } from './references'

export type Understood =
  | { kind: 'edit'; input: QuoteInput; label: string }
  /** Which shot, or for a named shot, what to change. */
  | { kind: 'ask'; question: string; shot?: number }
  | { kind: 'whole' }
  | { kind: 'error'; message: string }

const digits: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
function value(text: string) {
  if (/^\d+(?:\.\d+)?$/.test(text)) return Number(text)
  if (text === '半') return 0.5
  const [whole, fraction] = text.split('点')
  let n = whole in digits ? digits[whole] : NaN
  const tens = /^([一二两三四五六七八九])?十([一二三四五六七八九])?$/.exec(whole)
  if (tens) n = (tens[1] ? digits[tens[1]] : 1) * 10 + (tens[2] ? digits[tens[2]] : 0)
  return fraction && Number.isFinite(n) ? n + Number('0.' + [...fraction].map(c => digits[c] ?? '').join('')) : n
}
const N = '(\\d{1,2}|[一二两三四五六七八九十]{1,3})'
const S = '(\\d{1,3}(?:\\.\\d{1,2})?|[一二两三四五六七八九十]{1,3}(?:点[一二三四五六七八九])?|半)'
const shotWord = '(?:镜头|分镜|镜)'
const targetPattern = new RegExp(`第\\s*${N}\\s*(?:个|号)?\\s*${shotWord}|(?:镜头|分镜)\\s*${N}(?![\\d秒])|${N}\\s*号\\s*${shotWord}`
  + `|(最后|末尾|最末)(?:一|那)?\\s*(?:个)?\\s*${shotWord}|(开头|首|第一)(?:个|那)?\\s*${shotWord}`, 'g')

type Target = { n: number; at: number; end: number }
function targets(text: string, count: number): Target[] {
  const found: Target[] = []
  for (const m of text.matchAll(targetPattern)) {
    const n = m[4] ? count : m[5] ? 1 : value(m[1] ?? m[2] ?? m[3])
    if (!found.some(t => t.n === n)) found.push({ n, at: m.index!, end: m.index! + m[0].length })
  }
  return found
}

const frame = (seconds: number) => Math.round(seconds * 24) / 24
const length = (shot: TrialShot) => (shot.timelineFrames ?? Math.round(shot.seconds * 24)) / 24
const shown = (n: number) => Number(n.toFixed(2)) + ' 秒'
const label = (n: number) => '第 ' + n + ' 镜'
const quotes: Record<string, string> = { '「': '」', '『': '』', '“': '”', '"': '"', '‘': '’' }
/** Words that carry no instruction once the shot and the operation are known. */
const filler = /[\s，,。.！!？?、；;：:~～]|请|帮我|麻烦|把|将|让|给|一下|吧|了|呢|啊|的|这个|这一|那个|镜头|分镜|镜|画面|部分|一点|一些|再/g

/** A time span inside one shot, from words such as "前 2 秒", "最后 1 秒" or "1 到 3 秒". */
function spanOf(text: string, shot: TrialShot) {
  const len = length(shot)
  let m = new RegExp(`(?:第\\s*)?${S}\\s*秒?\\s*(?:到|至|-|~)\\s*(?:第\\s*)?${S}\\s*秒`).exec(text)
  if (m) return { start: value(m[1]), end: value(m[2]) }
  m = new RegExp(`(?:前|开头|最前面?的?)\\s*${S}\\s*秒`).exec(text)
  if (m) return { start: 0, end: value(m[1]) }
  m = new RegExp(`(?:后|最后|结尾|末尾)\\s*${S}\\s*秒`).exec(text)
  if (m) return { start: len - value(m[1]), end: len }
}

/** The new window of a shot from words such as "剪掉前 1 秒", "剪到 3 秒" or "延长 1 秒". */
function trimOf(text: string, shot: TrialShot): { start: number; end: number } | 'unclear' | undefined {
  const len = length(shot)
  const rules: [RegExp, (n: number) => { start: number; end: number }][] = [
    [new RegExp(`(?:剪掉|去掉|删掉|裁掉|不要|砍掉)\\s*(?:开头|前面?|最前面?)的?\\s*${S}\\s*秒`), n => ({ start: n, end: len })],
    [new RegExp(`(?:剪掉|去掉|删掉|裁掉|不要|砍掉)\\s*(?:结尾|后面?|最后面?|末尾)的?\\s*${S}\\s*秒`), n => ({ start: 0, end: len - n })],
    [new RegExp(`(?:开头|前面?|最前面?)的?\\s*${S}\\s*秒\\s*(?:剪掉|去掉|删掉|裁掉|不要)`), n => ({ start: n, end: len })],
    [new RegExp(`(?:结尾|后面?|最后面?|末尾)的?\\s*${S}\\s*秒\\s*(?:剪掉|去掉|删掉|裁掉|不要)`), n => ({ start: 0, end: len - n })],
    [new RegExp(`(?:只要|只留|只保留|保留|留)\\s*(?:前|开头)\\s*${S}\\s*秒`), n => ({ start: 0, end: n })],
    [new RegExp(`(?:只要|只留|只保留|保留|留)\\s*(?:后|最后|结尾)\\s*${S}\\s*秒`), n => ({ start: len - n, end: len })],
    [new RegExp(`(?:剪到|剪成|缩短到|缩短为|缩短至|缩到|控制在|延长到|延长至|拉长到|加长到|改成|改为|变成|调成|调到)\\s*${S}\\s*秒`), n => ({ start: 0, end: n })],
    [new RegExp(`(?:缩短|剪短|减少|减掉|剪掉|短)\\s*${S}\\s*秒`), n => ({ start: 0, end: len - n })],
    [new RegExp(`(?:延长|加长|拉长|增加|多留|多)\\s*${S}\\s*秒`), n => ({ start: 0, end: len + n })],
  ]
  for (const [pattern, make] of rules) {
    const m = pattern.exec(text)
    if (m) { const span = make(value(m[1])); return { start: frame(span.start), end: frame(span.end) } }
  }
  if (/剪短|缩短|短一点|短一些|延长|加长|拉长|长一点|长一些|剪一下|修剪/.test(text)) return 'unclear'
}

function quoted(text: string) {
  for (const [open, close] of Object.entries(quotes)) {
    const start = text.indexOf(open), end = text.indexOf(close, start + 1)
    if (start >= 0 && end > start) return text.slice(start + 1, end).trim()
  }
}
function captionOf(text: string): string | undefined {
  if (/(?:删除|删掉|去掉|清空|不要|拿掉|取消|去除)\s*(?:这一?镜|这个镜头)?\s*的?\s*字幕|字幕\s*(?:删除|删掉|去掉|清空|不要了?|拿掉|取消)/.test(text)) return ''
  const inQuotes = quoted(text)
  if (inQuotes !== undefined) return inQuotes
  const m = /字幕\s*(?:改成|改为|换成|换为|写成|写为|写|设为|设成|用|是|为)?\s*[：:]?\s*(.+)$/.exec(text)
    ?? /(?:加|加上|配上|打上|添上?)\s*(?:一句|一行|一条)?\s*字幕\s*[：:]?\s*(.+)$/.exec(text)
  return m?.[1].replace(/[。.！!]+$/, '').trim() || undefined
}

const wholeFilm = /整体|(?:再|重新)(?:做|拍|来|生成)\s*(?:一|1)\s*(?:版|条|个|遍)|整条|整个片|整部|全片|所有镜头|每个镜头|全部镜头|画幅|横屏|竖屏|方形|\d+\s*[:：比]\s*\d+/
const editWords = /字幕|静音|声音|原声|删|剪|缩短|延长|加长|拉近|推近|放大|重做|重新生成|换成|改成|改为|换一下|这一镜|这段|这个镜头|这个画面|那个镜头/

/** One sentence about a finished version, read as one change to it. */
export function understand(raw: string, version: TrialVersion, assets: ProjectMedia[], music: TrialMusic[] = []): Understood {
  // Full-width digits read as numbers; everything else, captions especially, keeps her own characters.
  const text = raw.trim().replace(/[０-９]/g, d => String.fromCharCode(d.charCodeAt(0) - 0xFEE0))
  const shots = version.shots
  const found = targets(text, shots.length)
  const missing = found.find(t => !Number.isFinite(t.n) || t.n < 1 || t.n > shots.length)
  if (missing) return { kind: 'error', message: '这一版只有 ' + shots.length + ' 个镜头' + (Number.isFinite(missing.n) ? '，没有第 ' + missing.n + ' 镜' : '') + '。' }
  const locks = shots.filter(s => s.locked).map(s => s.id)
  const local = { versionId: version.id, ratio: version.ratio, assetIds: [], roles: {}, locks, prompt: raw.trim() }

  // Whole-version free packaging edits: background music and endcard (no shot regeneration, 0 credits).
  if (!found.length && /(?:配乐|背景音乐|\bbgm\b|(?:加|配|换)(?:一?首|点)?(?:背景)?音乐)/i.test(text)) {
    if (/(?:不要|不用|去掉|关掉|关闭|删除|删掉|取消|拿掉)\s*(?:背景)?(?:配乐|音乐|\bbgm\b)|(?:配乐|背景音乐|\bbgm\b)\s*(?:去掉|关掉|不要了?|取消|删掉)/i.test(text)) {
      if (!version.bgmId) return { kind: 'error', message: '这一版本来就没有配乐。' }
      return { kind: 'edit', label: '去掉配乐', input: { ...local, operation: 'music', bgmId: null } }
    }
    if (!music.length) return { kind: 'error', message: '音乐库里还没有配乐，请先到「音乐库」导入音频。' }
    const swap = /换(?:一?首|个)?/.test(text)
    if (swap && music.length === 1 && version.bgmId === music[0].id) {
      return { kind: 'error', message: '音乐库里目前只有「' + music[0].name + '」这一首配乐。' }
    }
    const picked = matchMusicTrack(text, music, swap ? version.bgmId : undefined)
    if (!picked) {
      const names = music.slice(0, 5).map(m => '「' + m.name.replace(/\.[^.]+$/, '') + '」').join('、')
      return { kind: 'error', message: '音乐库里没找到这首配乐，当前可选：' + names + '。' }
    }
    if (picked.id === version.bgmId) return { kind: 'error', message: '这一版已经在用「' + picked.name + '」了。' }
    return { kind: 'edit', label: '配乐 · ' + picked.name, input: { ...local, operation: 'music', bgmId: picked.id } }
  }

  // Whole-version free color grading: "全片换冷调电影", "调色改成暖调胶片".
  if (!found.length) {
    const grade = detectColorGrade(text)
    if (grade && /调色|色调|胶片|冷调|暖调|黑白|原色|氛围|通透/.test(text) && !/重做|重新生成|再做一版/.test(text)) {
      const cur = version.colorGrade ?? 'natural'
      if (grade === cur) return { kind: 'error', message: '这一版已经是「' + (colorGradeName(grade) ?? '原色自然') + '」了。' }
      return { kind: 'edit', label: '全片调色 · ' + (colorGradeName(grade) ?? grade), input: { ...local, operation: 'grade', colorGrade: grade } }
    }
  }

  if (!found.length && /片尾|落版/.test(text)) {
    if (/(?:不要|不用|去掉|删除|删掉|取消|拿掉|清空)\s*(?:片尾|落版)|(?:片尾|落版)\s*(?:不要了?|去掉|删掉|取消|清空)/.test(text)) {
      if (!version.endCard) return { kind: 'error', message: '这一版本来就没有片尾。' }
      return { kind: 'edit', label: '去掉片尾', input: { ...local, operation: 'endcard', endCard: null } }
    }
    const inQuote = quoted(text)
    const after = /(?:片尾|落版)\s*(店名|品牌|口号|信息|文案|文字)?\s*(?:改成|改为|换成|写成|设为|加上?|写上?|用|是)?\s*[：:]?\s*(.+)$/.exec(text)
    const body = (inQuote ?? after?.[2] ?? '').replace(/[。.！!]+$/, '').trim()
    if (!body) return { kind: 'error', message: '片尾要写什么？例如「片尾改成：秋日茶馆 · 桂花拿铁上市」。' }
    const kind = after?.[1]
    const nextCard = kind === '店名' || kind === '品牌'
      ? { brand: body.slice(0, 30), ...(version.endCard?.endLine ? { endLine: version.endCard.endLine } : {}) }
      : kind === '口号' || kind === '信息' || kind === '文案'
        ? { ...(version.endCard?.brand ? { brand: version.endCard.brand } : {}), endLine: body.slice(0, 60) }
        : splitEndCardText(body)
    if (!nextCard) return { kind: 'error', message: '片尾要写什么？例如「片尾改成：秋日茶馆 · 桂花拿铁上市」。' }
    if (JSON.stringify(nextCard) === JSON.stringify({ ...(version.endCard?.brand ? { brand: version.endCard.brand } : {}), ...(version.endCard?.endLine ? { endLine: version.endCard.endLine } : {}) })) {
      return { kind: 'error', message: '片尾已经是这个内容了。' }
    }
    return { kind: 'edit', label: '修改片尾', input: { ...local, operation: 'endcard', endCard: nextCard } }
  }

  // Moving shots: "第 2 镜和第 3 镜换一下位置", "把第 3 镜放到最前面".
  if (found.length === 2 && /交换|对调|调换|互换|换(?:一下|个)?位置|换(?:一下)?顺序/.test(text)) {
    const order = shots.map(s => s.id), [a, b] = found.map(t => t.n - 1)
    ;[order[a], order[b]] = [order[b], order[a]]
    return { kind: 'edit', label: label(found[0].n) + '与' + label(found[1].n) + ' · 交换位置', input: { ...local, operation: 'reorder', order } }
  }
  const move = /(?:放到|移到|挪到|调到|放在|移至|挪至)\s*(最前面?|开头|最开始|最后面?|结尾|末尾)/.exec(text)
  if (found.length === 1 && move) {
    const order = shots.map(s => s.id), [moved] = order.splice(found[0].n - 1, 1)
    if (/前|开/.test(move[1])) order.unshift(moved); else order.push(moved)
    return { kind: 'edit', label: label(found[0].n) + ' · 调整位置', input: { ...local, operation: 'reorder', order } }
  }

  // A new shot: "在第 2 镜后面加一个镜头：咖啡倒进杯子", "结尾加一个门店招牌的镜头".
  const insert = new RegExp(`(?:加|插入|插|增加|补|添|多加)\\s*(?:上)?\\s*(?:一|1)?\\s*(?:个|段|条)?\\s*(?:${S}\\s*秒钟?的?)?\\s*(?:新的?)?\\s*(?:镜头|镜|空镜|画面|片段)`).exec(text)
  // "加一个门店招牌的镜头": what the new shot shows comes before "的镜头".
  const described = !insert && new RegExp(`(?:加|插入|增加|补|添|多加)\\s*(?:上)?\\s*(?:一|1)?\\s*(?:个|段|条)\\s*(?:${S}\\s*秒钟?的?)?\\s*([^，,。：:]{1,24}?)的\\s*(?:镜头|空镜|画面|片段)`).exec(text)
  if (insert || described) {
    const after = /(?:在|于)?\s*(第\s*\S+?\s*(?:个|号)?\s*(?:镜头|分镜|镜))\s*(?:之|的)?\s*(前|后)/.exec(text)
    const start = !after && /开头|片头|最前面?|最开始/.test(text)
    const parent = after ? shots[found[0]?.n - 1] : start ? shots[0] : shots.at(-1)!
    if (!parent) return { kind: 'error', message: '新镜头要放在哪里？例如「在第 2 镜后面加一个镜头：咖啡倒进杯子」。' }
    let cursor = 0
    const bounds = shots.map(s => cursor += length(s))
    const index = shots.indexOf(parent)
    const at = after?.[2] === '前' || start ? (index ? bounds[index - 1] : 0) : undefined
    const verb = (insert || described) as RegExpExecArray
    let shows = described ? described[2] : text.split(/[：:]/).slice(1).join('：').trim()
    if (!shows) shows = text.slice(verb.index! + verb[0].length).replace(/^[，,\s]*(?:是|拍|内容是)?/, '').trim()
    if (!shows) shows = text.slice(0, verb.index!).replace(targetPattern, '').replace(/(?:在|于)?\s*(?:之|的)?\s*[前后](?:面|边)?|开头|片头|结尾|片尾|最前面?|最后面?|末尾/g, '').replace(filler, '')
    shows = shows.replace(/^(?:一个|一段|个)?\s*/, '').replace(/的?(?:镜头|画面|空镜)$/, '').replace(/[。.]+$/, '').trim()
    if (!shows) return { kind: 'error', message: '新镜头要拍什么？例如「结尾加一个镜头：门店招牌特写」。' }
    const seconds = Math.min(14.5, Math.max(1, readBrief(text).seconds ?? 4))
    const where = at === 0 ? '片头' : at !== undefined ? label(index + 1) + '前' : label(index + 1) + '后'
    return { kind: 'edit', label: '插入镜头 · ' + where, input: { ...local, operation: 'insert', prompt: shows, shotId: parent.id, seconds, ...(at !== undefined ? { at } : {}) } }
  }

  if (found.length > 1) return { kind: 'error', message: '我一次改一处。先说第一处，等这一版做好再说下一处。' }
  const stated = readBrief(text, music)
  if (!found.length && (wholeFilm.test(text) || stated.ratio || stated.templateId)) return { kind: 'whole' }
  if (!found.length && shots.length > 1) return editWords.test(text) ? { kind: 'ask', question: '要改哪一镜？' } : { kind: 'whole' }
  const n = found[0]?.n ?? 1
  const shot = shots[n - 1]
  const rest = found.length ? text.slice(0, found[0].at) + ' ' + text.slice(found[0].end) : text
  const target = { ...local, shotId: shot.id }

  // One-click subtitle erasure for unwanted model-rendered in-frame text.
  if (/(?:擦掉|擦除|抹掉|去掉|去除)\s*(?:这一?镜|这个镜头)?\s*的?\s*(?:画内|画面里?的?|模型(?:乱加|生成)?的?)?\s*(?:字|文字|乱码|字幕|花字)/.test(rest) && /擦|抹|画内|画面|模型|乱码/.test(rest)) {
    if (shot.localVideoId) return { kind: 'error', message: label(n) + '是本地原片，不上传擦字幕。' }
    return { kind: 'edit', label: label(n) + ' · 擦除画内字', input: { ...target, operation: 'erase_subtitle' } }
  }

  const unquoted = rest.replace(/「[^」]*」|『[^』]*』|“[^”]*”|"[^"]*"|‘[^’]*’/g, ' ')
  const wantsCaption = /字幕/.test(unquoted)
  const muteClause = new RegExp(
    `(?:(?:开头|前面?|最前面?|结尾|后面?|最后面?|末尾|前|后|最后)的?\\s*${S}\\s*秒\\s*的?\\s*)?`
    + `(?:静音|消音|没有声音|不要有声音|(?:去掉|关掉|不要|拿掉|关闭|删掉|去除)\\s*(?:(?:开头|前面?|最前面?|结尾|后面?|最后面?|末尾|前|后|最后)的?\\s*${S}\\s*秒\\s*的?)?\\s*(?:原声|声音|音频|背景音|声))`,
    'g',
  )
  let wantsMute = false
  const withoutMute = unquoted.replace(muteClause, () => { wantsMute = true; return ' ' })
  const trim = trimOf(withoutMute, shot)
  if ((wantsCaption && wantsMute) || (wantsCaption && trim) || (wantsMute && trim)) {
    const actions = [wantsCaption && '改字幕', wantsMute && '静音', trim && '剪时长'].filter(Boolean).join('、')
    return { kind: 'error', message: '这句话同时提了' + label(n) + '的「' + actions + '」，我一次改一项更稳妥，请分两句告诉我。' }
  }

  if (wantsCaption) {
    const caption = captionOf(rest)
    if (caption === undefined) return { kind: 'error', message: '字幕要写什么？例如「' + label(n) + '字幕改成「早安」」。' }
    if (caption.length > 100) return { kind: 'error', message: '一条字幕最多 100 个字。' }
    if ((shot.caption ?? '') === caption) return { kind: 'error', message: label(n) + (caption ? '已经是这条字幕了。' : '本来就没有字幕。') }
    return { kind: 'edit', label: label(n) + ' · ' + (caption ? '字幕' : '去掉字幕'), input: { ...target, operation: 'caption', caption } }
  }
  if (wantsMute) {
    const span = spanOf(rest, shot)
    return { kind: 'edit', label: label(n) + ' · 静音', input: { ...target, operation: 'mute', ...(span ? { range: { start: frame(span.start), end: frame(span.end) } } : {}) } }
  }
  if (trim === 'unclear') return { kind: 'error', message: label(n) + '现在 ' + shown(length(shot)) + '，要剪到几秒？例如「' + label(n) + '剪到 3 秒」。' }
  if (trim) {
    const lower = -(shot.startFrame ?? 0) / 24
    const upper = ((shot.sourceFrames ?? Math.round(length(shot) * 24)) - (shot.startFrame ?? 0)) / 24
    if (trim.end <= trim.start || trim.end - trim.start < 0.5) return { kind: 'error', message: label(n) + '只有 ' + shown(length(shot)) + '，这样剪就没有画面了。' }
    if (trim.end > upper + 1e-6 || trim.start < lower - 1e-6)
      return { kind: 'error', message: label(n) + '最多能放到 ' + shown(upper - Math.max(lower, trim.start)) + '，原片的余量用完了。要更长，可以说「重做' + label(n) + '」。' }
    if (trim.end - trim.start > 15) return { kind: 'error', message: '一个镜头最长 15 秒。' }
    return { kind: 'edit', label: label(n) + ' · ' + shown(trim.end - trim.start), input: { ...target, operation: 'trim', range: trim } }
  }
  const leftover = (pattern: RegExp) => rest.replace(pattern, '').replace(new RegExp(`(?:前|后|最后|开头|结尾)?\\s*${S}\\s*秒`, 'g'), '').replace(filler, '')
  if (/删掉|删除|去掉|移除|拿掉|不要|剪掉|砍掉/.test(rest) && !leftover(/删掉|删除|去掉|移除|拿掉|不要|剪掉|砍掉/g)) {
    if (shots.length === 1) return { kind: 'error', message: '这一版只有一个镜头，至少要保留一个。' }
    return { kind: 'edit', label: label(n) + ' · 移除', input: { ...target, operation: 'delete' } }
  }
  if (/拉近|推近|放大|近一点|近点|靠近|裁近|凑近/.test(rest) && !leftover(/向?(?:画面)?中心|拉近|推近|放大|近一点|近点|靠近|裁近|凑近|稍微|往里/g)) {
    const span = spanOf(rest, shot)
    return { kind: 'edit', label: label(n) + ' · 拉近', input: { ...target, operation: 'crop', ...(span ? { range: { start: frame(span.start), end: frame(span.end) } } : {}) } }
  }

  // Anything else about the picture regenerates this shot, keeping its references.
  const references = referencesOf(shot, assets)
  const redo = /重做|重新生成|重拍|再生成|重来|再来一(?:次|遍)/.test(rest) && !leftover(/重做|重新生成|重拍|再生成|重来|再来一(?:次|遍)/g)
  const instruction = rest.replace(/^[\s，,]*(?:请|帮我|麻烦)?\s*(?:把|将|让|给)?\s*/, '').replace(/^[\s，,的]*(?:画面)?\s*(?:改成|改为|换成|换为|变成|拍成|改拍成?|调成|弄成)?\s*/, '')
    .replace(/[。.]+$/, '').trim()
  if (!redo && !instruction) return { kind: 'ask', question: label(n) + '要怎么改？', shot: n }
  const prompt = redo ? shot.prompt : instruction + '（其余沿用原镜头：' + shot.prompt + '）'
  return { kind: 'edit', label: label(n) + ' · 重做', input: { ...target, operation: 'reroll', prompt, assetIds: references.ids, roles: references.roles, seconds: shot.seconds } }
}

/** Whether a sentence names a shot, such as "第 2 镜" or "最后一个镜头". */
export function namesShot(text: string) { return targets(text, 99).length > 0 }
/** A reply that only names a shot ("第二个", "2"), when the studio asked which one. */
export function shotAnswer(text: string) {
  const m = new RegExp(`^(?:就是|是)?\\s*(?:第\\s*)?${N}\\s*(?:个|号)?\\s*(?:镜头|分镜|镜)?\\s*(?:吧|的)?[。.!！]?$`).exec(text.trim())
  return m ? value(m[1]) : undefined
}

/** The version a sentence changes: the newest one she has not set aside. */
export function editBase(state: { versions: TrialVersion[]; events: { kind: string; versionId?: string }[]; currentVersionId?: string }) {
  const rejected = (v: TrialVersion) => state.events.filter(e => e.versionId === v.id && ['adopt', 'rollback', 'reject'].includes(e.kind)).at(-1)?.kind === 'reject'
  return state.versions.filter(v => v.status === 'ready' && !rejected(v)).at(-1) ?? state.versions.find(v => v.id === state.currentVersionId && v.status === 'ready')
}

export { rootPrompt } from '../../../shared/trialStory.js'
