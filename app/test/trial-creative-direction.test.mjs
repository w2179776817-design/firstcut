import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import Fastify from 'fastify'

// Exercise production request builders in memory; the test process has no external provider.
test('creative guidance is isolated to reviewable plans, not Work, orders or quoted text', async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'studio-creative-direction-'))
  Object.assign(process.env, { HOME: tmp, STUDIO_DATA_DIR: tmp, STUDIO_OFFLINE: '0', WORKFLOW_STUB: '0', OPENAI_API_KEY: 'fake-test-credential-1' })
  delete process.env.STUDIO_OPERATOR_CONFIG
  delete process.env.OPENAI_BASE_URL
  const calls = []
  let respond = () => { throw new Error('unexpected model request') }
  const fetchBefore = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'https://api.openai.com/v1/responses')
    const payload = JSON.parse(init.body)
    assert.equal(payload.text.format.strict, true)
    assert.equal(payload.store, false)
    assert.equal(payload.tools, undefined)
    calls.push(payload)
    return Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[
      {type:'output_text',text:JSON.stringify(respond(payload))}
    ]}]})
  }
  const app = Fastify()
  t.after(async () => { globalThis.fetch = fetchBefore; await app.close(); await rm(tmp, {recursive:true, force:true}) })
  const { registerTrialOwners } = await import('../server/src/trialOwners.ts')
  const { registerTrialBrief } = await import('../server/src/trialBrief.ts')
  const { registerTrialPlan } = await import('../server/src/trialPlan.ts')
  const { readTrialState } = await import('../server/src/trialStore.ts')
  const { composeReply } = await import('../server/src/workAssistant.ts')
  const { makeConcepts, buildStoryboard } = await import('../server/src/director.ts')
  registerTrialOwners(app); await registerTrialBrief(app); registerTrialPlan(app)
  const post = (path, payload) => app.inject({method:'POST',url:'/api/trial/'+path,payload})

  for (const [scope, topic] of [['projects','潮汕短片'], ['work','茶杯广告']]) {
    const owner = (await post('owners/'+scope, {})).json()
    const path = owner.scope+'/'+owner.id
    const prompt = topic+'，根据本轮确认的卖点提供两个独立的创意方向；不要字幕。'
    respond = () => ({proposed: '方向一：动作切入。方向二：声音切入。', notes:'两个备选先审阅，不合并成一条。'})
    const result = await post(path+'/brief/optimize',{revision:0, prompt, assetIds:[],continue:true})
    assert.equal(result.statusCode,200,result.body)
    const request = calls.at(-1)
    assert.equal(request.text.format.name,'trial_prompt_suggestion')
    const guidance = request.input[0].content
    assert.equal(request.input[0].role,'developer')
    assert.match(guidance,/独立方向/)
    assert.match(guidance,/生成画面也不是商品实证/)
    assert.doesNotMatch(guidance,/潮汕|云南|海景房|包含机票/)
    assert.equal(JSON.parse(request.input.at(-1).content).prompt,prompt)
    assert.equal(result.json().suggestion.status,'pending')
    assert.equal(result.json().suggestion.original,prompt)
    assert.doesNotMatch(result.body,/生成画面也不是商品实证/)

    const selected = '只拍已选方向，两镜总长8秒，开头手拿起茶杯，末镜放回杯托。'
    respond = () => ({shots:[{prompt:'手拿起茶杯',assetIds:[]},{prompt:'动作落到杯托上',assetIds:[]}]})
    const plan = await post(path+'/plan',{prompt:selected,seconds:8,ratio:'9:16',assetIds:[]})
    assert.equal(plan.statusCode,200,plan.body)
    assert.deepEqual(plan.json().shots.map(s=>s.seconds),[4,4])
    assert.equal(calls.at(-1).text.format.name,'trial_shot_plan')
    assert.match(calls.at(-1).input[0].content,/按镜对应/)
    assert.match(calls.at(-1).input[0].content,/给最后一句留呼吸/)
    const beforeCheck = calls.length
    const checked = await post(path+'/brief/check',{revision:result.json().revision,prompt:selected,assetIds:[],continue:true})
    assert.equal(checked.statusCode,200,checked.body)
    assert.equal(checked.json().ready.prompt,selected) // no silent rewrite
    assert.equal(calls.length,beforeCheck)
    const state = readTrialState(owner.scope,owner.id)
    assert.deepEqual(state.ledger,[])
    assert.deepEqual(state.versions,[])
  }

  respond = () => ({text:'普通文字答复',draft:null})
  for(const text of ['帮我整理今天的会议提纲','帮我把现成视频发布到平台']) {
    const reply = await composeReply({scope:'work',history:[],text,assets:[]})
    assert.equal(calls.at(-1).text.format.name,'work_reply')
    assert.doesNotMatch(calls.at(-1).input[0].content,/独立方向|商品实证|每镜结合分配时长/)
    assert.deepEqual(reply,{text:'普通文字答复'})
  }

  const brief={prompt:'剧情：迟到的钟表匠找回一秒。',templateId:'tvc',ratio:'16:9',duration:8,assetIds:[],captions:false,mode:'review'}
  respond = () => ({concepts:[{title:'一秒',logline:'一秒的选择',templateId:'tvc',beats:['困境','选择','结果']}]})
  const [concept] = await makeConcepts(brief,[])
  assert.equal(calls.at(-1).text.format.name,'director_result')
  assert.match(calls.at(-1).input[0].content,/不靠同一套镜头换文案/)
  respond = () => ({title:'一秒',shots:[{kind:'source_video',duration:4,description:'手放下表',prompt:'',caption:'',frameAssetId:null,refAssetIds:[],sourceAssetId:'clip',sourceStart:0,sourceEnd:4}],montages:[],endCard:{slogan:'',subline:''}})
  const board=await buildStoryboard(brief,concept,[{id:'clip',kind:'video',originalName:'clock.mp4',width:512,height:512,duration:4}])
  assert.equal(board.shots[0].kind,'source_video')
  assert.equal(board.endCard.enabled,false)
  assert.match(calls.at(-1).input[0].content,/前面的选择或线索造成反转/)
  assert.match(calls.at(-1).input[0].content,/不生成画内字幕/)
})
