import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import Fastify from 'fastify'
import ffmpegStatic from 'ffmpeg-static'
import ffprobeStatic from 'ffprobe-static'

test('restart in maintenance finishes receipt-bound local work and honestly pauses only missing supplier work',async t=>{
  const ffmpegBin=process.env.FFMPEG_PATH || ffmpegStatic
  const ffprobeBin=process.env.FFPROBE_PATH || ffprobeStatic.path
  const root=await realpath(await mkdtemp(join(tmpdir(),'studio-maintenance-')))
  const mp4=join(root,'test-pattern.mp4'),cli=join(root,'synthetic-cli.cjs'),calls=join(root,'calls.jsonl')
  const runner=process.env.NODE_TEST_CONTEXT
  process.env={...(runner?{NODE_TEST_CONTEXT:runner}:{}),HOME:root,PATH:'/usr/bin:/bin',STUDIO_DATA_DIR:join(root,'data'),
    STUDIO_OFFLINE:'0',XYQ_CLI:cli,FFMPEG_PATH:ffmpegBin,FFPROBE_PATH:ffprobeBin}
  globalThis.fetch=async()=>{throw Error('no external network in this fixture')}
  await writeFile(calls,'')
  await writeFile(cli,'#!'+process.execPath+'\n'+`
const fs=require('node:fs'),path=require('node:path'),args=process.argv.slice(2),opt=k=>args[args.indexOf(k)+1]
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify([args[0],args[0]==='query-result'?opt('--run-id'):opt('--prompt').split('\\n')[0]])+'\\n')
if(args[0]==='generate-video')console.log(JSON.stringify({thread_id:'fixture-thread',run_id:'new-run'}))
else if(args[0]==='query-result'){
  fs.copyFileSync(${JSON.stringify(mp4)},path.join(opt('--download-dir'),'fixture.mp4'))
  console.log(JSON.stringify({status:'succeeded',videos:[{output_path:'fixture.mp4'}]}))
}else process.exit(7)
`,{mode:0o700})
  execFileSync(ffmpegBin,['-v','error','-f','lavfi','-i','testsrc2=s=96x64:r=24','-t','4','-threads','1','-pix_fmt','yuv420p',mp4])
  const {emptyContainer,privateDir,save}=await import('../server/src/workflowStore.ts')
  const {persist,readRecord,settings,shotFolder}=await import('../server/src/trialStore.ts')
  const {buildQuote}=await import('../server/src/trialQuote.ts')
  const {retainTrialOutput}=await import('../server/src/trialOutputCache.ts')
  const {registerTrial}=await import('../server/src/trialRoutes.ts')
  const {countFrames}=await import('../server/src/trialRender.ts')
  let app
  async function start(offline) {
    if(app)await app.close()
    process.env.STUDIO_OFFLINE=offline?'1':'0'
    app=Fastify();await registerTrial(app);await app.ready()
  }
  async function seed(id,kinds,status='working') {
    const box=emptyContainer('work','filmwork_'+id,id);save(box)
    const r=readRecord(box),q=buildQuote(r,box,{operation:'create',ratio:'1:1',prompt:'fixture',seconds:kinds.length,
      shots:kinds.map(k=>({prompt:k,seconds:1}))})
    const v={id:'original',createdAt:box.createdAt,quoteId:q.id,operation:q.operation,status,
      ratio:q.ratio,prompt:q.prompt,shots:structuredClone(q.shots),estimatedCredits:q.estimatedCredits,actualCredits:null}
    r.state.versions.push(v)
    r.jobs[v.id]={quote:q,settings:settings(),maxCredits:q.estimatedCredits,receipts:{},submitted:{}}
    r.state.ledger.push({versionId:v.id,quoteId:q.id,at:box.createdAt,estimatedCredits:q.estimatedCredits,actualCredits:null,status:'reserved'})
    for(const [i,kind] of kinds.entries()) {
      if(kind==='not-yet-sent')continue
      const shot=v.shots[i], dir=privateDir(shotFolder(box.scope,box.id,v.id,shot.id))
      if(kind==='no-receipt'){
        shot.status='submitting'
        await writeFile(join(dir,'provider-submission.json'),JSON.stringify({state:'intent'}))
        continue
      }
      const receipt={threadId:'fixture-thread',runId:kind}
      shot.status='retrieving'
      // A crash can leave the only receipt next to the shot, before the aggregate record is updated.
      await writeFile(join(dir,'provider-submission.json'),JSON.stringify({state:'accepted',receipt}))
      if(kind==='cached')await retainTrialOutput(dir,receipt,async()=>{
        const incoming=join(dir,'fixture-download.mp4');await copyFile(mp4,incoming);return incoming
      },async p=>assert.equal(await countFrames(p),96))
    }
    persist(r);return box
  }
  async function until(box,status) {
    for(let i=0;i<800;i++) {
      const r=readRecord(box)
      if(r.state.versions[0].status===status)return r
      await delay(20)
    }
    assert.fail('expected '+status+'; durable state was '+readRecord(box).state.versions[0].status)
  }
  const url=b=>'/api/trial/work/'+b.id
  const history=async()=>(await readFile(calls,'utf8')).trim().split('\n').filter(Boolean).map(l=>JSON.parse(l))
  try {
    const local=await seed('local',['cached']),mixed=await seed('mixed',['cached','waiting','not-yet-sent'])
    const uncertain=await seed('ambiguous',['no-receipt']),recoverable=await seed('manual',['cached'],'unknown')
    await start(true)
    await t.test('a paid original already on disk delivers a playable final with no supplier process',async()=>{
      const r=await until(local,'ready'),v=r.state.versions[0]
      assert.equal((await app.inject({url:v.finalUrl,headers:{range:'bytes=0-15'}})).statusCode,206)
      assert.deepEqual(await readFile(join(shotFolder(local.scope,local.id,v.id,v.shots[0].id),'source.mp4')),await readFile(mp4))
      assert.equal(r.state.versions.length,1);assert.equal(r.state.ledger.length,1)
      assert.equal(v.actualCredits,null,'an offline restart is not evidence of a free real order')
      assert.deepEqual(await history(),[])
    })
    await t.test('explicit recovery also uses the cached original for a previously unresolved job',async()=>{
      assert.equal(readRecord(recoverable).state.versions[0].status,'unknown','do not restart unrelated unknown jobs automatically')
      const response=await app.inject({method:'POST',url:url(recoverable)+'/refresh',payload:{versionId:'original'}})
      assert.equal(response.statusCode,200)
      const v=(await until(recoverable,'ready')).state.versions[0]
      assert.deepEqual(await readFile(join(shotFolder(recoverable.scope,recoverable.id,v.id,v.shots[0].id),'source.mp4')),await readFile(mp4))
      assert.equal(v.actualCredits,null);assert.deepEqual(await history(),[])
    })
    await t.test('mixed job keeps completed shot, unsubmitted intent and accepted receipt distinct; no polling loop',async()=>{
      const r=await until(mixed,'paused'),v=r.state.versions[0],j=r.jobs[v.id]
      assert.match(v.error,/离线/);assert.match(v.error,/恢复/);assert.equal(v.shots[0].status,'ready')
      assert.equal((await app.inject({url:v.shots[0].url,headers:{range:'bytes=0-15'}})).statusCode,206)
      assert.equal(j.receipts[v.shots[1].id].runId,'waiting')
      assert.equal(v.shots[2].status,'queued');assert.equal(j.submitted[v.shots[2].id],undefined)
      const n=r.state.events.length
      const repeat=await app.inject({method:'POST',url:url(mixed)+'/confirm',payload:{quoteId:v.quoteId,confirmed:true}})
      assert.equal(repeat.statusCode,200);assert.equal(repeat.json().versions.length,1);assert.equal(repeat.json().ledger.length,1)
      await app.inject({method:'POST',url:url(mixed)+'/refresh',payload:{versionId:v.id}})
      await delay(80)
      assert.equal(readRecord(mixed).state.events.length,n,'refresh during unchanged maintenance must not churn durable state')
      const a=await until(uncertain,'unknown')
      assert.equal(a.state.versions[0].providerRecovery,'verify')
      assert.deepEqual(await history(),[])
    })
    await t.test('online restart queries only the original receipt, starts the never-sent shot once, leaves ambiguity untouched',async()=>{
      await start(false)
      const r=await until(mixed,'ready'),v=r.state.versions[0]
      assert.equal(v.shots.length,3);assert.equal(r.state.versions.length,1);assert.equal(r.state.ledger.length,1)
      assert.equal((await app.inject({url:v.finalUrl,headers:{range:'bytes=0-15'}})).statusCode,206)
      assert.deepEqual((await history()).sort(),[['query-result','waiting'],['generate-video','not-yet-sent'],['query-result','new-run']].sort())
      assert.equal(readRecord(uncertain).state.versions[0].providerRecovery,'verify')
    })
  } finally {if(app)await app.close();await rm(root,{recursive:true,force:true})}
})
