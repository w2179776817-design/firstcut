import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import ffmpegStatic from 'ffmpeg-static'
import ffprobeStatic from 'ffprobe-static'
import sharp from 'sharp'

const ffmpegBin = process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg'
const ffprobeBin = process.env.FFPROBE_PATH || ffprobeStatic.path || 'ffprobe'

function ff(args) {
  return execFileSync(ffmpegBin,['-nostdin','-hide_banner','-loglevel','error','-filter_threads','1','-filter_complex_threads','1',...args])
}
function makeProviderFile(path, bodyColor, hz, seconds=7) {
  const tail=seconds*24-18
  const overlay="drawbox=x=0:y=0:w=iw:h=ih:c=red:t=fill:enable='lt(n,6)',drawbox=x=0:y=0:w=iw:h=ih:c=blue:t=fill:enable='gte(n,"+tail+")'"
  // Add a moving detail in one corner. Re-encoding the supposedly locked frames changes their decoded pixels.
  ff(['-f','lavfi','-i','color=c='+bodyColor+':s=128x72:r=24:d='+seconds,
    '-f','lavfi','-i','testsrc2=s=44x24:r=24:d='+seconds,
    '-f','lavfi','-i','sine=frequency='+hz+':sample_rate=48000:duration='+seconds,
    '-filter_complex',"[0:v]"+overlay+"[bg];[bg][1:v]overlay=x=2:y=2:enable='between(n,6,"+(tail-1)+")'[v]",
    '-map','[v]','-map','2:a:0','-c:v','libx264','-threads:v','1','-pix_fmt','yuv420p','-c:a','aac','-movflags','+faststart',path])
}
function pictureHashes(path) {
  return ff(['-i',path,'-map','0:v:0','-f','framemd5','pipe:1']).toString().split('\n')
    .filter(row=>row && !row.startsWith('#')).map(row=>row.split(',').at(-1).trim())
}
function center(path, frame) {
  const vf='select=eq(n\\,'+frame+'),scale=4:4'
  return [...ff(['-i',path,'-an','-vf',vf,'-frames:v','1','-c:v','rawvideo','-pix_fmt','rgb24','-threads:v','1','-f','rawvideo','pipe:1']).subarray(30,33)]
}
function dominant(rgb, channel) {
  return rgb[channel]>165 && rgb.every((v,i)=>i===channel || v<85)
}
function energy(path, hz) {
  const pcm=ff(['-ss','1','-i',path,'-t','0.5','-vn','-ac','1','-ar','48000','-f','s16le','pipe:1'])
  let real=0,imag=0
  for(let i=0;i<pcm.length/2;i++){
    const angle=2*Math.PI*hz*i/48000, value=pcm.readInt16LE(2*i)
    real+=value*Math.cos(angle);imag+=value*Math.sin(angle)
  }
  return Math.hypot(real,imag)
}
function audioDigest(path) {
  return ff(['-i',path,'-map','0:a:0','-c','copy','-f','hash','-hash','sha256','pipe:1']).toString()
}

