import assert from 'node:assert/strict'
import { mkdtemp,readFile,rm,writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import Fastify from 'fastify'

test('stopped-service billing survives a failed retrieval after restart, using only the original supplier receipt',async()=>{
  const temp=await mkdtemp(join(tmpdir(),'trial-reconciled-recovery-'))
  const data=join(temp,'data'),cli=join(temp,'synthetic-cli.cjs'),journal=join(temp,'calls.jsonl')
  const runner=process.env.NODE_TEST_CONTEXT
  process.env={...(runner?{NODE_TEST_CONTEXT:runner}:{}),HOME:temp,STUDIO_DATA_DIR:data,STUDIO_OFFLINE:'0',PATH:'/usr/bin:/bin',XYQ_CLI:cli}
  globalThis.fetch=async()=>{throw Error('no external network in this fixture')}
  await writeFile(cli,'#!'+process.execPath+'\n'+
    'require("node:fs").appendFileSync('+JSON.stringify(journal)+',JSON.stringify(process.argv.slice(2))+"\\n")\n'+
    'console.log(JSON.stringify({status:"failed",error_message:"fixture denied retrieval"}))\n',{mode:0o700})
  const {emptyContainer,save}=await import('../server/src/workflowStore.ts')
  const {readRecord,persist,settings}=await import('../server/src/trialStore.ts')
  const {buildQuote}=await import('../server/src/trialQuote.ts')
  const {registerTrial}=await import('../server/src/trialRoutes.ts')
  const {reconcileTrial}=await import('../server/src/trialReconcile.ts')
  let app=Fastify()
  try{
    await registerTrial(app);await app.ready()
    const box=emptyContainer('work','filmwork_reconciled','合成账单');save(box)
    const record=readRecord(box),q=buildQuote(record,box,{prompt:'测试',operation:'create',seconds:1})
    const id='acceptedVersion',s=q.shots[0],receipt={threadId:'receipt-thread',runId:'receipt-run'}
    const version={id,quoteId:q.id,createdAt:box.createdAt,status:'unknown',operation:q.operation,ratio:q.ratio,prompt:q.prompt,
      estimatedCredits:q.estimatedCredits,actualCredits:null,shots:[{...s,status:'unknown'}]}
    record.state.versions.push(version)
    record.jobs[id]={quote:q,settings:settings(),maxCredits:q.estimatedCredits,receipts:{[s.id]:receipt},submitted:{[s.id]:true}}
    record.state.ledger.push({quoteId:q.id,versionId:id,estimatedCredits:q.estimatedCredits,actualCredits:null,status:'unknown',at:box.createdAt})
    persist(record)
    await app.close()

    const actual=q.estimatedCredits+5
    const bill={verified:true,scope:box.scope,ownerId:box.id,versionId:id,quoteId:q.id,entries:[{shotId:s.id,lineId:'synthetic-verified-bill',...receipt,credits:actual}]}
    assert.equal(reconcileTrial(data,bill).actualCredits,actual)

    app=Fastify();await registerTrial(app);await app.ready()
    const url='/api/trial/work/'+box.id
    const first=await app.inject({method:'POST',url:url+'/refresh',payload:{}})
    assert.equal(first.statusCode,200)
    let state
    for(let i=0;i<250;i++){
      state=(await app.inject({url})).json();if(state.versions[0].status==='failed')break
      await delay(15)
    }
    const l=state.ledger[0]
    assert.equal(state.versions[0].status,'failed')
    assert.equal(state.versions[0].actualCredits,actual)
    assert.equal(l.actualCredits,actual);assert.equal(l.status,'settled')
    assert.equal(l.overBudget,true);assert.equal(l.approvedMaxCredits,q.estimatedCredits)
    assert.ok(l.reconciledAt)
    const calls=(await readFile(journal,'utf8')).trim().split('\n').map(line=>JSON.parse(line))
    assert.equal(calls.length,1);assert.equal(calls[0][0],'query-result')
    assert.ok(calls[0].includes(receipt.threadId)&&calls[0].includes(receipt.runId))
  }finally{await app.close();await rm(temp,{recursive:true,force:true})}
})
