import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { access, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Fastify from 'fastify'
import multipart from '@fastify/multipart'
import ffmpegStatic from 'ffmpeg-static'
import ffprobeStatic from 'ffprobe-static'
import sharp from 'sharp'

const ffmpegBin = process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg'
const ffprobeBin = process.env.FFPROBE_PATH || ffprobeStatic.path || 'ffprobe'

function ff(args) {
  return execFileSync(ffmpegBin,['-nostdin','-hide_banner','-loglevel','error','-filter_threads','1','-filter_complex_threads','1',...args])
}
function makeOriginal(path) {
  ff(['-f','lavfi','-i','color=c=red:s=144x80:r=24:d=6',
    '-f','lavfi','-i',"aevalsrc=exprs='0.15*sin(2*PI*t*if(lt(t,3),440,880))':s=48000:d=6",
    '-vf',"drawbox=x=0:y=0:w=iw:h=ih:c=blue:t=fill:enable='gte(n,72)'",
    '-c:v','libx264','-threads:v','1','-pix_fmt','yuv420p','-c:a','aac','-movflags','+faststart',path])
}
async function upload(app,path,name,mime,bytes) {
  const marker='trialFixtureBoundary42'
  const form=Buffer.concat([
    Buffer.from('--'+marker+'\r\nContent-Disposition: form-data; name="file"; filename="'+name+'"\r\nContent-Type: '+mime+'\r\n\r\n'),
    bytes,Buffer.from('\r\n--'+marker+'--\r\n'),
  ])
  const res=await app.inject({url:path+'/assets',method:'POST',headers:{'content-type':'multipart/form-data; boundary='+marker},payload:form})
  assert.equal(res.statusCode,200,res.body)
  return res.json().assets[0]
}
const decoded=new Map()
function primaryColor(path,frame) {
  if (!decoded.has(path)) {
    // Index a single, continuous decode. A filter's local n can reset on a colour-space change.
    decoded.set(path,ff(['-i',path,'-map','0:v:0','-vf','scale=1:1','-fps_mode','passthrough',
      '-threads:v','1','-pix_fmt','rgb24','-c:v','rawvideo','-f','rawvideo','pipe:1']))
  }
  const bytes=decoded.get(path),pixel=bytes.subarray(frame*3,frame*3+3)
  assert.equal(pixel.length,3,'decoded '+(bytes.length/3)+' pictures, missing ordinal '+frame)
  let channel=0
  for(let i=1;i<3;i++) if(pixel[i]>pixel[channel])channel=i
  assert.ok(pixel[channel]>165 && [0,1,2].filter(i=>i!==channel).every(i=>pixel[i]<75))
  return ['red','green','blue'][channel]
}
function tones(path,second) {
  const samples=ff(['-ss',String(second),'-i',path,'-t','0.4','-map','0:a:0','-ar','48000','-ac','1','-f','s16le','pipe:1'])
  const n=samples.length/2
  assert.equal(n,19200)
  function strength(hz) {
    let x=0,y=0
    for(let i=0;i<n;i++){const a=2*Math.PI*hz*i/48000,v=samples.readInt16LE(i*2);x+=v*Math.cos(a);y+=v*Math.sin(a)}
    return Math.hypot(x,y)/n
  }
  return [strength(440),strength(880)]
}
function layout(path,frames) {
  const {streams}=JSON.parse(execFileSync(ffprobeBin,['-v','error','-show_streams','-of','json',path],{encoding:'utf8'}))
  const video=streams.find(s=>s.codec_type==='video'),audio=streams.find(s=>s.codec_type==='audio')
  assert.equal(video.avg_frame_rate,'24/1'); assert.equal(Number(video.nb_frames),frames);assert.equal(video.start_pts,0)
  assert.equal(audio.sample_rate,'48000');assert.equal(audio.start_pts,0);assert.equal(Number(audio.duration_ts),frames*2000)
}

test('explicit project original stays local and mixes with an offline generated shot on the same 24 fps timeline',async()=>{
  const temp=await mkdtemp(join(tmpdir(),'trial-original-'))
  const app=Fastify(), originalFetch=globalThis.fetch
  let networkAttempts=0
  globalThis.fetch=async input=>{
    if (String(input)==='data:,') return new Response('')
    networkAttempts++
    throw new Error('This in-process media test disallows outbound HTTP')
  }
  try {
    const calls=join(temp,'cli-log'),cli=join(temp,'forbid-cli.cjs')
    await writeFile(calls,'')
    await writeFile(cli,"#!/usr/bin/env node\nrequire('node:fs').appendFileSync(require('node:path').join(__dirname,'cli-log'),process.argv.slice(2).join(' ')+'\\n');process.exit(9)\n",{mode:0o700})
    Object.assign(process.env,{STUDIO_DATA_DIR:join(temp,'data'),STUDIO_OFFLINE:'0',WORKFLOW_STUB:'0',
      XYQ_ACCESS_KEY:'fake-test-credential-1',XYQ_CLI:cli,FFMPEG_PATH:ffmpegBin,FFPROBE_PATH:ffprobeBin})
    delete process.env.STUDIO_OPERATOR_CONFIG
    delete process.env.OPENAI_API_KEY
    const [{registerWorkflow},store,worker,{buildQuote}]=await Promise.all([
      import('../server/src/workflow.ts'),import('../server/src/workflowStore.ts'),
      import('../server/src/trialWorker.ts'),import('../server/src/trialQuote.ts'),
    ])
    await app.register(multipart)
    await registerWorkflow(app)
    const create=async(scope,title)=>{
      const res=await app.inject({url:'/api/workflow/'+scope,method:'POST',payload:{title}})
      assert.equal(res.statusCode,200,res.body)
      return res.json()
    }
    const owner=await create('projects','本地原片混排'), foreign=await create('projects','其他项目')
    const original=join(temp,'two-colors.mp4')
    makeOriginal(original)
    const ownerApi='/api/workflow/projects/'+owner.id
    const video=await upload(app,ownerApi,'red-blue.mp4','video/mp4',await readFile(original))
    const image=await upload(app,ownerApi,'green.png','image/png',await sharp({
      create:{width:64,height:36,channels:3,background:'#00ff00'},
    }).png().toBuffer())
    const path=store.containerDir('projects',owner.id)
    const versionId='mixed-confirmed'
    const version=join(path,'trial','versions',versionId)
    const box=store.getContainer('projects',owner.id)
    const record={state:{scope:'projects',ownerId:owner.id,revision:0,versions:[]}}
    const spec={operation:'create',seconds:8,ratio:'16:9',prompt:'先播自己拍的原片，再接绿色镜头',
      assetIds:[video.id,image.id],roles:{[video.id]:'local',[image.id]:'reference'},
      shots:[{prompt:'使用六秒原片和原声',assetIds:[video.id],seconds:6},{prompt:'绿色静物',assetIds:[image.id],seconds:2}]}
    const quote=buildQuote(record,box,spec)
    const [local,generated]=quote.shots
    assert.equal(local.localVideoId,video.id);assert.equal(local.providerSeconds,0)
    assert.equal(generated.providerSeconds,4)
    assert.equal(quote.estimatedCredits,24,'only the generated shot contributes to the estimated cost')
    assert.equal(buildQuote(record,box,{...spec,seconds:6,assetIds:[video.id],roles:{[video.id]:'local'},shots:[spec.shots[0]]}).estimatedCredits,0)
    await worker.validateTrialLocalVideos('projects',owner.id,quote.shots)
    assert.equal(local.sourceFrames,144,'the preflight reports the original video frame budget')
    await assert.rejects(worker.validateTrialLocalVideos('projects',owner.id,[{...local,seconds:7,timelineFrames:168}]))
    await assert.rejects(worker.validateTrialLocalVideos('projects',foreign.id,[local]))
    await assert.rejects(worker.validateTrialLocalVideos('work',owner.id,[local]))
    await assert.rejects(worker.validateTrialLocalVideos('projects',owner.id,[{...local,
      localVideoId:image.id,assetIds:[image.id],roles:{[image.id]:'local'}}]))
    await assert.rejects(access(version),e=>e.code==='ENOENT')
    const versions=await readdir(join(path,'trial','versions')).catch(e=>{if(e.code==='ENOENT')return [];throw e})
    assert.deepEqual(versions,[])
    assert.deepEqual(store.getContainer('projects',owner.id).runs,[])
    assert.equal(await readFile(calls,'utf8'),'')
    const task=(shot,offline)=>({scope:'projects',ownerId:owner.id,versionId,operation:'create',shot,offline,ratio:quote.ratio,
      media:store.selectedAssets(box,shot.assetIds),outDir:join(version,'shots',shot.id),onStage:async stage=>{
        assert.notEqual(stage,'submitting','local original and offline generation never submit to a supplier')
      }})
    const rawJob=task(local,false),offlineJob=task(generated,true)
    await worker.executeTrialShot(rawJob)
    const raw=join(rawJob.outDir,'source.mp4'),rendered=join(rawJob.outDir,'clip.mp4')
    assert.equal(primaryColor(raw,0),'red');assert.equal(primaryColor(raw,143),'blue')
    layout(rendered,144)
    assert.equal(primaryColor(rendered,71),'red');assert.equal(primaryColor(rendered,72),'blue')
    const poster=await sharp(join(rawJob.outDir,'poster.jpg')).resize(1,1).removeAlpha().raw().toBuffer()
    assert.ok(poster[0]>165 && poster[1]<75 && poster[2]<75)
    assert.equal(await readFile(calls,'utf8'),'','real execution mode took the explicitly local path')
    await worker.executeTrialShot(offlineJob)
    const synthetic=join(offlineJob.outDir,'clip.mp4')
    layout(synthetic,48)
    await worker.assembleTrialVersion({clips:[rendered,synthetic],outDir:version,ratio:quote.ratio})
    const final=join(version,'final.mp4')
    layout(final,192)
    for(const [frame,color] of [[0,'red'],[71,'red'],[72,'blue'],[143,'blue'],[144,'green'],[191,'green']])
      assert.equal(primaryColor(final,frame),color)
    assert.equal(decoded.get(final).length/3,192,'all 192 frames decoded continuously')
    const [a440,a880]=tones(final,1),[b440,b880]=tones(final,4),[c440,c880]=tones(final,7)
    assert.ok(a440>300 && a440>40*a880,'first three seconds retain 440 Hz')
    assert.ok(b880>300 && b880>40*b440,'next three seconds retain 880 Hz')
    assert.ok(c440<2 && c880<2,'generated tail contains neither original tone')
    assert.equal(await readFile(calls,'utf8'),'')
    assert.equal(networkAttempts,0,'no language, media or generation HTTP request')
  } finally { globalThis.fetch=originalFetch; await app.close(); await rm(temp,{recursive:true,force:true}) }
})