test('confirmed worker keeps source handles, locked pictures, scope-limited cost and original audio on rerolls',async()=>{
  const temp=await mkdtemp(join(tmpdir(),'trial-worker-handles-'))
  try {
    const cli=join(temp,'recorder.cjs'),log=join(temp,'orders'),variant=join(temp,'variant')
    Object.assign(process.env,{STUDIO_OFFLINE:'0',WORKFLOW_STUB:'0',STUDIO_DATA_DIR:join(temp,'data'),XYQ_CLI:cli,
      XYQ_ACCESS_KEY:'fake-test-credential-1',FFMPEG_PATH:ffmpegBin,FFPROBE_PATH:ffprobeBin})
    delete process.env.STUDIO_OPERATOR_CONFIG
    await writeFile(log,'')
    await writeFile(variant,'A')
    await writeFile(cli,`#!/usr/bin/env node
const fs=require('node:fs'),p=require('node:path'),argv=process.argv.slice(2),v=fs.readFileSync(p.join(__dirname,'variant'),'utf8');
if(argv[0]==='generate-video'){
  fs.appendFileSync(p.join(__dirname,'orders'),JSON.stringify(argv)+'\\n');
  console.log(JSON.stringify({thread_id:'t-'+v,run_id:'r-'+v}));
}else if(argv[0]==='query-result'){
  const dest=argv[argv.indexOf('--download-dir')+1];
  fs.copyFileSync(p.join(__dirname,v+'.mp4'),p.join(dest,'result.mp4'));
  console.log(JSON.stringify({status:'succeeded',videos:[{output_path:'result.mp4'}]}));
}else process.exit(3);
`,{mode:0o700})
    makeProviderFile(join(temp,'A.mp4'),'lime',440)
    makeProviderFile(join(temp,'B.mp4'),'yellow',1200)
    makeProviderFile(join(temp,'C.mp4'),'cyan',1300,4)
    const { buildQuote }=await import('../server/src/trialQuote.ts')
    const { executeTrialShot,assembleTrialVersion }=await import('../server/src/trialWorker.ts')
    const { countFrames }=await import('../server/src/trialRender.ts')
    const store=await import('../server/src/workflowStore.ts')
    const owner=store.emptyContainer('projects','handles-owner','临时验证项目')
    store.save(owner)
    const scope=store.containerDir('projects',owner.id),work=join(scope,'trial','versions'),shotId='confirmed-shot'
    const shot={id:shotId,prompt:'单个镜头',seconds:6,assetIds:[],roles:{},timelineFrames:144,handleFrames:6,providerSeconds:7}
    const task=(id,operation,source)=>({scope:'projects',ownerId:owner.id,versionId:id,operation,shot,media:[],ratio:'16:9',
      outDir:join(work,id,'shots',shotId),onStage:async()=>{},source})
    const a=task('A','create'), ap=join(a.outDir,'clip.mp4'), raw=join(a.outDir,'source.mp4')
    await executeTrialShot(a)
    assert.equal(await countFrames(raw),168)
    assert.equal(await countFrames(ap),144)
    assert.ok(dominant(center(raw,5),0),'six head frames are real red source frames')
    assert.ok(dominant(center(raw,6),1) && dominant(center(raw,149),1),'144 green source frames for timeline')
    assert.ok(dominant(center(raw,150),2),'real blue tail handle retained')
    assert.ok(dominant(center(ap,0),1) && dominant(center(ap,143),1),'displayed [0,144) corresponds to source [6,150)')
    const rgb=await sharp(join(a.outDir,'poster.jpg')).resize(1,1).removeAlpha().raw().toBuffer()
    assert.ok(dominant([...rgb],1),'poster equals first displayed frame')
    const aDir=join(work,'A'),bDir=join(work,'B')
    await assembleTrialVersion({clips:[ap],outDir:aDir,ratio:'16:9'})
    const aFinal=join(aDir,'final.mp4'),oldBytes=await readFile(ap)
    await writeFile(variant,'B')
    const b=task('B','reroll',{path:ap,rawPath:raw,sourceStartFrame:6,sourceFrames:168,seconds:6,audioPath:ap})
    await executeTrialShot(b)
    const bp=join(b.outDir,'clip.mp4')
    assert.equal(await countFrames(bp),144)
    const yellow=center(bp,0)
    assert.ok(yellow[0]>180 && yellow[1]>180 && yellow[2]<90)
    assert.ok(energy(bp,440)>100*energy(bp,1200),'reroll uses parent audio, not replacement provider audio')
    await assembleTrialVersion({clips:[bp],outDir:bDir,ratio:'16:9',audioMaster:aFinal})
    assert.equal(audioDigest(join(bDir,'final.mp4')),audioDigest(aFinal))
    assert.deepEqual(await readFile(ap),oldBytes)
    const record={state:{revision:3,versions:[{id:'A',ratio:'16:9',status:'ready',shots:[
      {...shot,status:'ready',startFrame:6,endFrame:150,sourceFrames:168}]}]}}
    const spec={operation:'reroll',prompt:'把镜头变蓝',versionId:'A',shotId}
    assert.equal(buildQuote(record,owner,spec).estimatedCredits,42)
    assert.throws(()=>buildQuote(record,owner,{...spec,range:{start:1,end:3},maxCredits:23}),/预计积分/)
    const quote=buildQuote(record,owner,{...spec,range:{start:1,end:3},maxCredits:24})
    assert.equal(quote.estimatedCredits,24)
    assert.deepEqual(quote.affectedShotIds,[shotId])
    assert.equal(quote.shots[0].providerSeconds,4)
    await writeFile(variant,'C')
    const c={...task('C','reroll',b.source),range:quote.range,shot:quote.shots[0]}
    await executeTrialShot(c)
    const cp=join(c.outDir,'clip.mp4'),cDir=join(work,'C')
    await assembleTrialVersion({clips:[cp],outDir:cDir,ratio:'16:9',audioMaster:aFinal})
    const cFinal=join(cDir,'final.mp4'),oldHashes=pictureHashes(aFinal),newHashes=pictureHashes(cFinal)
    assert.equal(newHashes.length,144)
    assert.deepEqual(newHashes.slice(0,24),oldHashes.slice(0,24))
    assert.deepEqual(newHashes.slice(72),oldHashes.slice(72))
    assert.ok(newHashes.slice(24,72).every((digest,i)=>digest!==oldHashes[24+i]),'all 48 requested frames actually changed')
    assert.equal(audioDigest(cp),audioDigest(ap))
    assert.equal(audioDigest(cFinal),audioDigest(aFinal))
    assert.equal(await countFrames(join(c.outDir,'source.mp4')),168)
    assert.deepEqual(await readFile(ap),oldBytes)
    const orders=(await readFile(log,'utf8')).trim().split('\n').map(row=>JSON.parse(row))
    assert.deepEqual(orders.map(argv=>argv[argv.indexOf('--duration')+1]),['7','7','4'])
  } finally { await rm(temp,{recursive:true,force:true}) }
})
