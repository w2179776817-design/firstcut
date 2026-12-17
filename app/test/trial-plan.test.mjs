import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { mkdtemp,rm,writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'

const sharedTmp=await mkdtemp(join(tmpdir(),'ab-director-'))
process.env.STUDIO_DATA_DIR=sharedTmp
after(async()=>{await rm(sharedTmp,{recursive:true,force:true})})

test('one natural-language brief yields reviewable shots, with no video order or inherited context', async t=>{
  process.env.STUDIO_OFFLINE='1'
  delete process.env.STUDIO_OPERATOR_CONFIG
  const {registerTrialPlan,parseRequestedShots,requestedTotalSeconds}=await import('../server/src/trialPlan.ts')
  const {registerTrialOwners}=await import('../server/src/trialOwners.ts')
  const {readTrialState}=await import('../server/src/trialStore.ts')
  const app=Fastify()
  registerTrialOwners(app);registerTrialPlan(app)
  const oldFetch=globalThis.fetch
  t.after(async()=>{globalThis.fetch=oldFetch;await app.close()})
  const post=(path,payload={})=>app.inject({method:'POST',url:'/api/trial/'+path,payload})
  const a=(await post('owners/projects',{title:'project marker'})).json()
  const b=(await post('owners/work',{title:'conversation marker'})).json()
  const body={prompt:'两镜，总长8秒。第一镜：茶壶全景；第二镜：杯口特写。',seconds:5,ratio:'9:16',assetIds:[],roles:{}}
  globalThis.fetch=async()=>{throw Error('unexpected network request')}
  const reply=await post('projects/'+a.id+'/plan',body)
  assert.equal(reply.statusCode,200,reply.body)
  assert.deepEqual(reply.json().shots.map(s=>s.seconds),[4,4])
  assert.equal(reply.json().seconds,8)
  assert.match(reply.json().shots[1].prompt,/杯口特写/)
  assert.equal(parseRequestedShots('一个水杯，4秒',5,[]),undefined)
  assert.equal(requestedTotalSeconds('总时长 5.5 秒',4),5.5)
  assert.equal(requestedTotalSeconds('固定镜头，1.125秒',4),1.125)
  assert.equal(requestedTotalSeconds('固定镜头，3-5 秒',4),5)
  assert.equal((await post('projects/'+a.id+'/plan',{...body,prompt:'固定镜头，总长 -0.5 秒'})).statusCode,422)
  assert.deepEqual(parseRequestedShots('电影感5秒两镜',4,[]).map(s=>s.seconds),[2.5,2.5])
  assert.equal((await post('work/'+b.id+'/plan',{...body,assetIds:['unknown']})).statusCode,404)
  process.env.STUDIO_OFFLINE='0';process.env.OPENAI_API_KEY='fake-test-credential-1'
  let calls=0
  globalThis.fetch=async(url,init)=>{
    calls++;assert.equal(url,'https://api.openai.com/v1/responses')
    const r=JSON.parse(init.body)
    assert.equal(r.model,'gpt-6.2-sol');assert.equal(r.text.format.strict,true);assert.equal(r.store,false)
    assert.ok(!JSON.stringify(r.input).includes('project marker'))
    const planned={shots:[{prompt:'第一镜',assetIds:[]},{prompt:'第二镜',assetIds:[]}]}
    return Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:JSON.stringify(planned)}]}]})
  }
  const online=await post('work/'+b.id+'/plan',body)
  assert.equal(online.statusCode,200,online.body);assert.equal(online.json().mode,'model');assert.equal(calls,1)
  const directorMessage='我会从茶壶全景切到杯口，保留倒茶的方向和窗边的光。'
  const passes=[]
  globalThis.fetch=async(_url,init)=>{
    const request=JSON.parse(init.body)
    passes.push(request.text.format.name)
    assert.equal(request.reasoning.effort,'high')
    if(request.text.format.name==='director_review'){
      // The reviewer sees the draft and the brief, and finds nothing to change.
      assert.match(JSON.stringify(request.input),/固定茶壶全景/)
      const verdict={score:9,verdict:'pass',strengths:'倒茶动作接得顺。',problems:[]}
      return Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:JSON.stringify(verdict)}]}]})
    }
    assert.equal(request.text.format.name,'director_draft')
    for(const field of ['directorMessage','bible','analysis','skipped']) assert.ok(request.text.format.schema.required.includes(field),field)
    assert.ok(request.text.format.schema.properties.shots.items.required.includes('cutOut'))
    // She named two shots, so the structure is fixed and the director is told so.
    assert.match(request.input[0].content,/正好 2 个镜头/)
    const plan={
      analysis:{request:'两镜：茶壶全景、杯口特写。',materials:'没有素材。',hook:'壶口出茶。',story:'倒一杯茶。',structure:'两镜各 4 秒。'},
      directorMessage,
      bible:{storyArc:'从泡茶全景切到特写，克制安静。',characterLock:'玻璃提梁茶壶与瓷杯',visualTone:'窗边柔和自然光，低饱和暖灰',soundDesign:'水流倒茶声与安静环境音',forbidden:'不出现画内字幕或水印'},
      shots:[
        {prompt:'固定茶壶全景',seconds:4,cutIn:'右手搭上壶柄',cutOut:'壶口向右倾，茶刚流出',chainFromPrevious:false,assetIds:[]},
        {prompt:'接倒茶动作切杯口',seconds:4,cutIn:'茶从左上方落入杯中',cutOut:'手把壶扶正，停留一拍',chainFromPrevious:true,assetIds:[]},
      ],
      skipped:[],locks:[],
    }
    return Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:JSON.stringify(plan)}]}]})
  }
  const narrated=await post('work/'+b.id+'/plan',{...body,directorReview:true})
  assert.equal(narrated.statusCode,200,narrated.body)
  assert.deepEqual(passes,['director_draft','director_review'],'a draft the reviewer passes is sent without rewriting')
  assert.deepEqual(narrated.json().selfReview,{rounds:0,score:9,notes:[]})
  assert.deepEqual(narrated.json().shots.map(s=>s.seconds),[4,4])
  assert.equal(narrated.json().directorMessage,directorMessage)
  assert.equal(narrated.json().bible.characterLock,'玻璃提梁茶壶与瓷杯')
  assert.equal(narrated.json().shots[1].chainFromPrevious,true)
  assert.match(narrated.json().shots[0].prompt,/出镜：壶口向右倾/)
  assert.match(narrated.json().shots[1].prompt,/入镜：茶从左上方/)
  const { getContainer,mediaDir,save }=await import('../server/src/workflowStore.ts')
  const box=getContainer('work',b.id)
  const ids=Array.from({length:17},(_,i)=>'photo_'+i)
  for(const id of ids) {
    // Planning reads labels and ownership only.
    await writeFile(join(mediaDir('work',b.id),id),'fixture')
    box.assets.push({id,name:id+'.jpg',kind:'image',mime:'image/jpeg',size:7})
  }
  save(box)
  globalThis.fetch=async()=>{
    calls++
    const planned={shots:['开场','结束'].map(prompt=>({prompt,assetIds:[ids[0]]}))}
    return Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:JSON.stringify(planned)}]}]})
  }
  const chosen=ids.slice(0,9)
  const complete=await post('work/'+b.id+'/plan',{...body,assetIds:chosen})
  assert.equal(complete.statusCode,200,complete.body)
  assert.deepEqual(new Set(complete.json().shots.flatMap(s=>s.assetIds)),new Set(chosen))
  assert.ok(complete.json().shots.every(s=>s.assetIds.length<=8))
  const overCapacity=await post('work/'+b.id+'/plan',{...body,assetIds:ids,roles:Object.fromEntries(ids.slice(0,16).map(id=>[id,'first_frame']))})
  assert.equal(overCapacity.statusCode,422)
  assert.match(overCapacity.json().error,/16 个镜头/)
  assert.equal(calls,2,'impossible arrangements never call the model')
  for(const owner of [a,b])assert.deepEqual(readTrialState(owner.scope,owner.id).ledger,[])
})

