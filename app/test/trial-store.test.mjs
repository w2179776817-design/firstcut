import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { after, test } from 'node:test'
import Fastify from 'fastify'
import ffmpegStatic from 'ffmpeg-static'
import ffprobeStatic from 'ffprobe-static'

const temp=await mkdtemp(join(tmpdir(),'studio-trial-ledger-'))
const runner=process.env.NODE_TEST_CONTEXT
process.env={...(runner?{NODE_TEST_CONTEXT:runner}:{}),HOME:temp,PATH:'/usr/bin:/bin',STUDIO_DATA_DIR:join(temp,'data'),
  STUDIO_OFFLINE:'1',FFMPEG_PATH:process.env.FFMPEG_PATH || ffmpegStatic,FFPROBE_PATH:process.env.FFPROBE_PATH || ffprobeStatic.path,XYQ_CLI:'/bin/false'}
globalThis.fetch=async()=>{throw Error('offline test: HTTP forbidden')}
const {registerTrial}=await import('../server/src/trialRoutes.ts')
const {emptyContainer,save,privateDir}=await import('../server/src/workflowStore.ts')
const {folder,readRecord,persist,settings,initializeTrial}=await import('../server/src/trialStore.ts')
const {buildQuote}=await import('../server/src/trialQuote.ts')
const {resumeTrials}=await import('../server/src/trialQueue.ts')
const app=Fastify()
await registerTrial(app)
await app.ready()
after(async()=>{await app.close();await rm(temp,{force:true,recursive:true})})
function owner(scope,id){const box=emptyContainer(scope,id,id);save(box);return box}
const url=box=>'/api/trial/'+box.scope+'/'+box.id
const post=(box,action,payload)=>app.inject({method:'POST',url:url(box)+'/'+action,payload})
const json=res=>{assert.equal(res.statusCode,200,res.body);return res.json()}
const read=async box=>json(await app.inject({url:url(box)}))
const quote=(b,spec)=>post(b,'quote',spec).then(json)
const confirm=(b,q)=>post(b,'confirm',{quoteId:q.id,confirmed:true,maxCredits:q.estimatedCredits})
const small={operation:'create',prompt:'合成镜头',seconds:1,ratio:'16:9',assetIds:[],roles:{}}
async function until(box,version,expected='ready') {
  for(let i=0;i<600;i++){
    const v=(await read(box)).versions.find(x=>x.id===version)
    if(v?.status===expected)return v
    if(v?.status==='failed'||v?.status==='unknown')assert.fail(JSON.stringify(v))
    await delay(60)
  }
  assert.fail('fixture production timed out')
}

test('explicit scope, stale quote, approved estimate, candidate adoption and rollback',async()=>{
  const a=owner('projects','filmproject_ledgerA'),b=owner('work','filmwork_ledgerB')
  const first=await quote(a,small)
  assert.equal(first.estimatedCredits,24)
  assert.equal(first.shots[0].handleFrames,6)
  assert.equal((await confirm(b,first)).statusCode,409)
  assert.equal((await post(a,'confirm',{quoteId:first.id,confirmed:false})).statusCode,400)
  assert.equal((await post(a,'confirm',{quoteId:first.id,confirmed:true,maxCredits:23})).statusCode,409)
  assert.deepEqual((await read(a)).versions,[])
  save(a)
  assert.equal((await confirm(a,first)).statusCode,409)
  assert.deepEqual((await read(a)).ledger,[])
  const q=await quote(a,small)
  const copies=(await Promise.all([confirm(a,q),confirm(a,q)])).map(json)
  assert.equal(copies[0].versions[0].id,copies[1].versions[0].id)
  const v=await until(a,copies[0].versions[0].id)
  assert.equal((await read(a)).currentVersionId,undefined)
  assert.equal(v.shots.length,1)
  const bytes=await app.inject({url:v.shots[0].url,headers:{range:'bytes=0-15'}})
  assert.equal(bytes.statusCode,206);assert.equal(bytes.rawPayload.length,16)
  assert.equal((await app.inject({url:v.finalUrl.replace(url(a),url(b))})).statusCode,404)
  const adopt=async id=>json(await post(a,'adopt',{versionId:id,confirmed:true}))
  assert.equal((await adopt(v.id)).currentVersionId,v.id)
  const scene=v.shots[0]
  const revise={operation:'caption',versionId:v.id,shotId:scene.id,prompt:'片尾字',caption:'TEST',ratio:v.ratio}
  assert.equal((await post(a,'quote',{...revise,locks:[scene.id]})).statusCode,409)
  const free=await quote(a,revise)
  assert.equal(free.estimatedCredits,0)
  const proposal=json(await confirm(a,free)).versions.at(-1)
  await until(a,proposal.id)
  const reject=()=>post(a,'reject',{versionId:proposal.id,confirmed:true}).then(json)
  await reject();assert.equal((await reject()).events.filter(e=>e.kind==='reject').length,1)
  assert.equal((await read(a)).currentVersionId,v.id)
  await adopt(proposal.id)
  const rolled=await adopt(v.id)
  assert.equal(rolled.currentVersionId,v.id);assert.equal(rolled.events.at(-1).kind,'rollback')
  assert.deepEqual(rolled.ledger.map(l=>l.actualCredits),[0,0])
  assert.deepEqual((await read(b)).versions,[])
})

