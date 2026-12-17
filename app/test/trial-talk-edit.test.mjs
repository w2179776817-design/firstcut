// One sentence about a finished cut, read as one change to it (web/src/trial/talkEdit.ts).
import assert from 'node:assert/strict'
import test from 'node:test'
import { understand, editBase, rootPrompt } from '../web/src/trial/talkEdit.ts'
import { readBrief, settingsOnly, requestOf } from '../web/src/trial/brief.ts'
import { choiceFromVersion } from '../web/src/trial/references.ts'

const shot = (id, prompt, extra = {}) => ({ id, prompt, seconds: 4, timelineFrames: 96, startFrame: 6, sourceFrames: 120, assetIds: ['img'], roles: { img: 'style' }, status: 'ready', ...extra })
const version = { id: 'v2', status: 'ready', operation: 'create', prompt: '咖啡馆早晨', ratio: '9:16',
  shots: [shot('s1', '门头外景'), shot('s2', '咖啡特写', { caption: '早安' }), shot('s3', '店员微笑')] }
const assets = [{ id: 'img', kind: 'image', name: '门头.jpg', url: '/x' }]
const read = text => understand(text, version, assets)
const edit = text => { const u = read(text); assert.equal(u.kind, 'edit', text + ' → ' + JSON.stringify(u)); return u.input }

test('captions: set, quoted, cleared, unchanged', () => {
  assert.deepEqual(pick(edit('第 1 镜字幕改成「早上好，欢迎光临」')), { operation: 'caption', shotId: 's1', caption: '早上好，欢迎光临' })
  assert.equal(edit('给最后一个镜头加上字幕：明天见').caption, '明天见')
  assert.equal(edit('第三镜加字幕 明天见').shotId, 's3')
  assert.equal(edit('去掉第2镜的字幕').caption, '')
  assert.equal(read('第2镜字幕改成「早安」').kind, 'error')
  // The version keeps her own words, punctuation included.
  assert.equal(edit('第 1 镜字幕改成「早上好，欢迎光临」').prompt, '第 1 镜字幕改成「早上好，欢迎光临」')
})
function pick(input) { return { operation: input.operation, shotId: input.shotId, caption: input.caption } }

test('free edits keep the version, its frame and its locks', () => {
  const muted = edit('第二镜静音')
  assert.equal(muted.operation, 'mute'); assert.equal(muted.versionId, 'v2'); assert.equal(muted.ratio, '9:16')
  assert.deepEqual(muted.assetIds, []); assert.equal(muted.range, undefined)
  assert.deepEqual(edit('第2镜前2秒去掉声音').range, { start: 0, end: 2 })
  assert.equal(edit('删掉第3镜').operation, 'delete')
  assert.equal(edit('第三个镜头不要了').operation, 'delete')
  assert.equal(edit('第1镜拉近一点').operation, 'crop')
})

test('trims read as a new window of the shot', () => {
  assert.deepEqual(edit('第2镜剪到3秒').range, { start: 0, end: 3 })
  assert.deepEqual(edit('第2镜剪掉前1秒').range, { start: 1, end: 4 })
  assert.deepEqual(edit('第2镜最后1秒不要').range, { start: 0, end: 3 })
  assert.deepEqual(edit('第2镜只要后两秒').range, { start: 2, end: 4 })
  assert.deepEqual(edit('第2镜延长半秒').range, { start: 0, end: 4.5 })
  assert.match(read('第2镜延长到8秒').message, /最多能放到 4\.75 秒/)
  assert.match(read('第2镜短一点').message, /要剪到几秒/)
})

test('anything else about the picture redoes that shot with its references', () => {
  const redo = edit('第2镜换成俯拍')
  assert.equal(redo.operation, 'reroll')
  assert.equal(redo.prompt, '俯拍（其余沿用原镜头：咖啡特写）')
  assert.deepEqual(redo.assetIds, ['img']); assert.deepEqual(redo.roles, { img: 'style' })
  assert.equal(edit('把第1镜改成一只猫在窗台上睡觉').prompt, '一只猫在窗台上睡觉（其余沿用原镜头：门头外景）')
  assert.equal(edit('重做第3镜').prompt, '店员微笑')
  assert.equal(edit('第1镜拉近到咖啡杯').operation, 'reroll')
})

test('moving and adding shots', () => {
  assert.deepEqual(edit('第1镜和第3镜换一下位置').order, ['s3', 's2', 's1'])
  assert.deepEqual(edit('把第3镜放到最前面').order, ['s3', 's1', 's2'])
  const after = edit('在第2镜后面加一个镜头：咖啡倒进杯子')
  assert.deepEqual([after.operation, after.shotId, after.prompt, after.at, after.seconds], ['insert', 's2', '咖啡倒进杯子', undefined, 4])
  const before = edit('在第2镜前加一个3秒的镜头：推门进店')
  assert.deepEqual([before.shotId, before.at, before.seconds, before.prompt], ['s2', 4, 3, '推门进店'])
  const start = edit('开头加一个空镜：清晨的街道')
  assert.deepEqual([start.shotId, start.at], ['s1', 0])
  const end = edit('结尾加一个门店招牌的镜头')
  assert.deepEqual([end.shotId, end.at, end.prompt], ['s3', undefined, '门店招牌'])
})

