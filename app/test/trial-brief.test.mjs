import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import Fastify from 'fastify'

const tmp = await mkdtemp(join(tmpdir(), 'trial-brief-'))
process.env.HOME = tmp
process.env.STUDIO_DATA_DIR = tmp
process.env.STUDIO_OFFLINE = '1'
delete process.env.STUDIO_OPERATOR_CONFIG
delete process.env.OPENAI_API_KEY
const { containerDir, emptyContainer, getContainer, mediaDir, save } = await import('../server/src/workflowStore.ts')
const { registerTrialBrief } = await import('../server/src/trialBrief.ts')
const app = Fastify()
await registerTrialBrief(app)
const actualFetch = globalThis.fetch
globalThis.fetch = async () => { throw new Error('Unexpected network request') }
after(async () => { globalThis.fetch = actualFetch; await app.close(); await rm(tmp, {recursive:true,force:true}) })
for (const scope of ['projects','work']) {
  const box = emptyContainer(scope, 'filmwork_fixture', scope + '-private')
  box.messages.push({ id:'fixture', role:'user', text:'PRIVATE-TRANSCRIPT-' + scope, assetIds:[], createdAt:box.createdAt })
  save(box)
}
save(emptyContainer('work','work_plain','普通工作对话'))
const call = async (scope, path, data) => {
  const res = await app.inject({method:data ? 'POST':'GET',url:'/api/trial/' + scope + '/filmwork_fixture/brief' + path, payload:data})
  return {status:res.statusCode, body:res.json()}
}

test('ordinary Work owners cannot read or mutate B creation memory',async () => {
  for (const action of ['', '/optimize', '/check', '/answer', '/decision']) {
    const res=await app.inject({method:action ? 'POST':'GET',url:'/api/trial/work/work_plain/brief'+action,payload:action ? {} : undefined})
    assert.equal(res.statusCode,404)
  }
})

test('quote preflight can clarify, skip or proceed with complete instructions without any model or ledger entry', async () => {
  const { readTrialState } = await import('../server/src/trialStore.ts')
  const clear = '固定镜头拍茶杯，取 8 秒。'
  const check = (prompt, skip=false) => call('projects','/check',{revision:0,prompt,assetIds:[],continue:skip})
  const probe = await check('帮我拍一条杯子视频')
  assert.equal(probe.status,200)
  assert.equal(probe.body.question.key,'style')
  assert.equal(probe.body.ready,undefined)
  assert.equal((await check('帮我拍一条杯子视频',true)).body.ready.prompt,'帮我拍一条杯子视频')
  assert.equal((await check(clear)).body.ready.prompt,clear)
  assert.equal((await call('projects','')).body.revision,0)
  const trial = readTrialState('projects','filmwork_fixture')
  assert.equal(trial.ledger.length,0)
  assert.equal(trial.versions.length,0)
})

test('one question at a time, saved choices are editable and reversible within each owner',async () => {
  const opt = (scope,revision,extra={}) => call(scope,'/optimize',{revision,prompt:'帮我做一条视频',assetIds:[],...extra})
  let result=await opt('work',0)
  assert.equal(result.body.question.key,'style')
  assert.equal(result.body.suggestion,undefined)
  result=await call('work','/answer',{revision:0,key:'style',value:'温和纪实'})
  assert.equal(result.body.revision,1)
  result=await opt('work',1)
  assert.equal(result.body.question.key,'seconds')
  result=await call('work','/answer',{revision:1,key:'seconds',value:'6 秒'})
  result=await opt('work',result.body.revision)
  const q=result.body.suggestion
  assert.equal(q.mode,'local')
  assert.match(q.proposed,/温和纪实/)
  assert.match(q.proposed,/6 秒/)
  assert.equal(q.original,'帮我做一条视频')
  assert.equal(result.body.question,undefined)
  const rev=result.body.revision
  const foreign=await call('projects','/decision',{revision:0,suggestionId:q.id,action:'accept'})
  assert.equal(foreign.status,409)
  const other=(await call('projects','')).body
  assert.deepEqual(other.answers,{})
  assert.equal(other.suggestion,undefined)
  result=await call('work','/decision',{revision:rev,suggestionId:q.id,action:'accept'})
  assert.equal(result.body.suggestion.status,'accepted')
  result=await call('work','/decision',{revision:result.body.revision,suggestionId:q.id,action:'undo'})
  assert.equal(result.body.suggestion.status,'undone')
  const {getTrialPlanningContext}=await import('../server/src/trialBrief.ts')
  const wording=getTrialPlanningContext(getContainer('work','filmwork_fixture'),[],{}).wordingDecisions
  assert.deepEqual(wording.map(d=>d.action),['accept','undo'])
  assert.ok(wording.every(d=>Number.isFinite(Date.parse(d.at))))
  result=await call('work','/answer',{revision:result.body.revision,key:'seconds',value:'8 秒'})
  assert.equal(result.body.answers.seconds,'8 秒')
  const stale=await opt('work',rev)
  assert.equal(stale.status,409)
  const invalid=await opt('projects',0,{assetIds:['foreign-asset']})
  assert.ok(invalid.status >= 400)
  const free=await opt('projects',0,{continue:true})
  assert.equal(free.body.question,undefined)
  assert.equal(free.body.suggestion.status,'pending')
})

