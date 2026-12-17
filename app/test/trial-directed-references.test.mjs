import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import Fastify from 'fastify'
import sharp from 'sharp'
import ffmpeg from 'ffmpeg-static'

const digest = bytes => createHash('sha256').update(bytes).digest('hex')
async function waitFor(check) {
  for (let i=0;i<500;i++) {
    const value=await check()
    if(value) return value
    await delay(20)
  }
  assert.fail('等待本地测试状态超时')
}

test('分镜图确认、恢复及视频输入均属于同一报价；旧客户端仍可使用', async () => {
  const root=await mkdtemp(join(tmpdir(),'directed-refs-')), calls=join(root,'video.jsonl')
  const cli=join(root,'recorder.cjs')
  // This local recorder hashes the exact bytes sent to video and rejects before any rendering.
  await writeFile(calls,'')
  await writeFile(cli,'#!'+process.execPath+'\n'+`
const fs=require('node:fs'), crypto=require('node:crypto'), args=process.argv.slice(2);
const images=args.flatMap((a,i)=>a==='--image'?[crypto.createHash('sha256').update(fs.readFileSync(args[i+1])).digest('hex')]:[]);
fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify({images,first:args.includes('--generate-type'),prompt:args[args.indexOf('--prompt')+1]})+'\\n');
console.log('请求返回失败: ret=3')
`,{mode:0o700})
  Object.assign(process.env,{STUDIO_DATA_DIR:join(root,'data'),STUDIO_OFFLINE:'0',WORKFLOW_STUB:'0',
    XYQ_CLI:cli,XYQ_ACCESS_KEY:'fake-test-credential-1'})
  delete process.env.OPENAI_API_KEY
  delete process.env.STUDIO_OPERATOR_CONFIG
  const store=await import('../server/src/workflowStore.ts')
  const {registerTrial}=await import('../server/src/trialRoutes.ts')
  const {transaction,persist,folder,shotFolder,mayShareTrialShot}=await import('../server/src/trialStore.ts')
  const {buildQuote}=await import('../server/src/trialQuote.ts')
  const app=Fastify(), box=store.emptyContainer('work','filmwork_localfixture','本地夹具')
  const other=store.emptyContainer('work','filmwork_otherfixture','其他夹具')
  const dir=store.mediaDir('work',box.id)
  for(const [id,color] of [['open','blue'],['actor','red']]) {
    let paint=sharp({create:{width:320,height:320,channels:3,background:color}})
    if(id==='open')paint=paint.composite([{input:await sharp({create:{width:320,height:24,channels:3,background:'yellow'}}).png().toBuffer(),top:0,left:0}])
    const png=await paint.png().toBuffer()
    await writeFile(join(dir,id),png)
    box.assets.push({id,kind:'image',mime:'image/png',name:id+'.png',size:png.length})
  }
  await writeFile(join(dir,'clip'),'fixture: quote selection only')
  box.assets.push({id:'clip',kind:'video',mime:'video/mp4',name:'clip.mp4',size:29})
  store.save(box);store.save(other)
  let enter,release
  const entered=new Promise(resolve=>enter=resolve), blocked=new Promise(resolve=>release=resolve)
  let enterSuperseded,releaseSuperseded
  const startedReplacement=new Promise(resolve=>enterSuperseded=resolve)
  const holdReplacement=new Promise(resolve=>releaseSuperseded=resolve)
  const stopCases = new Map()
  let enterGrade,releaseGrade,gradeUsed=false
  const gradingStarted=new Promise(r=>enterGrade=r), gradingHeld=new Promise(r=>releaseGrade=r)
  function pauseNext(name) {
    let entered,release
    const start = new Promise(r => entered=r), wait = new Promise(r => release=r)
    const gate={entered,release,start,wait,used:false}
    stopCases.set(name,gate)
    return gate
  }
  const drawn=[], inspected=[]
  let unavailable=true
  let failOnce=true
  await registerTrial(app,async opts=>{
    drawn.push({prompt:opts.prompt,refs:await Promise.all(opts.refs.map(async path=>digest(await readFile(path)))),
      firstAnchor:opts.firstAnchor,previousFrame:opts.previousFrame,castFrames:opts.castFrames})
    for (const [name,gate] of stopCases) {
      if (opts.prompt.includes(name) && !gate.used) {gate.used=true;gate.entered();await gate.wait}
    }
    if(drawn.length===1){enter();await blocked}
    if(opts.prompt.includes('进行中替换方案')){enterSuperseded();await holdReplacement}
    if(opts.prompt.includes('此镜的动作、情绪与承接：尾镜')&&failOnce){failOnce=false;throw Error('本地模拟服务故障')}
    const background=opts.prompt.includes('只修正以下问题')?'purple':'green'
    await sharp({create:{width:320,height:320,channels:3,background}}).jpeg().toFile(opts.out)
  },async opts=>{
    const bytes=await readFile(opts.image),means=(await sharp(bytes).stats()).channels.map(c=>c.mean)
    const item={...opts,digest:digest(bytes)}
    inspected.push(item)
    if(opts.prompt.includes('审查时暂停')&&!gradeUsed){gradeUsed=true;enterGrade();await gradingHeld}
    if(opts.prompt.includes('审图服务中断')&&unavailable){unavailable=false;throw Error('local service unavailable')}
    if(opts.prompt.includes('演示模式检查')&&process.env.STUDIO_OFFLINE==='1')return {verdict:'offline',reason:'本地示意，尚未看图'}
    if(opts.prompt.includes('固定首帧颜色冲突') || opts.prompt.includes('重画后仍有冲突') ||
      ((opts.prompt.includes('更正一次')||opts.prompt.includes('审查时暂停')) && means[1]>means[0])){
      return {verdict:'revise',reason:'手套颜色偏绿',correction:'更正手套为紫色'}
    }
    return {verdict:'pass',reason:'本地检查替身已收到当前图和参照图',shootingNote:'本镜徐徐靠近主角。'}
  })
  const base='/api/trial/work/'+box.id
  const call=async(path,body)=>{const r=await app.inject({method:body?'POST':'GET',url:base+path,payload:body});return {status:r.statusCode,data:r.json()}}
  const state=async()=> (await call('')).data
  const status=async name=>{const q=(await state()).quote;return q?.directorReview?.status===name?q:false}
  const demand={prompt:'同一人物找回旧物',directorMessage:'由犹豫到决定。',ratio:'16:9',directorReview:true,
    assetIds:['open','actor'],roles:{open:'first_frame',actor:'character'},shots:[
    {prompt:'进门',seconds:1,assetIds:['open']},{prompt:'观察',seconds:1,assetIds:['actor']},{prompt:'尾镜',seconds:1,assetIds:[]}]}
  const confirm=(id,approval)=>call('/confirm',{confirmed:true,quoteId:id,maxCredits:72,...(approval?{approvedReferenceQuoteId:approval}:{})})
  try {
    const q=(await call('/quote',demand)).data
    assert.equal(q.directorReview.status,'pending')
    assert.equal(q.directorMessage,demand.directorMessage)
    assert.equal((await confirm(q.id,q.id)).status,409)
    assert.equal((await call('/references',{quoteId:q.id})).data.directorReview.status,'drawing')
    await entered
    assert.equal((await call('/references',{quoteId:q.id})).data.directorReview.status,'drawing')
    assert.equal(drawn.length,1)
    release()
    const partial=await waitFor(()=>status('failed'))
    assert.equal(partial.directorReview.images.length,2)
    assert.match(partial.directorReview.error,/保留/)
    await call('/references',{quoteId:q.id})
    const ready=await waitFor(()=>status('ready'))
    assert.equal(drawn.length,3)
    assert.equal(drawn[0].refs.length,1) // uploaded actor maintained alongside exact board anchors
    assert.equal(drawn[0].firstAnchor,drawn[0].previousFrame)
    assert.notEqual(drawn[2].firstAnchor,drawn[2].previousFrame)
    assert.deepEqual(drawn[2].castFrames.map(frame=>frame.shot),[1,2])
    assert.ok(ready.directorReview.checks.every(c=>c.verdict==='pass'&&!c.redrawn))
    assert.doesNotMatch(drawn[0].prompt,/由犹豫到决定/)
    assert.equal((await state()).versions.length,0)
    const approved=[]
    for(const item of ready.directorReview.images){
      const media=await app.inject({method:'GET',url:item.url})
      assert.equal(media.statusCode,200)
      assert.equal(media.headers['content-type'],'image/jpeg')
      approved.push(digest(media.rawPayload))
      assert.equal((await app.inject({method:'GET',url:item.url.replace(box.id,other.id)})).statusCode,404)
    }
    const opener=await app.inject({method:'GET',url:ready.directorReview.images[0].url})
    const {width,height}=await sharp(opener.rawPayload).metadata()
    // Full-bleed cover framing: sides must carry actual blue photo pixels, never #303030 gray letterbox bars.
    const edge=await sharp(opener.rawPayload).extract({top:Math.floor(height/2),left:3,width:1,height:1}).raw().toBuffer()
    assert.ok(edge[2]>edge[0]+100 && edge[2]>edge[1]+100, 'first_frame must cover full canvas without gray letterbox bars')
    const directorReply='换一句话解释同一份分镜。'
    const second=(await call('/quote',{...demand,directorMessage:directorReply})).data
    assert.notEqual(second.id,q.id)
    assert.equal((await confirm(second.id,q.id)).status,409)
    await call('/references',{quoteId:second.id})
    const approvedAgain=await waitFor(()=>status('ready'))
    assert.equal(drawn.length,3) // new quote IDs, unchanged frame inputs
    assert.equal((await confirm(second.id)).status,409)
    assert.equal((await confirm(second.id,q.id)).status,409)
    assert.equal((await confirm(second.id,second.id)).status,200)
    assert.equal((await confirm(second.id,second.id)).data.versions.length,1)
    assert.equal((await state()).versions[0].directorMessage,directorReply)
    assert.deepEqual((await state()).versions[0].reviewedImages,approvedAgain.directorReview.images)
    await waitFor(async()=> (await state()).versions[0].status==='failed')
    const lines=(await readFile(calls,'utf8')).trim().split('\n').map(s=>JSON.parse(s))
    assert.equal(lines.length,3)
    const byWord=word=>lines.find(row=>row.prompt.startsWith(word))
    assert.deepEqual(byWord('进门').images,[approved[0]])
    assert.equal(byWord('进门').first,true)
    assert.match(byWord('进门').prompt,/本镜徐徐靠近主角/)
    assert.equal(byWord('观察').images[0],approved[1])
    assert.equal(byWord('观察').images.length,2)
    assert.deepEqual(byWord('尾镜').images,[approved[2]])
    assert.equal((await app.inject({method:'GET',url:approvedAgain.directorReview.images[0].url})).statusCode,200)

    // Only the changed/inserted AI shot needs a new board. Local edits and original clips do not.
    await transaction('work',box.id,(rec,owner)=>{
      const base=structuredClone(rec.state.versions[0])
      base.status='ready';base.shots.forEach(s=>s.status='ready')
      const isolated={...rec,state:{...rec.state,versions:[base]}}
      const target={versionId:base.id,shotId:base.shots[0].id,assetIds:[],prompt:'只改动作',directorReview:true}
      assert.equal(buildQuote(isolated,owner,{...target,operation:'reroll'}).directorReview.status,'pending')
      assert.equal(buildQuote(isolated,owner,{...target,operation:'insert',seconds:2}).directorReview.status,'pending')
      assert.equal(buildQuote(isolated,owner,{...target,operation:'caption',caption:'再见'}).directorReview,undefined)
      assert.equal(buildQuote(isolated,owner,{directorReview:true,prompt:'原片',assetIds:['clip'],roles:{clip:'local'},
        shots:[{prompt:'展示',seconds:1,assetIds:['clip']}]}).directorReview,undefined)
    })
    const changed=(await call('/quote',{...demand,shots:demand.shots.map((s,i)=>i===2?{...s,prompt:'另一个结尾'}:s)})).data
    await call('/references',{quoteId:changed.id})
    await waitFor(()=>status('ready'))
    assert.equal(drawn.length,4)
    await transaction('work',box.id,rec=>{
      rec.state.quote.directorReview.status='drawing';rec.pending.drawingEpoch='old-process';persist(rec)
    })
    assert.equal((await state()).quote.directorReview.status,'failed')
    await call('/references',{quoteId:changed.id})
    await waitFor(()=>status('ready'));assert.equal(drawn.length,4)
    const superseded=(await call('/quote',{...demand,prompt:'进行中替换方案'})).data
    await call('/references',{quoteId:superseded.id})
    await startedReplacement
    const newest=(await call('/quote',demand)).data
    await call('/references',{quoteId:newest.id})
    releaseSuperseded()
    const restored=await waitFor(()=>status('ready'))
    assert.equal(restored.id,newest.id)
    assert.equal(drawn.filter(s=>s.prompt.includes('进行中替换方案')).length,1)
    assert.equal((await confirm(newest.id,superseded.id)).status,409)
    for (const rapidResume of [false,true]) {
      const brief=rapidResume?'停止后立即续又停':'等当镜返回再续画'
      const gate=pauseNext(brief)
      const current=(await call('/quote',{...demand,prompt:brief})).data
      const action={quoteId:current.id}
      assert.equal((await call('/references/stop',action)).status,409) // no work yet
      await call('/references',action)
      await gate.start
      const stopped=(await call('/references/stop',action)).data.directorReview
      assert.equal(stopped.status,'paused')
      assert.equal(stopped.finishingCurrent,true)
      assert.equal((await call('/references/stop',action)).data.directorReview.status,'paused')
      if (rapidResume) {
        await call('/references',action)
        await call('/references/stop',action) // cancel queued continuation while the previous request finishes
      }
      gate.release()
      await waitFor(async()=>{
        const review=(await state()).quote.directorReview
        return review.status==='paused' && !review.finishingCurrent && review.images.length===2
      })
      assert.equal(drawn.filter(item=>item.prompt.includes(brief)).length,1)
      assert.equal((await confirm(current.id,current.id)).status,409)
      await call('/references',action)
      await waitFor(()=>status('ready'))
      assert.equal(drawn.filter(item=>item.prompt.includes(brief)).length,2)
    }
    const drawCount=drawn.length
    const restyled=(await call('/quote',{...demand,templateId:'mood'})).data
    await call('/references',{quoteId:restyled.id})
    await waitFor(()=>status('ready'))
    assert.equal(drawn.length,drawCount+2) // the explicit original first frame needs no paid restyle
    assert.match(drawn.at(-1).prompt,/情绪氛围片/)
    const oldPending=(await call('/quote',{prompt:'升级前已有的分镜',seconds:2,assetIds:[]})).data
    assert.equal(oldPending.directorReview,undefined)
    const upgraded=await call('/references',{quoteId:oldPending.id})
    assert.equal(upgraded.data.id,oldPending.id)
    assert.equal(upgraded.data.directorReview.status,'drawing')
    await waitFor(()=>status('ready'))
    assert.equal((await confirm(oldPending.id)).status,409)
    assert.equal((await confirm(oldPending.id,oldPending.id)).status,200)
    await waitFor(async()=>(await state()).versions.at(-1)?.status==='failed')

    const customQuote=async(prompt,extra={})=>(await call('/quote',{prompt,seconds:2,assetIds:[],directorReview:true,...extra})).data
    const start=q=>call('/references',{quoteId:q.id})
    const corrected=await customQuote('更正一次')
    await start(corrected)
    const fixed=await waitFor(()=>status('ready'))
    assert.equal(fixed.directorReview.checks[0].redrawn,true)
    const checks=inspected.filter(i=>i.prompt.includes('更正一次'))
    assert.equal(checks.length,2)
    assert.notEqual(checks[0].digest,checks[1].digest)
    const finalImage=await app.inject({method:'GET',url:fixed.directorReview.images[0].url})
    assert.equal(digest(finalImage.rawPayload),checks[1].digest)
    assert.equal((await app.inject({method:'GET',url:fixed.directorReview.images[0].url.replace(/v=.*/, 'v='+ '0'.repeat(64))})).statusCode,404)
    // Simulate a board persisted by the previous release, which considered a drawn image ready.
    await transaction('work',box.id,rec=>{
      delete rec.state.quote.directorReview.checks
      delete rec.pending.referenceProofs;delete rec.pending.referenceBases
      persist(rec)
    })
    assert.equal((await state()).quote.directorReview.status,'pending')
    assert.equal((await confirm(fixed.id,fixed.id)).status,409)
    const beforeUpgrade=drawn.length
    await start(fixed)
    await waitFor(()=>status('ready'))
    assert.equal(drawn.length,beforeUpgrade) // the old board was reviewed in place
    for(const prompt of ['固定首帧颜色冲突','重画后仍有冲突']){
      const before=drawn.length
      const q=await customQuote(prompt,prompt.includes('首帧')?{assetIds:['open'],roles:{open:'first_frame'}}:{})
      await start(q)
      const stopped=await waitFor(()=>status('blocked'))
      assert.equal(stopped.directorReview.checks[0].verdict,'blocked')
      assert.equal(stopped.directorReview.checks[0].redrawn,!prompt.includes('首帧'))
      assert.equal(drawn.length-before,prompt.includes('首帧')?0:2)
      const observed=inspected.length
      assert.equal((await confirm(q.id,q.id)).status,409)
      assert.equal((await start(q)).data.directorReview.status,'blocked')
      assert.equal(inspected.length,observed)
    }
    const pausing=await customQuote('审查时暂停')
    await start(pausing)
    await gradingStarted
    assert.equal((await state()).quote.directorReview.progress.stage,'reviewing')
    const paused=await call('/references/stop',{quoteId:pausing.id})
    assert.equal(paused.data.directorReview.finishingCurrent,true)
    releaseGrade()
    await waitFor(async()=>{const b=(await state()).quote.directorReview;return b.status==='paused'&&!b.finishingCurrent})
    assert.equal(drawn.filter(f=>f.prompt.includes('审查时暂停')).length,1)
    await start(pausing)
    assert.equal((await waitFor(()=>status('ready'))).directorReview.checks[0].redrawn,true)
    assert.equal(inspected.filter(i=>i.prompt.includes('审查时暂停')).length,2)
    const outage=await customQuote('审图服务中断')
    const beforeOutage=drawn.length
    await start(outage)
    assert.equal((await waitFor(()=>status('failed'))).directorReview.images.length,1)
    await start(outage)
    await waitFor(()=>status('ready'))
    assert.equal(drawn.length,beforeOutage+1)
    process.env.STUDIO_OFFLINE='1'
    const offline=await customQuote('演示模式检查')
    await start(offline)
    const demo=await waitFor(()=>status('ready'))
    assert.equal(demo.directorReview.checks[0].verdict,'offline')
    process.env.STUDIO_OFFLINE='0'
    assert.equal((await confirm(offline.id,offline.id)).status,409)
    assert.equal((await state()).quote.directorReview.status,'pending')
    const beforeLive=drawn.length
    await start(offline)
    const live=await waitFor(()=>status('ready'))
    assert.equal(live.directorReview.checks[0].verdict,'pass')
    assert.equal(drawn.length,beforeLive+1) // offline stand-ins never become live candidates


    process.env.STUDIO_OFFLINE='1'
    const lateGate=pauseNext('离线绘制回来得晚')
    const switching=await customQuote('离线绘制回来得晚')
    await start(switching);await lateGate.start
    await call('/references/stop',{quoteId:switching.id})
    process.env.STUDIO_OFFLINE='0'
    await start(switching)
    lateGate.release()
    assert.equal((await waitFor(()=>status('ready'))).directorReview.checks[0].verdict,'pass')
    assert.equal(drawn.filter(d=>d.prompt.includes('离线绘制回来得晚')).length,2)

    const old=(await call('/quote',{prompt:'旧客户端',seconds:2,assetIds:[]})).data
    assert.equal(old.directorReview,undefined)
    const existingClient=await confirm(old.id)
    assert.equal(existingClient.status,200)
    assert.equal(existingClient.data.versions.at(-1).reviewedImages,undefined)
    await waitFor(async()=>(await state()).versions.at(-1)?.status==='failed')
    // A revision looks both ways around the actual cut. An earlier cast member remains available
    // after a different character has occupied the preceding shot.
    const versionId='version_parentfixture'
    await transaction('work',box.id,async rec=>{
      const known=rec.state.versions[0]
      const knownJob=rec.jobs[known.id]
      const oldFiles=Object.values(knownJob.referenceFiles)
      const shots=['empty','actorA','actorB','replace','after'].map((id,index)=>({
        id,prompt:['空镜','演员甲','演员乙','演员甲返回','演员乙离开'][index],
        seconds:1,timelineFrames:24,assetIds:[],roles:{},status:'ready'}))
      const v={...structuredClone(known),id:versionId,shots,status:'ready',parentId:undefined,operation:'create'}
      const review={status:'ready',images:shots.map(shot=>({shotId:shot.id,url:'/test/'+shot.id}))}
      rec.state.versions.push(v)
      rec.jobs[v.id]={...structuredClone(knownJob),quote:{...knownJob.quote,shots,directorReview:review},
        referenceProofs:undefined,referenceFiles:Object.fromEntries(shots.map((shot,i)=>[shot.id,oldFiles[i%oldFiles.length]]))}
      for(const shot of shots){
        const dest=shotFolder('work',box.id,v.id,shot.id)
        await mkdir(dest,{recursive:true})
        await sharp({create:{width:64,height:64,channels:3,background:'red'}}).jpeg().toFile(join(dest,'poster.jpg'))
        if(shot.id==='actorB')execFileSync(process.env.FFMPEG_PATH || ffmpeg || 'ffmpeg',['-nostdin','-loglevel','error','-f','lavfi','-i','color=c=blue:s=64x64:r=24:d=1',
          '-c:v','libx264','-pix_fmt','yuv420p',join(dest,'clip.mp4')])
      }
      persist(rec)
      return v
    })
    async function revise(prompt){
      const response=await call('/quote',{operation:'reroll',versionId,shotId:'replace',prompt,assetIds:[],directorReview:true})
      assert.equal(response.status,200)
      await start(response.data);await waitFor(()=>status('ready'))
      return inspected.findLast(i=>i.prompt.includes(prompt))
    }
    let revision=await revise('复核父版各镜')
    assert.equal(revision.fixedFirstFrame,false)
    assert.equal(revision.originalReference,join(shotFolder('work',box.id,versionId,'replace'),'poster.jpg'))
    assert.equal(revision.nextFrame,join(shotFolder('work',box.id,versionId,'after'),'poster.jpg'))
    let means=(await sharp(revision.previousFrame).stats()).channels.map(c=>c.mean)
    assert.ok(means[2]>means[0]+100) // last blue frame, not the red poster
    assert.deepEqual(revision.castFrames.map(f=>f.shot),[1,2,3])
    await transaction('work',box.id,rec=>{
      const parent=rec.state.versions.find(v=>v.id===versionId)
      for(const id of ['actorB','after','replace']){
        const s=parent.shots.find(s=>s.id===id);s.localVideoId='clip';s.roles={clip:'local'}
      }
      const original=parent.shots.find(s=>s.id==='replace')
      const descendant={...parent,id:'partial',operation:'reroll',parentId:versionId,shots:[{...original,localVideoId:undefined,roles:{}}]}
      rec.jobs.partial={...rec.jobs[versionId],quote:{...rec.jobs[versionId].quote,operation:'reroll',affectedShotIds:['replace'],range:{start:0.25,end:0.5}}}
      assert.equal(mayShareTrialShot(rec,descendant,descendant.shots[0]),false)
      delete rec.jobs.partial
      persist(rec)
    })
    revision=await revise('仅文字承接本地邻镜')
    assert.equal(revision.originalReference,undefined)
    assert.equal(revision.previousFrame,undefined)
    assert.equal(revision.nextFrame,undefined)
    assert.deepEqual(revision.castFrames.map(f=>f.shot),[1,2])
    assert.match(revision.prompt,/没有提供上一镜的画面/)
    assert.match(revision.prompt,/没有提供下一镜的画面/)

    const {hasReferenceWork}=await import('../server/src/trialReferences.ts')
    await waitFor(()=>!hasReferenceWork('work',box.id))
    const cache=join(folder('work',box.id),'director-frames')
    await Promise.all(Array.from({length:140},(_,i)=>writeFile(join(cache,digest('old review '+i)+'.review.json'),'{}')))
    const limit=await customQuote('重画后仍有冲突，清理过期的检查记录')
    await start(limit);await waitFor(()=>status('blocked'))
    await waitFor(()=>!hasReferenceWork('work',box.id))
    const jsonCount=(await readdir(cache)).filter(n=>n.endsWith('.review.json')).length
    assert.ok(jsonCount<=130) // latest 128 spare receipts plus the two for the current blocked shot
    // The provider-bound copy is made from the bytes actually approved. A replacement in the
    // cache after confirmation cannot slip through, even under the same file name.
    const {videoReference,referenceFile}=await import('../server/src/trialReferences.ts')
    await transaction('work',box.id,async rec=>{
      const job=rec.jobs[rec.state.versions[0].id], shot=job.quote.shots[0]
      assert.ok(job.referenceProofs[shot.id].digest)
      const out=await videoReference('work',box.id,shot.id,job,root)
      const file=referenceFile('work',box.id,job.referenceFiles[shot.id])
      const bytes=await readFile(file)
      assert.equal(digest(await readFile(out)),digest(bytes))
      await writeFile(file,Buffer.from('isolated mutation'))
      await assert.rejects(videoReference('work',box.id,shot.id,job,root),/变化/)
      assert.equal(digest(await readFile(out)),digest(bytes))
      await writeFile(file,bytes)
    })
  } finally {
    release();releaseSuperseded();releaseGrade()
    for (const gate of stopCases.values()) gate.release()
    await app.close()
    await rm(root,{recursive:true,force:true})
  }
})