test('multi-photo auto duration creates one shot per photo, uses vision previews online, and rejects identical all-photo packing', async t=>{
  process.env.STUDIO_OFFLINE='1'
  delete process.env.STUDIO_OPERATOR_CONFIG
  const sharp=(await import('sharp')).default
  const {registerTrialPlan}=await import('../server/src/trialPlan.ts')
  const {registerTrialOwners}=await import('../server/src/trialOwners.ts')
  const {getContainer,mediaDir,save}=await import('../server/src/workflowStore.ts')
  const app=Fastify()
  registerTrialOwners(app);registerTrialPlan(app)
  const oldFetch=globalThis.fetch
  t.after(async()=>{globalThis.fetch=oldFetch;await app.close()})
  const post=(path,payload={})=>app.inject({method:'POST',url:'/api/trial/'+path,payload})
  const owner=(await post('owners/work',{title:'五图探店'})).json()
  const box=getContainer('work',owner.id)
  const photoIds=['storefront','dish_tofu','dish_beef','hall','room']
  const colors=['#1e2740','#7a4b2a','#2f6d3d','#8c7a52','#5a5042']
  for(let i=0;i<photoIds.length;i++){
    const id=photoIds[i]
    const buf=await sharp({create:{width:120,height:160,channels:3,background:colors[i]}}).jpeg({quality:80}).toBuffer()
    await writeFile(join(mediaDir('work',owner.id),id),buf)
    box.assets.push({id,name:id+'.jpg',kind:'image',mime:'image/jpeg',size:buf.length})
  }
  save(box)
  const roles=Object.fromEntries(photoIds.map(id=>[id,'reference']))

  // Offline auto-duration (no seconds passed) + natural speech "帮我做一条探店视频":
  const autoOffline=await post('work/'+owner.id+'/plan',{prompt:'帮我做一条探店视频',ratio:'9:16',assetIds:photoIds,roles})
  assert.equal(autoOffline.statusCode,200,autoOffline.body)
  const offlinePlan=autoOffline.json()
  assert.equal(offlinePlan.templateId,'tandian')
  assert.equal(offlinePlan.shots.length,5)
  assert.equal(offlinePlan.seconds,17.5)
  assert.deepEqual(offlinePlan.shots.map(s=>s.assetIds),photoIds.map(id=>[id]))

  // Online mode: real images are passed as multimodal input_image previews, and lazy all-photo packing falls back to 1-per-shot.
  process.env.STUDIO_OFFLINE='0';process.env.OPENAI_API_KEY='fake-test-credential-2'
  let capturedInput
  globalThis.fetch=async(_url,init)=>{
    const body=JSON.parse(init.body)
    capturedInput=body.input
    const packed={shots:photoIds.map((_,i)=>({prompt:'第'+(i+1)+'镜实拍',assetIds:[...photoIds]}))}
    return Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:JSON.stringify(packed)}]}]})
  }
  const autoOnline=await post('work/'+owner.id+'/plan',{prompt:'帮我做一条探店视频',ratio:'9:16',assetIds:photoIds,roles})
  assert.equal(autoOnline.statusCode,200,autoOnline.body)
  const userParts=capturedInput.at(-1).content
  assert.ok(Array.isArray(userParts),'online multi-photo plan sends multimodal InputPart[]')
  assert.equal(userParts.filter(p=>p.type==='input_image').length,5)
  assert.match(capturedInput[0].content,/勾选图片的预览/)
  assert.deepEqual(autoOnline.json().shots.map(s=>s.assetIds),photoIds.map(id=>[id]))
})

