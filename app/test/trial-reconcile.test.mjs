import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, test } from 'node:test'
import { reconcileTrial } from '../server/src/trialReconcile.ts'

const roots=[]
afterEach(()=>{for(const root of roots.splice(0)) rmSync(root,{recursive:true,force:true})})
function makeRoot(){const root=mkdtempSync(join(tmpdir(),'trial-bill-'));roots.push(root);return root}
const line = (shotId,credits) => ({shotId,threadId:'T-'+shotId,runId:'R-'+shotId,lineId:'invoice#'+shotId,credits})
function fixture(root,owner='filmwork_demo',versionId='v1') {
  const quoteId='q-'+versionId, scope='work'
  const entries=[line('first',21),line('second',12)]
  const bill={verified:true,scope,ownerId:owner,versionId,quoteId,entries}
  const quote={id:quoteId,scope,ownerId:owner,operation:'create',affectedShotIds:['first','second','declined'],estimatedCredits:26}
  const job={quote,maxCredits:30,settings:{offline:false},receipts:{},submitted:{declined:false}}
  for(const l of entries){job.receipts[l.shotId]={threadId:l.threadId,runId:l.runId};job.submitted[l.shotId]=true}
  const version={id:versionId,quoteId,status:'unknown',operation:'create',estimatedCredits:26,actualCredits:null,
    shots:[{id:'first',status:'ready'},{id:'second',status:'unknown'},{id:'declined',status:'failed'}]}
  const ledger={quoteId,versionId,estimatedCredits:26,approvedMaxCredits:30,actualCredits:null,status:'unknown',at:'reservation-time'}
  version.shots.push({id:'local',status:'ready',localVideoId:'video-test',providerSeconds:0})
  quote.affectedShotIds.push('local')
  quote.shots=structuredClone(version.shots)
  const record={state:{scope,ownerId:owner,revision:4,versions:[version],ledger:[ledger],events:[]},jobs:{[versionId]:job}}
  const path=join(root,'workflow-v2',scope,owner,'trial','state.json')
  mkdirSync(dirname(path),{recursive:true})
  const save=()=>writeFileSync(path,JSON.stringify(record))
  save()
  return {bill,path,record,job,version,ledger,save,read:()=>JSON.parse(readFileSync(path,'utf8'))}
}