test('complete prompts go straight to the suggestion; remote input is a strict, scoped summary',async () => {
  const prompt='固定机位拍摄冒着热气的茶杯，柔和侧光，8 秒，无字幕。'
  const revision=(await call('projects','')).body.revision
  process.env.STUDIO_OFFLINE='0'
  const noKey=await call('projects','/optimize',{revision,prompt,assetIds:[]})
  assert.equal(noKey.status,503)
  assert.match(noKey.body.message || noKey.body.error,/配置/)
  process.env.OPENAI_API_KEY='fake-test-credential-1'
  let captured
  let release
  const started = new Promise(resolve => {
    globalThis.fetch=async (url,opts) => {
      assert.equal(String(url),'https://api.openai.com/v1/responses')
      captured=JSON.parse(opts.body)
      resolve()
      await new Promise(r=>{release=r})
      return Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[
        {type:'output_text',text:JSON.stringify({proposed:prompt,notes:'保留画面及时间要求。'})}]}]})
    }
  })
  const late=call('projects','/optimize',{revision,prompt,assetIds:[]})
  await started
  assert.equal(captured.model,'gpt-6.2-sol')
  assert.equal(captured.store,false)
  assert.equal(captured.text.format.strict,true)
  const transmitted=JSON.stringify(captured.input)
  assert.doesNotMatch(transmitted,/PRIVATE-TRANSCRIPT-|温和纪实|fake-test-credential-1/)
  assert.match(transmitted,/actualBilling/)
  const duplicate=await call('projects','/optimize',{revision,prompt,assetIds:[]})
  assert.equal(duplicate.status,409)
  const changed=await call('projects','/answer',{revision,key:'facts',value:'保留原文'})
  assert.equal(changed.status,200)
  release()
  assert.equal((await late).status,409)
  assert.equal((await call('projects','')).body.suggestion,undefined)
})


test('planning context includes scoped roles, decisions, locks and reconciled or unknown charges only', async () => {
  const { getTrialPlanningContext } = await import('../server/src/trialBrief.ts')
  const { readRecord, persist } = await import('../server/src/trialStore.ts')
  const box = emptyContainer('work','filmwork_memory','费用夹具')
  box.messages.push({id:'private',role:'user',text:'never-assemble-transcript',createdAt:box.createdAt,assetIds:[]})
  const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+dKt8AAAAASUVORK5CYII=', 'base64')
  for (const id of ['chosen','unselected']) {
    await writeFile(join(mediaDir(box.scope, box.id),id),pixel)
    box.assets.push({id,name:id+'-photo.png',kind:'image',mime:'image/png',size:pixel.length})
  }
  save(box)
  await writeFile(join(containerDir(box.scope,box.id),'trial-brief.json'),JSON.stringify({
    scope:box.scope,ownerId:box.id,revision:1,answers:{},decisions:[{action:'reject',wording:'旧记录缺时间'}]
  }))
  const record=readRecord(box)
  record.state.currentVersionId='v1'
  record.state.versions.push({id:'v1',status:'ready',operation:'create',prompt:'拍杯子',ratio:'9:16',quoteId:'q1',
    estimatedCredits:36,actualCredits:29,createdAt:box.createdAt,
    shots:[{id:'s1',prompt:'保留固定机位',seconds:6,locked:true,status:'ready',assetIds:[],roles:{},startFrame:6,endFrame:150,sourceFrames:168,timelineFrames:144},
      {id:'s2',prompt:'杯口特写',seconds:2,status:'ready',assetIds:[],roles:{}}]})
  record.state.events.push({kind:'adopt',at:box.createdAt,detail:'采用',versionId:'v1'},{kind:'reject',at:box.createdAt,detail:'否决',versionId:'v2'})
  for (const [id,actualCredits,status] of [['v1',29,'settled'],['v2',null,'unknown']]) {
    record.state.ledger.push({quoteId:'q'+id,versionId:id,estimatedCredits:36,actualCredits,status,at:box.createdAt})
  }
  persist(record)
  const context = getTrialPlanningContext(box,['chosen'],{chosen:'首帧'})
  assert.equal(context.current.shots[0].locked,true)
  assert.equal(context.current.createdAt,box.createdAt)
  assert.equal(context.current.fps,24)
  assert.deepEqual(context.current.shots.map(s=>[s.timelineStartFrame,s.timelineEndFrame,s.sourceInFrame,s.sourceOutFrame]),[[0,144,6,150],[144,192,null,null]])
  assert.equal(context.current.shots[0].trimAfterFrames,18)
  assert.equal(context.wordingDecisions[0].at,null)
  assert.equal(context.versionDecisions[0].at,box.createdAt)
  assert.equal(context.actualBilling[0].at,box.createdAt)
  assert.deepEqual(context.actualBilling.map(c=>c.actualCredits),[29,null])
  assert.deepEqual(context.versionDecisions.map(d=>d.action),['adopt','reject'])
  assert.doesNotMatch(JSON.stringify(context),/never-assemble-transcript|estimatedCredits|PRIVATE-TRANSCRIPT/)
  assert.deepEqual(context.selectedSlots,[{name:'chosen-photo.png',kind:'image',role:'首帧'}])
  assert.doesNotMatch(JSON.stringify(context),/unselected-photo|iVBORw0/)
  assert.throws(()=>getTrialPlanningContext(box,['chosen'],{unselected:'首帧'}),/所选/)
})
