import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import Fastify from 'fastify'
import ffmpegPath from 'ffmpeg-static'

test('trial recovery distinguishes paid submission evidence and local retries', async t => {
  const root=await realpath(await mkdtemp(join(tmpdir(),'trial-receipts-')))
  const data=join(root,'data'), cli=join(root,'provider.cjs'), calls=join(root,'calls.jsonl')
  const dataAlias=join(root,'studio-data'), sourceVideo=join(root,'provider-result.mp4')
  await mkdir(data)
  await symlink(data,dataAlias,'dir')
  Object.assign(process.env,{STUDIO_DATA_DIR:dataAlias,STUDIO_OFFLINE:'0',WORKFLOW_STUB:'0',
    XYQ_CLI:cli,XYQ_ACCESS_KEY:'fake-test-credential-1'})
  delete process.env.STUDIO_OPERATOR_CONFIG
  globalThis.fetch=async()=>{throw Error('External requests are disabled in this fixture')}
  await writeFile(calls,'')
  await writeFile(cli,'#!'+process.execPath+'\n'+
    'const args=process.argv.slice(2), fs=require("node:fs");fs.appendFileSync('+JSON.stringify(calls)+',JSON.stringify(args)+"\\n");\n'+
    'if(args[0]==="query-result" && args.includes("download-run")){\n'+
    '  const out=require("node:path").join(args[args.indexOf("--download-dir")+1],"recovered.mp4");\n'+
    '  fs.copyFileSync('+JSON.stringify(sourceVideo)+',out);\n'+
    '  console.log(JSON.stringify({status:"succeeded",videos:[{output_path:"recovered.mp4"}]}));\n'+
    '  process.exit(0);\n'+
    '}\n'+
    'console.log(JSON.stringify({status:args.includes("waiting-run")?"unknown":"failed"}));\n',{mode:0o700})

  const {emptyContainer,mediaDir,privateDir,save}=await import('../server/src/workflowStore.ts')
  const {persist,readRecord,settings,shotFolder}=await import('../server/src/trialStore.ts')
  const {buildQuote}=await import('../server/src/trialQuote.ts')
  const {registerTrial}=await import('../server/src/trialRoutes.ts')
  const {reconcileTrial}=await import('../server/src/trialReconcile.ts')
  const {renderShot}=await import('../server/src/trialRender.ts')
  let app=Fastify()
  const url=box=>'/api/trial/work/'+box.id
  const post=(box,action,payload)=>app.inject({method:'POST',url:url(box)+'/'+action,payload})
  const specs={operation:'create',prompt:'Fixture',seconds:1,ratio:'1:1'}
  const receipt={threadId:'original-thread',runId:'original-run'}
  function owner(id) {
    const box=emptyContainer('work','filmwork_'+id,id)
    save(box)
    return box
  }
  function seed(box,id,quote,shotStatuses,status) {
    const r=readRecord(box)
    const v={id,quoteId:quote.id,parentId:quote.versionId,createdAt:box.createdAt,status,operation:quote.operation,
      ratio:quote.ratio,prompt:quote.prompt,estimatedCredits:quote.estimatedCredits,actualCredits:null,
      shots:quote.shots.map((shot,i)=>({...shot,status:shotStatuses[i]}))}
    r.state.versions.push(v)
    r.jobs[id]={quote,settings:settings(),maxCredits:quote.estimatedCredits,receipts:{},submitted:{}}
    r.state.ledger.push({quoteId:quote.id,versionId:id,estimatedCredits:quote.estimatedCredits,actualCredits:null,
      status:status==='working'?'reserved':'unknown',at:box.createdAt})
    persist(r)
    return v
  }
  async function until(box,v,status) {
    for(let i=0;i<250;i++){
      const r=readRecord(box)
      if(r.state.versions.find(item=>item.id===v)?.status===status)return r
      await delay(20)
    }
    assert.fail(JSON.stringify(readRecord(box).state.versions))
  }

  try {
    await registerTrial(app)
    await app.ready()
    await t.test('an offline creation publishes playable media through the configured data alias',async()=>{
      const box=owner('offline_alias')
      process.env.STUDIO_OFFLINE='1'
      try {
        const quoted=await post(box,'quote',specs)
        assert.equal(quoted.statusCode,200,quoted.body)
        const accepted=await post(box,'confirm',{quoteId:quoted.json().id,confirmed:true})
        assert.equal(accepted.statusCode,200,accepted.body)
        const id=accepted.json().versions[0].id
        const r=await until(box,id,'ready')
        const final=await app.inject({url:r.state.versions[0].finalUrl,headers:{range:'bytes=0-15'}})
        assert.equal(final.statusCode,206)
        assert.equal(final.rawPayload.length,16)
        assert.equal(await readFile(calls,'utf8'),'')
      } finally { process.env.STUDIO_OFFLINE='0' }
    })

    await t.test('a bad image fails before submit and releases the known zero charge',async()=>{
      const box=owner('bad_image')
      await writeFile(join(mediaDir(box.scope,box.id),'image'),'corrupt image')
      box.assets.push({id:'image',name:'fixture.jpg',kind:'image',mime:'image/jpeg',size:13})
      save(box)
      const quoted=await post(box,'quote',{...specs,assetIds:['image']})
      assert.equal(quoted.statusCode,200,quoted.body)
      const accepted=await post(box,'confirm',{quoteId:quoted.json().id,confirmed:true})
      assert.equal(accepted.statusCode,200,accepted.body)
      const v=accepted.json().versions[0]
      const r=await until(box,v.id,'failed')
      assert.equal(r.jobs[v.id].submitted[v.shots[0].id],false)
      assert.equal(r.state.ledger[0].actualCredits,0)
      assert.equal(r.state.ledger[0].status,'released')
      assert.equal(await readFile(calls,'utf8'),'')
    })

    await t.test('CLI launch failure persists a definite non-submission and releases the charge',async()=>{
      const box=owner('missing_cli')
      const quoted=await post(box,'quote',specs)
      assert.equal(quoted.statusCode,200,quoted.body)
      const confirm={quoteId:quoted.json().id,confirmed:true}
      let versionId
      process.env.XYQ_CLI=join(root,'missing-cli')
      try {
        const accepted=await post(box,'confirm',confirm)
        assert.equal(accepted.statusCode,200,accepted.body)
        const v=accepted.json().versions[0]
        versionId=v.id
        const shot=v.shots[0].id
        const r=await until(box,v.id,'failed')
        assert.equal(r.jobs[v.id].submitted[shot],false)
        assert.equal(r.state.ledger[0].actualCredits,0)
        assert.equal(r.state.ledger[0].status,'released')
        const journal=join(shotFolder(box.scope,box.id,v.id,shot),'provider-submission.json')
        assert.deepEqual(JSON.parse(await readFile(journal,'utf8')),{state:'declined'})
      } finally { process.env.XYQ_CLI=cli }
      const replay=await post(box,'confirm',confirm)
      assert.equal(replay.statusCode,200,replay.body)
      assert.deepEqual(replay.json().versions.map(v=>[v.id,v.status]),[[versionId,'failed']])
      assert.equal(await readFile(calls,'utf8'),'')
    })

    await t.test('an unresolved intent has no charge estimate presented as actual and does not submit',async()=>{
      const box=owner('intent')
      const quote=buildQuote(readRecord(box),box,specs)
      const v=seed(box,'intent',quote,['submitting'],'working')
      const dir=privateDir(shotFolder(box.scope,box.id,v.id,v.shots[0].id))
      await writeFile(join(dir,'provider-submission.json'),JSON.stringify({state:'intent'}))
      assert.equal((await post(box,'refresh',{versionId:v.id})).statusCode,200)
      const r=await until(box,v.id,'unknown')
      assert.equal(r.state.versions[0].providerRecovery,'verify')
      assert.equal(r.state.ledger[0].actualCredits,null)
      assert.equal(await readFile(calls,'utf8'),'')
    })

    await t.test('lone durable accepted/declined journals recover even when previous supplier inputs are gone',async()=>{
      const box=owner('journals'), image=join(mediaDir(box.scope,box.id),'image')
      await writeFile(image,'old reference')
      box.assets.push({id:'image',name:'fixture.jpg',kind:'image',mime:'image/jpeg',size:13})
      save(box)
      const q=buildQuote(readRecord(box),box,{...specs,seconds:2,assetIds:['image'],shots:[
        {prompt:'Accepted shot',seconds:1,assetIds:['image']},{prompt:'Rejected shot',seconds:1,assetIds:[]}]})
      const v=seed(box,'journals',q,['submitting','submitting'],'working')
      const [accepted,declined]=v.shots
      for(const [shot,value] of [[accepted,{state:'accepted',receipt}],[declined,{state:'declined'}]]){
        const dir=privateDir(shotFolder(box.scope,box.id,v.id,shot.id))
        await writeFile(join(dir,'provider-submission.json'),JSON.stringify(value))
      }
      await unlink(image)
      assert.equal((await post(box,'refresh',{versionId:'elsewhere'})).statusCode,404)
      assert.equal((await post(box,'refresh',{versionId:v.id})).statusCode,200)
      const r=await until(box,v.id,'failed')
      assert.equal(r.jobs[v.id].submitted[accepted.id],true)
      assert.equal(r.jobs[v.id].submitted[declined.id],false)
      assert.deepEqual(r.jobs[v.id].receipts[accepted.id],receipt)
      const query=JSON.parse((await readFile(calls,'utf8')).trim())
      assert.deepEqual(query.slice(0,5),['query-result','--thread-id',receipt.threadId,'--run-id',receipt.runId])
      const bill={verified:true,scope:box.scope,ownerId:box.id,versionId:v.id,quoteId:q.id,
        entries:[{shotId:accepted.id,lineId:'fixture-line',...receipt,credits:24}]}
      await app.close()
      assert.throws(()=>reconcileTrial(dataAlias,bill),/数据目录不存在或含符号链接/)
      assert.equal(reconcileTrial(data,bill).actualCredits,24)
      app=Fastify()
      await registerTrial(app)
      await app.ready()
      const state=await app.inject({url:url(box)})
      assert.equal(state.json().versions[0].actualCredits,24)
      assert.ok(!state.body.includes(receipt.threadId))
    })

    await t.test('an accepted but unreturned result exposes query-only recovery privately',async()=>{
      const box=owner('query')
      const q=buildQuote(readRecord(box),box,specs)
      const v=seed(box,'query',q,['submitting'],'working')
      const waiting={threadId:'waiting-thread',runId:'waiting-run'}
      const dir=privateDir(shotFolder(box.scope,box.id,v.id,v.shots[0].id))
      await writeFile(join(dir,'provider-submission.json'),JSON.stringify({state:'accepted',receipt:waiting}))
      assert.equal((await post(box,'refresh',{versionId:v.id})).statusCode,200)
      await until(box,v.id,'unknown')
      const state=await app.inject({url:url(box)})
      assert.equal(state.json().versions[0].providerRecovery,'query')
      assert.ok(!state.body.includes(waiting.threadId)&&!state.body.includes(waiting.runId))
      const query=(await readFile(calls,'utf8')).trim().split('\n').map(line=>JSON.parse(line)).at(-1)
      assert.deepEqual(query.slice(0,5),['query-result','--thread-id',waiting.threadId,'--run-id',waiting.runId])
    })

    await t.test('a stored receipt resumes to playable media through the configured data alias',async()=>{
      execFileSync(process.env.FFMPEG_PATH??ffmpegPath??'ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s=96x96:r=24',
        '-t','4','-an','-c:v','libx264','-threads','1','-pix_fmt','yuv420p',sourceVideo])
      const box=owner('download_alias')
      const q=buildQuote(readRecord(box),box,specs)
      const v=seed(box,'download',q,['submitting'],'working')
      const receipt={threadId:'download-thread',runId:'download-run'}
      const dir=privateDir(shotFolder(box.scope,box.id,v.id,v.shots[0].id))
      await writeFile(join(dir,'provider-submission.json'),JSON.stringify({state:'accepted',receipt}))
      const prior=await readFile(calls,'utf8')
      assert.equal((await post(box,'refresh',{versionId:v.id})).statusCode,200)
      const r=await until(box,v.id,'ready')
      assert.deepEqual(r.jobs[v.id].receipts[v.shots[0].id],receipt)
      const final=await app.inject({url:r.state.versions[0].finalUrl,headers:{range:'bytes=0-15'}})
      assert.equal(final.statusCode,206)
      assert.equal(final.rawPayload.length,16)
      const query=JSON.parse((await readFile(calls,'utf8')).slice(prior.length))
      assert.deepEqual(query.slice(0,5),['query-result','--thread-id',receipt.threadId,'--run-id',receipt.runId])
    })

    await t.test('targeted local recovery keeps completed paid clips and skips other failed versions',async()=>{
      const box=owner('local_resume')
      const raw=join(root,'fixture.mp4')
      execFileSync(process.env.FFMPEG_PATH??ffmpegPath??'ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s=96x96:r=24',
        '-t','1','-an','-c:v','libx264','-threads','1','-pix_fmt','yuv420p',raw])
      const creation=buildQuote(readRecord(box),box,{...specs,seconds:2,shots:[
        {prompt:'Paid sibling',seconds:1},{prompt:'Target shot',seconds:1}]})
      const parent=seed(box,'original',creation,['ready','ready'],'ready')
      const [paid,target]=parent.shots
      const makeDir=(v,s)=>privateDir(shotFolder(box.scope,box.id,v,s))
      const sourceDir=makeDir(parent.id,target.id), source=join(sourceDir,'clip.mp4')
      await renderShot({source:raw,out:source,sourceStartFrame:0,frames:24,ratio:'1:1'})
      await copyFile(source,join(sourceDir,'source.mp4'))
      const change={operation:'mute',versionId:parent.id,shotId:target.id}
      const another=buildQuote(readRecord(box),box,change)
      seed(box,'another',another,['ready','failed'],'failed')
      const q=buildQuote(readRecord(box),box,change)
      const v=seed(box,'retryLocal',q,['ready','failed'],'failed')
      const clip=join(makeDir(v.id,paid.id),'clip.mp4')
      await copyFile(source,clip)
      const original=await readFile(clip), before=await readFile(calls,'utf8')
      const past=(await app.inject({url:url(box)})).json().versions.find(item=>item.id===v.id)
      assert.equal(past.retryableLocal,true)
      assert.equal((await post(box,'refresh',{versionId:v.id})).statusCode,200)
      const updated=await until(box,v.id,'ready')
      assert.equal(updated.state.versions.find(item=>item.id==='another').status,'failed')
      assert.deepEqual(updated.state.versions.find(item=>item.id===v.id).shots.map(s=>s.status),['ready','ready'])
      assert.deepEqual(await readFile(clip),original)
      assert.equal(await readFile(calls,'utf8'),before)
    })
  } finally {
    await app.close()
    await rm(root,{recursive:true,force:true})
  }
})
