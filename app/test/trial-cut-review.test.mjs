import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'
import ffmpeg from 'ffmpeg-static'

test('成片按实际剪点依次送出四帧，跳过本地原片，失败只重试审片', async t=>{
  const root=await mkdtemp(join(tmpdir(),'trial-cut-check-'))
  process.env.STUDIO_DATA_DIR=root
  process.env.STUDIO_OFFLINE='0'
  process.env.OPENAI_API_KEY='fake-test-credential-1'
  delete process.env.OPENAI_BASE_URL
  const oldFetch=globalThis.fetch
  t.after(async()=>{globalThis.fetch=oldFetch;await rm(root,{recursive:true,force:true})})
  const {emptyContainer,save}=await import('../server/src/workflowStore.ts')
  const {initializeTrial,transaction,persist,shotFolder,readTrialState}=await import('../server/src/trialStore.ts')
  const {inspectTrialCuts}=await import('../server/src/trialCutReview.ts')
  const box=emptyContainer('projects','filmproject_testCuts','切点测试')
  save(box);initializeTrial(box)
  const shots=['a','b','local'].map(id=>({id,prompt:id,seconds:.5,timelineFrames:12,assetIds:[],roles:{},status:'ready',...(id==='local'?{localVideoId:'private'}:{})}))
  await transaction(box.scope,box.id,r=>{
    const v={id:'v1',createdAt:new Date().toISOString(),status:'ready',operation:'create',prompt:'两镜转场',ratio:'16:9',shots,quoteId:'q1',estimatedCredits:8}
    r.state.versions.push(v)
    r.jobs[v.id]={quote:{affectedShotIds:['a','b','local'],directorReview:{checks:[{shotId:'a',verdict:'pass'}]}},settings:{offline:false},receipts:{},submitted:{},maxCredits:8}
    persist(r)
  })
  for (const [id,first,last,change] of [['a','red','yellow',9],['b','blue','lime',4]]) {
    const dir=shotFolder(box.scope,box.id,'v1',id)
    await mkdir(dir,{recursive:true})
    execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','color='+first+':s=96x64:r=24','-vf',
      "drawbox=color="+last+":w=iw:h=ih:t=fill:enable='gte(n,"+change+")'",'-frames:v','12','-c:v','libx264','-pix_fmt','yuv420p',join(dir,'clip.mp4')])
  }
  let calls=0
  globalThis.fetch=async(_url,request)=>{
    calls++
    const body=JSON.parse(request.body)
    assert.equal(body.model,'gpt-6.2-sol');assert.equal(body.text.format.name,'trial_cut_review')
    const parts=body.input.at(-1).content
    assert.equal(parts.length,2);assert.deepEqual(JSON.parse(parts[0].text),{from:1,to:2,前镜计划:'a',后镜计划:'b'})
    const bitmap=sharp(Buffer.from(parts[1].image_url.split(',')[1],'base64'))
    const {data,info}=await bitmap.raw().toBuffer({resolveWithObject:true})
    const colors=[0,1,2,3].map(i=>{const p=(180*info.width+i*320+160)*3;return [...data.subarray(p,p+3)].map(c=>c>160?1:0)})
    assert.deepEqual(colors,[[1,0,0],[1,1,0],[0,0,1],[0,1,0]])
    const verdict=calls===1?{from:2,to:3,verdict:'pass',note:'错位的记录'}:{from:1,to:2,verdict:'issue',note:'进镜时人物运动方向反了。'}
    return Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:JSON.stringify({joins:[verdict]})}]}]})
  }
  const run=(retry=false)=>inspectTrialCuts(box.scope,box.id,'v1',retry)
  const result=()=>readTrialState(box.scope,box.id).versions[0].cutReview
  await run();assert.equal(result().status,'unavailable');assert.equal(result().retryable,true)
  await run();assert.equal(calls,1,'reading/restarting cannot charge for another check')
  await Promise.all([run(true),run(true)])
  assert.equal(result().status,'attention');assert.equal(result().checked,1);assert.equal(result().total,2)
  assert.match(result().findings[0].note,/方向反/);assert.equal(calls,2)
  await run(true);assert.equal(calls,2)
})
