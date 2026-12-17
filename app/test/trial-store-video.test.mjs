import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp,rm,stat,writeFile,access,readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import Fastify from 'fastify'
import ffmpegStatic from 'ffmpeg-static'
import ffprobeStatic from 'ffprobe-static'

test('three confirmed local shots wait for two probe slots and assemble without ordering a video',async t=>{
  const ffmpegBin=process.env.FFMPEG_PATH || ffmpegStatic
  const ffprobeBin=process.env.FFPROBE_PATH || ffprobeStatic.path
  const tmp=await mkdtemp(join(tmpdir(),'trial-local-video-')), log=join(tmp,'cli-called'),cli=join(tmp,'fake-cli')
  const probe=join(tmp,'probe'), starts=join(tmp,'probe-starts'), release=join(tmp,'release-probes')
  const runner=process.env.NODE_TEST_CONTEXT
  process.env={...(runner?{NODE_TEST_CONTEXT:runner}:{}),HOME:tmp,PATH:'/usr/bin:/bin',STUDIO_DATA_DIR:join(tmp,'empty-data'),
    STUDIO_OFFLINE:'0',XYQ_CLI:cli,FFMPEG_PATH:ffmpegBin,FFPROBE_PATH:probe,
    QA_PROBE_STARTS:starts,QA_RELEASE_PROBES:release}
  const loopbackFetch=globalThis.fetch
  globalThis.fetch=async()=>{throw Error('HTTP egress is disabled in this fixture')}
  // Hold only the input-header probes after confirmation. Every probe still runs real FFprobe.
  await writeFile(probe,`#!/bin/sh
case " $* " in
  *" -show_streams "*)
    if [ -f "$QA_PROBE_STARTS" ]; then
      echo started >> "$QA_PROBE_STARTS"
      while [ ! -f "$QA_RELEASE_PROBES" ]; do sleep 0.02; done
    fi ;;
esac
exec ${JSON.stringify(ffprobeBin)} "$@"
`,{mode:0o700})
  await writeFile(cli,"#!/bin/sh\ntouch '"+log+"'\nexit 1\n",{mode:0o700})
  const {emptyContainer,save,mediaDir}=await import('../server/src/workflowStore.ts')
  const {registerTrial}=await import('../server/src/trialRoutes.ts')
  const app=Fastify()
  try{
    await registerTrial(app)
    const origin=await app.listen({host:'127.0.0.1',port:0})
    const b=emptyContainer('work','filmwork_local_fixture','local fixture')
    const media=mediaDir(b.scope,b.id), colors=['blue','red','lime']
    for(const color of colors){
      const file=join(media,color)
      execFileSync(ffmpegBin,['-nostdin','-hide_banner','-loglevel','error','-f','lavfi','-i','color=c='+color+':s=96x96:r=24',
        '-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t','1','-threads','1','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-f','mp4',file])
      b.assets.push({id:color,name:color+'.mp4',kind:'video',mime:'video/mp4',size:(await stat(file)).size})
    }
    save(b)
    const root=origin+'/api/trial/work/'+b.id
    async function post(action,payload) {
      const response=await loopbackFetch(root+'/'+action,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)})
      return {status:response.status,body:await response.json()}
    }
    const base={operation:'create',seconds:1,prompt:'保留蓝色原画面',ratio:'1:1',assetIds:['blue']}
    const info=await post('quote',{...base,roles:{blue:'reference'}})
    assert.equal(info.status,200);assert.equal(info.body.estimatedCredits,24)
    assert.equal(info.body.shots[0].localVideoId,undefined)
    const tooLong=await post('quote',{...base,seconds:8,roles:{blue:'local'}})
    assert.equal(tooLong.status,422)
    const mixed=await post('quote',{...base,seconds:2,roles:{blue:'local'},shots:[
      {prompt:'原片',seconds:1,assetIds:['blue']},{prompt:'独立生成',seconds:1,assetIds:[]}]})
    assert.equal(mixed.status,200)
    assert.deepEqual(mixed.body.shots.map(s=>s.providerSeconds),[0,4])
    assert.equal(mixed.body.estimatedCredits,24)
    const spec={...base,seconds:3,assetIds:colors,roles:{blue:'local_video',red:'local',lime:'local'},
      shots:colors.map(color=>({seconds:1,prompt:'原片 '+color,assetIds:[color]}))}
    const local=await post('quote',spec)
    assert.equal(local.status,200,JSON.stringify(local.body))
    const q=local.body
    assert.equal(q.shots[0].localVideoId,'blue');assert.equal(q.estimatedCredits,0)
    assert.deepEqual(q.shots.map(s=>s.sourceFrames),[24,24,24])
    await writeFile(starts,'')
    const probesStarted=async()=>(await readFile(starts,'utf8')).split('\n').filter(Boolean).length
    const started=await post('confirm',{quoteId:q.id,confirmed:true,maxCredits:0})
    assert.equal(started.status,200,JSON.stringify(started.body))
    try {
      for(let i=0;i<200 && await probesStarted()<2;i++)await delay(10)
      assert.equal(await probesStarted(),2,'two original files reached FFprobe while the third waits')
      const busy=await post('quote',spec)
      assert.equal(busy.status,429,JSON.stringify(busy.body))
    } finally { await writeFile(release,'') }
    let state
    for(let i=0;i<300;i++){
      state=await (await loopbackFetch(root)).json()
      if(['ready','failed','unknown'].includes(state.versions[0].status))break
      await delay(40)
    }
    const v=state.versions[0]
    assert.equal(v.status,'ready',JSON.stringify(v.shots.map(s=>[s.status,s.error])))
    assert.deepEqual(v.shots.map(s=>s.status),['ready','ready','ready'])
    assert.equal(await probesStarted(),3,'all three files were inspected after a slot was released')
    assert.equal(state.versions.length,1)
    assert.equal(state.ledger.length,1)
    assert.equal(state.ledger[0].actualCredits,0)
    const clip=await loopbackFetch(origin+v.finalUrl);assert.equal(clip.status,200)
    const download=join(tmp,'download.mp4')
    await writeFile(download,Buffer.from(await clip.arrayBuffer()))
    const format=JSON.parse(execFileSync(ffprobeBin,['-v','error','-show_entries','stream=codec_name,nb_frames','-of','json',download]))
    assert.deepEqual(format.streams.map(s=>s.codec_name),['h264','aac'])
    assert.equal(Number(format.streams[0].nb_frames),72)
    const pixels=execFileSync(ffmpegBin,['-nostdin','-hide_banner','-loglevel','error','-i',download,'-vf','scale=1:1',
      '-pix_fmt','rgb24','-f','rawvideo','pipe:1'])
    assert.equal(pixels.length,72*3)
    for(const [shot,channel] of [2,0,1].entries()){
      const rgb=pixels.subarray(shot*24*3,shot*24*3+3)
      assert.ok(rgb[channel]>180 && [...rgb].every((value,i)=>i===channel||value<60))
    }
    const path=join(media,'blue')
    const original=await readFile(path)
    await writeFile(path,'damaged video')
    for(let i=0;i<2;i++)assert.equal((await post('quote',spec)).status,422)
    await writeFile(path,original)
    assert.equal((await post('quote',spec)).status,200,'failed probes released both slots')
    await assert.rejects(access(log),{code:'ENOENT'})
    t.diagnostic('1 confirm, 3 ready local shots, 72 output frames, 0 provider commands')
  }finally{await app.close();await rm(tmp,{force:true,recursive:true})}
})