const reply=(body)=>Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:JSON.stringify(body)}]}]})
const bible={storyArc:'夜里进店，一锅热菜落桌。',characterLock:'同一位店员，格纹袖口。',visualTone:'夜色冷、店内暖。',soundDesign:'环境声与一句画外音，无配乐。',forbidden:'不生成画内字幕或水印'}
const analysis={request:'宣传片，要台词。',materials:'门头、两道菜、一张手机截图。',hook:'热菜落桌的声响。',story:'路过、进门、上菜。',structure:'先抓人，再进店，最后落在菜上。'}

test('the director drafts its own structure, a reviewer critiques it, and the rewrite is what she receives, with live progress', async t=>{
  process.env.STUDIO_OFFLINE='0';process.env.OPENAI_API_KEY='fake-test-credential-3'
  delete process.env.STUDIO_OPERATOR_CONFIG
  const sharp=(await import('sharp')).default
  const {registerTrialPlan}=await import('../server/src/trialPlan.ts')
  const {registerTrialOwners}=await import('../server/src/trialOwners.ts')
  const {getContainer,mediaDir,save}=await import('../server/src/workflowStore.ts')
  const app=Fastify()
  registerTrialOwners(app);registerTrialPlan(app)
  const oldFetch=globalThis.fetch
  t.after(async()=>{globalThis.fetch=oldFetch;await app.close()})
  const post=(path,payload={},headers={})=>app.inject({method:'POST',url:'/api/trial/'+path,payload,headers})
  const owner=(await post('owners/work',{title:'东忆'})).json()
  const box=getContainer('work',owner.id)
  const ids=['door','tofu','greens','screenshot']
  for(const id of ids){
    const buf=await sharp({create:{width:90,height:120,channels:3,background:'#335577'}}).jpeg().toBuffer()
    await writeFile(join(mediaDir('work',owner.id),id),buf)
    box.assets.push({id,name:id+'.jpg',kind:'image',mime:'image/jpeg',size:buf.length})
  }
  save(box)
  const passes=[]
  globalThis.fetch=async(_url,init)=>{
    const request=JSON.parse(init.body)
    const name=request.text.format.name
    passes.push(name)
    if(name==='director_draft'){
      // No length was given: the director is told it decides the shot count and lengths.
      assert.match(request.input[0].content,/镜头数量和每镜时长由你决定/)
      assert.match(request.input[0].content,/不是实拍/)
      // A slideshow draft: three 3.5-second shots, a line too long for its shot, and one photo left out without a word.
      // The director is taught Seedance 2.0's own grammar: numbered shots instead of timestamps, and continuity locks.
      assert.match(request.input[0].content,/不认时间戳/)
      assert.match(request.input[0].content,/连戏锁/)
      return reply({analysis,directorMessage:'三张图各推一下。',bible,skipped:[],
        locks:[{name:'店员',phrase:'穿格纹衬衫和棕色围裙的女店员',shots:[1,2]}],shots:[
        {prompt:'0–3秒门头慢推，穿格纹衬衫和棕色围裙的女店员站在门口',seconds:3.5,assetIds:['door'],cutIn:'门头',cutOut:'门头',chainFromPrevious:false},
        {prompt:'豆腐。店员画外说：“这一锅豆腐开会是我们家每天现熬的招牌菜，欢迎大家来尝。”',seconds:3.5,assetIds:['tofu'],cutIn:'锅',cutOut:'锅',chainFromPrevious:false},
        {prompt:'沙葱',seconds:3.5,assetIds:['greens'],cutIn:'盘',cutOut:'盘',chainFromPrevious:false},
      ]})
    }
    if(name==='director_review'){
      const text=JSON.stringify(request.input)
      if(passes.filter(p=>p==='director_review').length===1){
        // The code checks reach the reviewer: the overlong line and the photo nobody placed.
        assert.match(text,/台词约/)
        assert.match(text,/screenshot\.jpg/)
        assert.match(text,/写了秒数或时间段/)
        assert.match(text,/连戏锁「店员」/)
        return reply({score:5,verdict:'revise',strengths:'菜拍得近。',problems:[{shot:0,issue:'像照片幻灯片。',fix:'让同一位店员串起进门和上菜。'}]})
      }
      return reply({score:8,verdict:'pass',strengths:'有人物，有动作。',problems:[]})
    }
    assert.equal(name,'director_revision')
    assert.match(JSON.stringify(request.input),/像照片幻灯片/)
    return reply({analysis,directorMessage:'招牌上是“东忆”，你写的是“东亿”，以哪个为准？截图没有用上。',bible,
      skipped:[{assetId:'screenshot',reason:'手机截图，不是店里的画面'}],
      locks:[{name:'店员',phrase:'穿格纹衬衫和棕色围裙的女店员',shots:[1,2]}],
      changes:['让同一位店员从门口一路串到上菜。','台词缩短到一口能说完。','手机截图不入镜。'],
      shots:[
        {prompt:'镜头1：门外平视中景，穿格纹衬衫和棕色围裙的女店员推门。镜头2：镜头切至门内，她跨进门。',seconds:6.2,assetIds:['door'],cutIn:'门外',cutOut:'跨进门',chainFromPrevious:false},
        {prompt:'穿格纹衬衫和棕色围裙的女店员把一锅豆腐放上桌。店员画外说：“豆腐开会，上桌。”',seconds:9.9,assetIds:['tofu','greens'],cutIn:'锅落桌',cutOut:'勺子停住',chainFromPrevious:true},
      ]})
  }
  const res=await post('work/'+owner.id+'/plan',{prompt:'帮我做一个宣传视频 我的店铺叫东亿 要有台词',ratio:'9:16',assetIds:ids,roles:Object.fromEntries(ids.map(id=>[id,'reference'])),directorReview:true},{accept:'application/x-ndjson'})
  assert.equal(res.statusCode,200)
  assert.match(res.headers['content-type'],/application\/x-ndjson/)
  const lines=res.body.trim().split('\n').map(line=>JSON.parse(line))
  // Each step is reported as it starts, then the result.
  assert.deepEqual(lines.filter(l=>l.progress).map(l=>l.progress.stage),['draft','review','revise','recheck'])
  const plan=lines.at(-1).result
  assert.ok(plan,'the last line carries the plan')
  assert.deepEqual(passes,['director_draft','director_review','director_revision','director_review'])
  // The rewrite is what she gets: two longer shots instead of three 3.5-second ones, frame-aligned.
  assert.equal(plan.shots.length,2)
  for(const shot of plan.shots) assert.equal(Math.round(shot.seconds*24),shot.seconds*24)
  assert.ok(plan.shots.every(s=>s.seconds>=3.5&&s.seconds<=14.5))
  assert.match(plan.directorMessage,/以哪个为准/)
  // The screenshot the director set aside is not forced back into a shot.
  assert.ok(!plan.shots.some(s=>s.assetIds.includes('screenshot')))
  assert.deepEqual(new Set(plan.shots.flatMap(s=>s.assetIds)),new Set(['door','tofu','greens']))
  assert.equal(plan.shots[1].chainFromPrevious,true)
  assert.deepEqual(plan.selfReview,{rounds:1,score:8,notes:['让同一位店员从门口一路串到上菜。','台词缩短到一口能说完。','手机截图不入镜。']})
})