test('no shot named: ask, or treat it as the whole film', () => {
  assert.deepEqual(read('把字幕去掉'), { kind: 'ask', question: '要改哪一镜？' })
  assert.equal(read('改成横屏').kind, 'whole')
  assert.equal(read('再做一版更温暖的').kind, 'whole')
  assert.equal(read('第2镜').kind, 'ask')
  assert.match(read('第5镜换成特写').message, /只有 3 个镜头/)
  assert.match(read('第1镜和第2镜都换成特写').message, /一次改一处/)
  const single = { ...version, shots: [version.shots[0]] }
  assert.equal(understand('换成俯拍', single, assets).input.shotId, 's1')
  assert.match(understand('删掉第1镜', single, assets).message, /至少要保留一个/)
})

test('which version a sentence changes, and where a version began', () => {
  const v = (id, status, extra = {}) => ({ id, status, operation: 'reroll', prompt: id, ratio: '9:16', shots: [], ...extra })
  const versions = [v('a', 'ready', { operation: 'create', prompt: '原需求' }), v('b', 'ready', { parentId: 'a' }), v('c', 'ready', { parentId: 'b' }), v('d', 'working', { parentId: 'c' })]
  assert.equal(editBase({ versions, events: [], currentVersionId: 'a' }).id, 'c')
  assert.equal(editBase({ versions, events: [{ kind: 'reject', versionId: 'c' }], currentVersionId: 'a' }).id, 'b')
  assert.equal(rootPrompt(versions, versions[2]), '原需求')
})

test('music and endcard free edits, and brief setting extraction', () => {
  const tracks = [{ id: '12345678_晨光.mp3', name: '晨光.mp3', size: 100 }, { id: '87654321_夏夜.wav', name: '夏夜.wav', size: 200 }]
  const addBgm = understand('加上配乐', version, assets, tracks)
  assert.equal(addBgm.kind, 'edit')
  assert.deepEqual([addBgm.input.operation, addBgm.input.bgmId], ['music', '12345678_晨光.mp3'])
  assert.equal(understand('去掉配乐', version, assets, tracks).kind, 'error')
  const withBgm = { ...version, bgmId: '12345678_晨光.mp3', bgmName: '晨光.mp3', endCard: { brand: '老茶馆' } }
  const swap = understand('换一首配乐', withBgm, assets, tracks)
  assert.equal(swap.kind, 'edit'); assert.equal(swap.input.bgmId, '87654321_夏夜.wav')
  const namedBgm = understand('配乐换成「晨光」', { ...version, bgmId: '87654321_夏夜.wav' }, assets, tracks)
  assert.equal(namedBgm.kind, 'edit'); assert.equal(namedBgm.input.bgmId, '12345678_晨光.mp3')
  const dropBgm = understand('不要背景音乐了', withBgm, assets, tracks)
  assert.equal(dropBgm.kind, 'edit'); assert.equal(dropBgm.input.bgmId, null)

  const addCard = understand('片尾改成：秋日茶馆 · 桂花拿铁上市', version, assets, tracks)
  assert.equal(addCard.kind, 'edit')
  assert.deepEqual(addCard.input.endCard, { brand: '秋日茶馆', endLine: '桂花拿铁上市' })
  const updateBrand = understand('片尾店名改成山月小馆', { ...version, endCard: { brand: '秋日茶馆', endLine: '周末八折' } }, assets, tracks)
  assert.deepEqual(updateBrand.input.endCard, { brand: '山月小馆', endLine: '周末八折' })
  const dropCard = understand('去掉片尾', withBgm, assets, tracks)
  assert.equal(dropCard.kind, 'edit'); assert.equal(dropCard.input.endCard, null)
  assert.equal(understand('改成探店种草', version, assets, tracks).kind, 'whole')
  assert.equal(understand('换成剧情 TVC', version, assets, tracks).kind, 'whole')

  const stated = readBrief('探店种草，横屏 15 秒，配乐用「夏夜」，片尾加上：秋日茶馆 · 每日现萃', tracks)
  assert.deepEqual(stated, { ratio: '16:9', seconds: 15, templateId: 'tandian', bgmId: '87654321_夏夜.wav', endCard: { brand: '秋日茶馆', endLine: '每日现萃' } })
  assert.equal(settingsOnly('改成探店种草，不要配乐', tracks), true)
  assert.equal(settingsOnly('做一条火锅店探店种草视频，重点拍毛肚', tracks), false)
  assert.equal(requestOf(['做一条火锅店视频', '改成探店种草，15 秒'], tracks), '做一条火锅店视频')
  assert.equal(readBrief('帮我做一条探店视频', tracks).templateId, 'tandian')
  assert.equal(settingsOnly('帮我做一条探店视频', tracks), false)
  assert.equal(settingsOnly('改成探店视频', tracks), true)
})

test('choiceFromVersion restores unique valid assets and roles across all shots for reopen and renew', () => {
  const spaceAssets = [
    { id: 'img1', kind: 'image', name: '门头.jpg', url: '/1' },
    { id: 'img2', kind: 'image', name: '菜品.jpg', url: '/2' },
    { id: 'vid1', kind: 'video', name: '原片.mp4', url: '/3' },
  ]
  const multiShotVersion = {
    shots: [
      shot('s1', '门头', { assetIds: ['img1', 'deleted_img'], roles: { img1: 'first_frame', deleted_img: 'reference' } }),
      shot('s2', '菜品', { assetIds: ['img2', 'img1'], roles: { img2: 'product', img1: 'reference' } }),
      shot('s3', '原片', { assetIds: ['vid1'], roles: { vid1: 'local' } }),
    ],
  }
  assert.deepEqual(choiceFromVersion(multiShotVersion, spaceAssets), {
    ids: ['img1', 'img2', 'vid1'],
    roles: { img1: 'first_frame', img2: 'product', vid1: 'local' },
  })
})
