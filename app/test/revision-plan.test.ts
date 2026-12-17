import assert from 'node:assert/strict'
import { test } from 'node:test'
import { estimate } from '../server/src/coverage.js'
import { buildRevisionPlan, revisionSnapshot } from '../server/src/revisionPlan.js'
import type { Project, Shot } from '../server/src/types.js'

const pricing = {videoModel:'test-video', resolution:'720p' as const, creditsPerSecond:6}
const request = '第三个镜头拉近茶壶，片尾店名多留一秒，其他镜头保留。'

function fixture():Project {
  const shots:Shot[] = ['茶馆门外','茶室','茶壶','茶杯'].map((description,index) => ({
    id:'shot-'+index, index, kind:'ai_first_frame', description, prompt:description+'，暖光，原貌不变',
    duration:5, refAssetIds:[], status:'done', attempts:1, output:index+'.mp4',
  }))
  return {
    id:'film',title:'午后茶室',createdAt:'',updatedAt:'',stage:'done',creditsSpent:120,log:[],
    brief:{prompt:'记录午后的一杯茶',templateId:'auto',ratio:'9:16',duration:15,mode:'review',assetIds:[]},
    storyboard:{templateId:'mood',title:'午后茶室',by:'ai',shots,montages:[],
      endCard:{enabled:true,slogan:'晚来一杯',brand:'山下茶房',subline:'',duration:3}},
  }
}

test('quotes only the selected shot and brand hold, without mutating the project', () => {
  const project=fixture()
  const original=structuredClone(project)
  const plan=buildRevisionPlan(project,request,pricing)
  assert.deepEqual(project,original)
  assert.equal(plan.estimatedCredits,30)
  const [shot,end]=plan.changes
  assert.equal(plan.changes.length,2)
  assert.ok(shot.kind==='shot_visual' && shot.shotId==='shot-2')
  assert.match(shot.prompt,/拉近茶壶/)
  assert.match(shot.prompt,/暖光，原貌不变/)
  assert.ok(end.kind==='end_duration' && end.duration===4 && end.brandHoldSeconds===1)
  assert.equal(end.credits,0)
  project.stage='storyboard'
  const deferred=buildRevisionPlan(project,request,pricing)
  assert.equal(deferred.estimatedCredits,0)
  assert.equal(deferred.deferredCredits,30)
})

test('a local shot is a center crop and a blank brand is disclosed', () => {
  const project=fixture()
  project.storyboard!.endCard!.brand=''
  for(const kind of ['source_video','local_motion'] as const) {
    project.storyboard!.shots[2].kind=kind
    const plan=buildRevisionPlan(project,request,pricing)
    const [shot,end]=plan.changes
    assert.equal(plan.estimatedCredits,0)
    assert.ok(shot.kind==='shot_motion' && shot.motion==='in')
    assert.match(shot.after,/中心/)
    assert.match(end.after,/未填写店名/)
    assert.ok(end.kind==='end_duration' && end.brandHoldSeconds===0)
    assert.throws(()=>buildRevisionPlan(project,'第三镜跟踪茶壶再推近',pricing))
  }
})

test('storyboard and revision quotes round each paid shot independently', () => {
  const project = fixture()
  const board = project.storyboard!
  board.shots[0].duration = 4
  board.shots[1].duration = 4
  board.shots[2].kind = 'local_motion'
  board.shots[3].kind = 'source_video'
  for (const [rate, perShot] of [[0.1, 1], [1.3, 6], [6, 24]]) {
    const quote = estimate(board, rate)
    assert.equal(quote.aiSeconds, 8)
    assert.deepEqual(quote.shotCredits, {'shot-0': perShot, 'shot-1': perShot})
    assert.equal(quote.credits, 2 * perShot)
    const revision = buildRevisionPlan(project, '第一镜拉近，第二镜拉近', {...pricing, creditsPerSecond: rate})
    assert.equal(revision.estimatedCredits, quote.credits)
  }
})

test('estimates transition overlaps in montage order and charges only full AI shot lengths', () => {
  const board = fixture().storyboard!
  board.shots = board.shots.slice(0, 2)
  board.transition = 'dissolve'
  const first = { id: 'flash', style: 'flash' as const, assetIds: ['item'], duration: 0.3, status: 'pending' as const, afterShot: -1 }
  board.montages = [first]
  // 0.3 + 5 + 5 + 3, with 3, 11 and 11 overlapping frames at 30 fps.
  const preview = estimate(board, 6)
  assert.equal(preview.totalSeconds, 12.5)
  assert.equal(preview.aiSeconds, 10)
  assert.equal(preview.credits, 60)
  first.afterShot = 0
  assert.equal(estimate(board, 6).totalSeconds, 12.7)
  assert.equal(estimate(board, 6, { captions: false }).totalSeconds, 10.1)
  board.transition = 'cut'
  assert.equal(estimate(board, 6).totalSeconds, 13.3)
})

test('keeps quoted text intact and rejects whole requests with unresolvable changes', () => {
  const p=fixture()
  const quoted=buildRevisionPlan(p,'第３个镜头，将画面改为「暖光茶壶，水面静止」，镜头三字幕改为“慢下来，喝茶。”',pricing)
  assert.equal(quoted.estimatedCredits,30)
  assert.equal(quoted.changes[0].after,'暖光茶壶，水面静止')
  const caption=quoted.changes[1]
  assert.ok(caption.kind==='shot_caption' && caption.caption==='慢下来，喝茶。')
  for(const request of ['第三镜推近，第十镜拉远','第三镜推近，配乐换一首','第3镜推近，第3镜拉远',
    '片尾多留一二秒','第3镜字幕改为“未闭合','第三镜和第四镜拉近','第三镜拉近，片尾店名多留三分钟'])
    assert.throws(()=>buildRevisionPlan(p,request,pricing),undefined,request)
})

test('changes in content, generator settings, or a competing confirmation invalidate the quote', () => {
  const project=fixture()
  const before=revisionSnapshot(project,pricing)
  assert.equal(revisionSnapshot({...project,updatedAt:'newer',activity:'读取预览'},pricing),before)
  for(const updated of [{...pricing,creditsPerSecond:7},{...pricing,resolution:'480p' as const},{...pricing,videoModel:'new-model'}])
    assert.notEqual(revisionSnapshot(project,updated),before)
  const plan=buildRevisionPlan(project,request,pricing)
  const afterFailedConfirmation:Project={...project,revision:{...plan,status:'failed'}}
  assert.notEqual(revisionSnapshot(afterFailedConfirmation,pricing),before)
  project.storyboard!.shots[0].prompt+='。侧光。'
  assert.notEqual(revisionSnapshot(project,pricing),before)
})
