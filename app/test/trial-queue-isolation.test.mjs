import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import Fastify from 'fastify'
import ffmpegPath from 'ffmpeg-static'

test('a long provider query keeps the remote limit but releases local edit and assembly capacity', async () => {
  const root=await realpath(await mkdtemp(join(tmpdir(),'trial-queue-isolation-')))
  const cli=join(root,'provider.cjs'), config=join(root,'operator.json')
  const calls=join(root,'calls.jsonl'), release=join(root,'release'), fixture=join(root,'source.mp4')
  const app=Fastify()
  const remote=[]
  const localJobs=[]
  let version
  let classic
  const url=box=>'/api/trial/work/'+box.id
  async function waitFor(check, detail) {
    for(let attempt=0;attempt<350;attempt++){
      const result=await check()
      if(result)return result
      await delay(20)
    }
    assert.fail(detail)
  }
  function finished(box,id) {
    const item=version(box,id)
    return ['ready','failed','unknown'].includes(item?.status) ? item : undefined
  }
  try {
    await writeFile(config,JSON.stringify({xyq:{concurrency:1}}))
    await writeFile(calls,'')
    await writeFile(cli,'#!'+process.execPath+'\n'+`
const fs=require('node:fs'), path=require('node:path'), {setTimeout:delay}=require('node:timers/promises')
const args=process.argv.slice(2)
const option=name=>args[args.indexOf(name)+1]
const [command]=args
const id=command==='generate-video' ? option('--prompt').split(' ')[0] : option('--run-id')
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify({command,id})+'\\n')
if(command==='generate-video')console.log(JSON.stringify({thread_id:'thread-'+id,run_id:id}))
else if(command==='query-result')void (async()=>{
  if(id==='Timeout'){
    await delay(1500)
    return console.log(JSON.stringify({status:'running'}))
  }
  for(let i=0;i<500&&!fs.existsSync(${JSON.stringify(release)});i++)await delay(20)
  if(!fs.existsSync(${JSON.stringify(release)}))return console.log(JSON.stringify({status:'unknown'}))
  fs.copyFileSync(${JSON.stringify(fixture)},path.join(option('--download-dir'),'video.mp4'))
  console.log(JSON.stringify({status:'succeeded',videos:[{output_path:'video.mp4'}]}))
})()
`,{mode:0o700})
    Object.assign(process.env,{STUDIO_DATA_DIR:join(root,'data'),STUDIO_OFFLINE:'1',WORKFLOW_STUB:'0',
      STUDIO_OPERATOR_CONFIG:config,XYQ_CLI:cli,XYQ_ACCESS_KEY:'fake-test-credential-1'})
    globalThis.fetch=async()=>{throw Error('External requests are disabled in this fixture')}
    execFileSync(process.env.FFMPEG_PATH??ffmpegPath??'ffmpeg',['-v','error','-f','lavfi','-i','testsrc2=s=96x96:r=24',
      '-t','4','-an','-c:v','libx264','-threads','1','-pix_fmt','yuv420p',fixture])
    const {emptyContainer,save}=await import('../server/src/workflowStore.ts')
    const {readRecord}=await import('../server/src/trialStore.ts')
    const {registerTrial}=await import('../server/src/trialRoutes.ts')
    await registerTrial(app)
    await app.ready()
    version=(box,id)=>readRecord(box).state.versions.find(item=>item.id===id)
    const owner=id=>{const box=emptyContainer('work','filmwork_'+id,id);save(box);return box}
    const post=(box,action,payload)=>app.inject({method:'POST',url:url(box)+'/'+action,payload})
    async function confirm(box,spec) {
      const quote=await post(box,'quote',spec)
      assert.equal(quote.statusCode,200,quote.body)
      const started=await post(box,'confirm',{quoteId:quote.json().id,confirmed:true})
      assert.equal(started.statusCode,200,started.body)
      return started.json().versions.at(-1)
    }
    async function history() {
      return (await readFile(calls,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line))
    }
    const create={operation:'create',seconds:1,ratio:'1:1'}
    const local=owner('local')
    const base=await confirm(local,{...create,prompt:'Local fixture'})
    localJobs.push([local,base.id])
    const ready=await waitFor(()=>finished(local,base.id),'offline base did not finish')
    assert.equal(ready.status,'ready',JSON.stringify(ready))
    process.env.STUDIO_OFFLINE='0'

    const first=owner('first'), second=owner('second')
    const slow=await confirm(first,{...create,prompt:'First paid'})
    remote.push([first,slow.id])
    await waitFor(async()=>(await history()).some(call=>call.command==='query-result'),'the first order did not enter polling')
    const queued=await confirm(second,{...create,prompt:'Second paid'})
    remote.push([second,queued.id])
    // A separately confirmed traditional production uses this same account.
    // Reconnect an existing order while the single provider slot is occupied.
    const { dirs }=await import('../server/src/config.ts')
    const { getProject,saveProject }=await import('../server/src/store.ts')
    const { recoverShot }=await import('../server/src/pipeline.ts')
    const productionId='classic_batch'
    await mkdir(join(dirs.projects,productionId))
    await saveProject({id:productionId,title:'原回执',createdAt:new Date().toISOString(),stage:'review_shots',creditsSpent:24,log:[],
      brief:{prompt:'原镜头',ratio:'1:1',mode:'review',assetIds:[]},
      productionScope:{projectId:'project_classic',runId:'run_classic',assetIds:[],offline:false},
      storyboard:{shots:[{id:'original',index:0,kind:'ai_reference',status:'failed',duration:4,attempts:1,refAssetIds:[],
        providerState:'accepted',job:{threadId:'thread-Classic',runId:'Classic'}}],montages:[]}})
    await recoverShot(productionId,'original')
    classic=async()=>{const p=await getProject(productionId);return p?.stage==='review_shots'&&p}
    const edit=await confirm(local,{operation:'mute',versionId:base.id,shotId:base.shots[0].id})
    localJobs.push([local,edit.id])
    const edited=await waitFor(()=>finished(local,edit.id),'the local edit waited behind the provider')
    assert.equal(edited.status,'ready',JSON.stringify(edited))
    assert.equal(edited.actualCredits,0)
    assert.equal((await app.inject({url:edited.finalUrl,headers:{range:'bytes=0-15'}})).statusCode,206)
    assert.equal(version(first,slow.id).status,'working')
    assert.equal(version(second,queued.id).shots[0].status,'queued')
    assert.deepEqual(await history(),[{command:'generate-video',id:'First'},{command:'query-result',id:'First'}])

    await writeFile(release,'')
    for(const [box,id] of remote){
      const result=await waitFor(()=>finished(box,id),'the paid result did not complete after release')
      assert.equal(result.status,'ready',JSON.stringify(result))
    }
    const recovered=await waitFor(classic,'the classic production did not release its slot')
    assert.equal(recovered.storyboard.shots[0].status,'done')
    const commands=await history()
    assert.deepEqual(commands.filter(call=>call.id!=='Classic'),[
      {command:'generate-video',id:'First'},{command:'query-result',id:'First'},
      {command:'generate-video',id:'Second'},{command:'query-result',id:'Second'}])
    assert.deepEqual(commands.filter(call=>call.id==='Classic'),[{command:'query-result',id:'Classic'}])
    const {query}=await import('../server/src/xyq.ts')
    assert.equal((await query('thread-Timeout','Timeout',root,200)).status,'unknown')
  } finally {
    await writeFile(release,'')
    await Promise.allSettled([...remote,...localJobs].map(([box,id])=>waitFor(()=>finished(box,id),'fixture did not stop')))
    if(classic)await waitFor(classic,'classic recovery did not stop')
    await app.close()
    await rm(root,{recursive:true,force:true})
  }
})