test('startup restores earlier queued work from authoritative state even when index is absent, stale or another owner is damaged',async()=>{
  const damaged=owner('projects','filmproject_000_damaged')
  await writeFile(join(privateDir(folder(damaged.scope,damaged.id)),'state.json'),'{')
  const pending=[]
  for(const suffix of ['absent','stale']){
    const box=owner('projects','filmproject_'+suffix)
    const r=readRecord(box),q=buildQuote(r,box,small)
    const version={id:'unfinished',quoteId:q.id,createdAt:new Date().toISOString(),status:'queued',operation:q.operation,
      prompt:q.prompt,ratio:q.ratio,shots:q.shots,estimatedCredits:q.estimatedCredits}
    r.state.versions.push(version,{...version,id:'laterReady',status:'ready',shots:[]})
    r.jobs[version.id]={quote:q,settings:settings(),maxCredits:24,receipts:{},submitted:{}}
    r.state.ledger.push({quoteId:q.id,versionId:version.id,at:version.createdAt,status:'reserved',estimatedCredits:24,actualCredits:null})
    persist(r)
    if(suffix==='absent')await unlink(join(folder(box.scope,box.id),'index.json'))
    else assert.equal(JSON.parse(await readFile(join(folder(box.scope,box.id),'index.json'),'utf8')).stage,'ready')
    pending.push(box)
  }
  resumeTrials()
  for(const box of pending){
    await until(box,'unfinished')
    assert.equal((await read(box)).ledger.length,1)
    const repaired=JSON.parse(await readFile(join(folder(box.scope,box.id),'index.json'),'utf8'))
    assert.equal(repaired.id,box.id)
    assert.equal(repaired.stage,'ready')
  }
})

test('an ambiguous submission without a receipt stays unresolved after refresh', async()=>{
  const box=owner('work','filmwork_unknown')
  const r=readRecord(box),q=buildQuote(r,box,small),sid=q.shots[0].id
  const v={id:'unknownVersion',quoteId:q.id,createdAt:new Date().toISOString(),status:'unknown',operation:q.operation,
    prompt:q.prompt,ratio:q.ratio,shots:[{...q.shots[0],status:'unknown'}],estimatedCredits:q.estimatedCredits}
  r.state.versions.push(v);r.jobs[v.id]={quote:q,settings:{...settings(),offline:false},maxCredits:24,receipts:{},submitted:{[sid]:null}}
  r.state.ledger.push({quoteId:q.id,versionId:v.id,at:v.createdAt,status:'unknown',actualCredits:null,estimatedCredits:24});persist(r)
  process.env.STUDIO_OFFLINE='0'
  try{
    await post(box,'refresh',{})
    let state
    for(let i=0;i<100;i++){state=await read(box);if(state.events.some(e=>e.kind==='unknown'))break;await delay(20)}
    assert.equal(state.versions.length,1);assert.equal(state.versions[0].status,'unknown')
    assert.equal(state.ledger[0].actualCredits,null)
    assert.ok(!state.events.some(e=>e.kind==='submitting'))
  }finally{process.env.STUDIO_OFFLINE='1'}
})

test('A/B indices return only their own small summaries without parsing conversations or exposing private materials',async()=>{
  const a=owner('projects','filmproject_index'),b=owner('work','filmwork_index')
  for(const box of [a,b]){
    box.messages.push({id:'sample',role:'user',text:'private-fixture-message',assetIds:[],createdAt:box.createdAt})
    save(box)
    initializeTrial(box)
  }
  const path=join(process.env.STUDIO_DATA_DIR,'workflow-v2',b.scope,b.id,'container.json')
  const bytes=await readFile(path)
  // A summary-only directory remains usable even when the synthetic conversation record cannot be parsed.
  await writeFile(path,'{')
  try{
    for(const [box,other] of [[a,b],[b,a]]){
      const data=json(await app.inject({url:'/api/trial/index/'+box.scope}))
      assert.ok(data.items.some(i=>i.id===box.id))
      assert.ok(!data.items.some(i=>i.id===other.id))
      assert.ok(!JSON.stringify(data).includes('private-fixture-message'))
      assert.ok(data.items.every(i=>!('messages' in i)&&!('versions' in i)&&!('assets' in i)))
    }
  }finally{await writeFile(path,bytes)}
})