test('matches every charged shot, preserves approval and estimate, publishes only the verified sum, flags excess, replays once',()=>{
  const root=makeRoot(),f=fixture(root)
  const result=reconcileTrial(root,f.bill)
  assert.deepEqual(result,{versionId:'v1',quoteId:'q-v1',actualCredits:33,approvedMaxCredits:30,overBudget:true,replay:false})
  const next=f.read(), row=next.state.ledger[0]
  assert.equal(row.estimatedCredits,26)
  assert.equal(row.actualCredits,33)
  assert.equal(row.approvedMaxCredits,30)
  assert.equal(row.overBudget,true)
  assert.equal(row.status,'settled')
  assert.equal(next.jobs.v1.maxCredits,30)
  assert.equal(next.state.versions[0].actualCredits,33)
  assert.equal(next.state.versions[0].status,'unknown')
  assert.equal(next.state.events.length,1)
  assert.match(next.state.events[0].detail,/超过确认上限/)
  assert.doesNotMatch(JSON.stringify(next.state),/invoice#|T-first|R-second/)
  assert.deepEqual(next.jobs.v1.billing.entries,f.bill.entries)
  const bytes=readFileSync(f.path,'utf8')
  assert.equal(reconcileTrial(root,{...f.bill,entries:[...f.bill.entries].reverse()}).replay,true)
  assert.equal(readFileSync(f.path,'utf8'),bytes)
  assert.throws(()=>reconcileTrial(root,{...f.bill,entries:[line('first',22),line('second',12)]}),/冲突/)
  assert.equal(readFileSync(f.path,'utf8'),bytes)
})

test('rejects missing, ambiguous, duplicate, unrelated or nonterminal provider receipts before writing the owner',()=>{
  for (const mutate of [
    f=>{delete f.bill.verified}, f=>{f.bill.verified=false}, f=>f.bill.entries.pop(), f=>{f.bill.entries[0].runId='wrong'},
    f=>{f.bill.quoteId='different'}, f=>f.bill.entries.push(line('unrelated',1)),
    f=>f.bill.entries.push(line('local',1)), f=>{f.bill.entries[1].lineId=f.bill.entries[0].lineId}, f=>f.bill.entries.push(line('declined',0)),
    f=>{delete f.job.receipts.first}, f=>{f.job.submitted.second=null},
    f=>{f.version.status='working'}, f=>{f.version.shots[1].status='submitting'},
    f=>{f.job.settings.offline=true}, f=>{f.ledger.actualCredits=11},
    f=>{f.ledger.approvedMaxCredits=400}, f=>{f.bill.entries[0].credits=-1},
  ]) {
    const root=makeRoot(),f=fixture(root)
    mutate(f);f.save()
    const bytes=readFileSync(f.path,'utf8')
    assert.throws(()=>reconcileTrial(root,f.bill))
    assert.equal(readFileSync(f.path,'utf8'),bytes)
  }
})

test('a statement line or provider receipt cannot be charged to two owners',()=>{
  const root=makeRoot(),a=fixture(root),b=fixture(root,'filmwork_other','v2')
  reconcileTrial(root,a.bill)
  const old=readFileSync(b.path,'utf8')
  for(const e of b.bill.entries)e.lineId='other-invoice#'+e.shotId
  assert.throws(()=>reconcileTrial(root,b.bill),/另一笔/)
  for(const e of b.bill.entries){
    e.runId='different-run-'+e.shotId
    b.job.receipts[e.shotId].runId=e.runId
    e.lineId='invoice#'+e.shotId
  }
  b.save()
  assert.throws(()=>reconcileTrial(root,b.bill),/另一笔/)
  assert.equal(b.read().state.ledger[0].actualCredits,null)
  assert.notEqual(readFileSync(b.path,'utf8'),old)
})

test('same verified bill can complete after durable claims and before publication; conflicting input stays blocked',()=>{
  const root=makeRoot(),f=fixture(root)
  const before=readFileSync(f.path)
  reconcileTrial(root,f.bill)
  writeFileSync(f.path,before)
  assert.throws(()=>reconcileTrial(root,{...f.bill,entries:[line('first',32),line('second',12)]}),/另一笔/)
  assert.equal(reconcileTrial(root,f.bill).actualCredits,33)
  assert.equal(f.read().state.events.length,1)
})

test('CLI needs explicit existing root and stopped-service flag; zero documented credits are valid',()=>{
  const root=makeRoot(), f=fixture(root)
  for(const e of f.bill.entries)e.credits=0
  const billPath=join(root,'verified.json');writeFileSync(billPath,JSON.stringify(f.bill))
  const cli=resolve('scripts/reconcile-trial.ts')
  const run=(args,dir)=>spawnSync(process.execPath,['--import','tsx',cli,...args],{
    env:{PATH:process.env.PATH,HOME:root,...(dir?{STUDIO_DATA_DIR:dir}:{})},encoding:'utf8',
  })
  assert.notEqual(run(['--service-stopped',billPath]).status,0)
  assert.notEqual(run([billPath],root).status,0)
  assert.notEqual(run(['--service-stopped',billPath],'.').status,0)
  assert.equal(f.read().state.ledger[0].actualCredits,null)
  const result=run(['--service-stopped',billPath],root)
  assert.equal(result.status,0,result.stderr)
  assert.equal(JSON.parse(result.stdout).actualCredits,0)
  assert.equal(f.read().state.ledger[0].overBudget,false)
  assert.equal(JSON.parse(run(['--service-stopped',billPath],root).stdout).replay,true)
  const link=join(root,'redirect.json');symlinkSync(billPath,link)
  assert.notEqual(run(['--service-stopped',link],root).status,0)
  assert.ok(!readdirSync(root).includes('settings.json'))
})

test('refresh retrieves the accepted order and preserves verified actual charges on successful publication',async () => {
  const ffmpegBin=process.env.FFMPEG_PATH || (await import('ffmpeg-static')).default
  const ffprobeBin=process.env.FFPROBE_PATH || (await import('ffprobe-static')).default.path
  const root=makeRoot(),f=fixture(root)
  const priorEnv=process.env,priorFetch=globalThis.fetch
  const argsLog=join(root,'recorded-queries.jsonl'),clip=join(root,'recording.mp4'),provider=join(root,'recording.cjs')
  process.env={HOME:root,PATH:dirname(process.execPath)+':/usr/bin:/bin',STUDIO_DATA_DIR:root,STUDIO_OFFLINE:'0',
    FFMPEG_PATH:ffmpegBin,FFPROBE_PATH:ffprobeBin,XYQ_CLI:provider,XYQ_ACCESS_KEY:'fake-test-credential-1'}
  globalThis.fetch=async()=>{throw Error('Network is disabled for the billing test')}
  let app
  try {
    const encoder=spawnSync(ffmpegBin,['-v','error','-f','lavfi','-i','color=black:size=96x64:rate=24',
      '-f','lavfi','-i','sine=frequency=300:sample_rate=48000','-t','2','-threads','1','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',clip])
    assert.equal(encoder.status,0,String(encoder.stderr))
    writeFileSync(provider, '#!/usr/bin/env node\n' + [
      "const fs=require('node:fs'),p=require('node:path'),args=process.argv.slice(2)",
      "fs.appendFileSync(p.join(__dirname,'recorded-queries.jsonl'),JSON.stringify(args)+'\\n')",
      "if(args[0]!=='query-result') process.exit(7)",
      "const target=p.join(args[args.indexOf('--download-dir')+1],'existing-order.mp4')",
      "fs.copyFileSync(p.join(__dirname,'recording.mp4'),target)",
      "console.log(JSON.stringify({status:'succeeded',videos:[{output_path:target}]}))",
    ].join('\n'),{mode:0o700})
    const {emptyContainer,save}=await import('../server/src/workflowStore.ts')
    const owner=emptyContainer('work',f.bill.ownerId,'复查样片')
    save(owner)
    const shot={id:'first',prompt:'固定镜头',seconds:1,timelineFrames:24,providerSeconds:4,handleFrames:6,status:'unknown',assetIds:[],roles:{}}
    f.version.shots=[shot];f.version.ratio='1:1'
    f.job.quote.shots=[{...shot}];f.job.quote.affectedShotIds=['first']
    f.job.settings={offline:false,model:'seedance2.0_fast_vision',resolution:'480p',creditsPerSecond:6}
    f.job.receipts={first:{threadId:'T-first',runId:'R-first'}}
    f.job.submitted={first:true}
    f.bill.entries=[line('first',32)]
    f.save()
    const cli=spawnSync(process.execPath,['--import','tsx','scripts/reconcile-trial.ts','--service-stopped',join(root,'bill.json')],{
      env:{PATH:process.env.PATH,HOME:root,STUDIO_DATA_DIR:root},encoding:'utf8'})
    assert.notEqual(cli.status,0,'missing statement file is rejected')
    writeFileSync(join(root,'bill.json'),JSON.stringify(f.bill))
    const success=spawnSync(process.execPath,['--import','tsx','scripts/reconcile-trial.ts','--service-stopped',join(root,'bill.json')],{
      env:{PATH:process.env.PATH,HOME:root,STUDIO_DATA_DIR:root},encoding:'utf8'})
    assert.equal(success.status,0,success.stderr)
    assert.deepEqual(JSON.parse(success.stdout),{versionId:'v1',quoteId:'q-v1',actualCredits:32,approvedMaxCredits:30,overBudget:true,replay:false})
    const Fastify=(await import('fastify')).default
    const {registerTrial}=await import('../server/src/trialRoutes.ts')
    app=Fastify();await registerTrial(app);await app.ready()
    const url='/api/trial/work/'+owner.id
    assert.equal((await app.inject({method:'POST',url:url+'/refresh',payload:{}})).statusCode,200)
    let state
    for(let i=0;i<300;i++){
      state=(await app.inject({url})).json()
      if(state.versions[0].status==='ready')break
      await new Promise(r=>setTimeout(r,60))
    }
    assert.equal(state.versions[0].status,'ready',JSON.stringify(state.events))
    assert.equal(state.versions[0].actualCredits,32)
    assert.equal(state.ledger[0].actualCredits,32)
    assert.equal(state.ledger[0].status,'settled')
    assert.equal(state.ledger[0].overBudget,true)
    assert.equal(state.events.filter(e=>e.kind==='billing_over_budget').length,1)
    const calls=readFileSync(argsLog,'utf8').trim().split('\n').map(line=>JSON.parse(line))
    assert.deepEqual(calls.map(args=>args[0]),['query-result'])
    assert.equal(calls[0][calls[0].indexOf('--run-id')+1],'R-first')
  } finally {
    await app?.close()
    globalThis.fetch=priorFetch;process.env=priorEnv
  }
})