test('a stated length is kept exactly, and a reviewer outage still returns the director draft', async t=>{
  const {settleDurations,coverAssets}=await import('../server/src/trialDirectorLoop.ts')
  assert.deepEqual(settleDurations([5,5,5],12).reduce((n,s)=>n+s,0),12)
  assert.ok(settleDurations([2,20],15).every(s=>s>=3.5&&s<=14.5))
  assert.throws(()=>settleDurations([5],30),/放不进/)
  assert.deepEqual(coverAssets([['a'],[]],['a','b']),[['a'],['b']])
  process.env.STUDIO_OFFLINE='0';process.env.OPENAI_API_KEY='fake-test-credential-4'
  const {registerTrialPlan}=await import('../server/src/trialPlan.ts')
  const {registerTrialOwners}=await import('../server/src/trialOwners.ts')
  const app=Fastify()
  registerTrialOwners(app);registerTrialPlan(app)
  const oldFetch=globalThis.fetch
  t.after(async()=>{globalThis.fetch=oldFetch;await app.close()})
  const post=(path,payload={})=>app.inject({method:'POST',url:'/api/trial/'+path,payload})
  const owner=(await post('owners/work',{title:'长度'})).json()
  globalThis.fetch=async(_url,init)=>{
    const name=JSON.parse(init.body).text.format.name
    if(name==='director_review') return new Response('busy',{status:503})
    return reply({analysis,directorMessage:'一个长镜拍完。',bible,skipped:[],locks:[],shots:[
      {prompt:'一杯拿铁在桌上转动',seconds:8,assetIds:[],cutIn:'杯子',cutOut:'杯子停稳',chainFromPrevious:false},
      {prompt:'拿铁特写',seconds:8,assetIds:[],cutIn:'杯口',cutOut:'拉花',chainFromPrevious:false}]})
  }
  const res=await post('work/'+owner.id+'/plan',{prompt:'桂花拿铁新品，总长 10 秒',ratio:'9:16',assetIds:[],roles:{},directorReview:true})
  assert.equal(res.statusCode,200,res.body)
  assert.equal(res.json().seconds,10)
  assert.equal(res.json().selfReview,undefined,'without a review there is nothing to report')
})

test('reference photos tell the video model what to take and what to leave', async()=>{
  const {referenceRole}=await import('../server/src/trialWorker.ts')
  assert.match(referenceRole('reference'),/不照搬图片上的文字/)
  assert.match(referenceRole(undefined),/沿用其中真实的人物/)
  assert.equal(referenceRole('门头外观与招牌'),'门头外观与招牌')
})
