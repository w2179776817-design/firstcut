import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'
import ffmpegStatic from 'ffmpeg-static'
import ffprobeStatic from 'ffprobe-static'
import sharp from 'sharp'

const folder = await mkdtemp(join(tmpdir(), 'trial-frame-qa-'))
process.env.STUDIO_OFFLINE = '1'
process.env.STUDIO_DATA_DIR = join(folder, 'empty-data')
process.env.FFMPEG_PATH ||= ffmpegStatic || 'ffmpeg'
process.env.FFPROBE_PATH ||= ffprobeStatic.path || 'ffprobe'
const { renderOfflineSource, renderShot, extractTrialFrame, assembleTrial, countFrames, sliceTrialPicture } = await import('../server/src/trialRender.ts')
after(() => rm(folder, {recursive:true, force:true}))
function ff(args) {
  return execFileSync(process.env.FFMPEG_PATH,['-nostdin','-hide_banner','-loglevel','error','-filter_threads','1','-filter_complex_threads','1',...args],{maxBuffer:32_000_000})
}
function streams(path) {
  return JSON.parse(execFileSync(process.env.FFPROBE_PATH,['-v','error','-show_streams','-of','json',path],{encoding:'utf8'})).streams
}
function exactTimeline(path, frames) {
  const all=streams(path), v=all.find(s=>s.codec_type==='video'), a=all.find(s=>s.codec_type==='audio')
  assert.equal(v.codec_name,'h264')
  assert.equal(Number(v.nb_frames),frames)
  assert.equal(v.avg_frame_rate,'24/1')
  assert.equal(v.start_pts,0)
  assert.equal(a.codec_name,'aac')
  assert.equal(a.sample_rate,'48000')
  assert.equal(a.start_pts,0)
  assert.equal(Number(a.duration_ts),frames*2000)
}
function audioHash(path) {
  return ff(['-i',path,'-map','0:a:0','-c','copy','-f','hash','-hash','sha256','pipe:1']).toString().trim()
}
function rms(samples, startFrame, endFrame) {
  let sum=0, n=0
  for(let i=startFrame*2000;i<endFrame*2000;i++){
    const sample=samples.readInt16LE(i*2)
    sum+=sample*sample;n++
  }
  return Math.sqrt(sum/n)
}

test('offline source uses only supplied stills and produces an actual JPEG and playable MP4', async()=>{
  const red=join(folder,'red.png'),blue=join(folder,'blue.png')
  for(const [path,color] of [[red,'#ee1111'],[blue,'#1010ee']])
    await sharp({create:{width:80,height:80,channels:3,background:color}}).png().toFile(path)
  const source=join(folder,'synthetic.mp4'),poster=join(folder,'first.jpg')
  await renderOfflineSource({out:source,images:[red,blue],prompt:'经确认的红蓝两张图',seconds:4,ratio:'16:9'})
  exactTimeline(source,96)
  await extractTrialFrame(source,0,poster)
  const {data,info}=await sharp(poster).resize(100,60).removeAlpha().raw().toBuffer({resolveWithObject:true})
  for(const [x,ch] of [[20,0],[80,2]]){
    const p=(30*info.width+x)*info.channels
    assert.ok(data[p+ch]>180 && data[p+(ch===0?2:0)]<65)
  }
  await assert.rejects(extractTrialFrame(source,96,join(folder,'invalid.jpg')))
})

test('frame-accurate range/caption/crop/mute, reusable media, and sample-accurate A/B assembly', async()=>{
  const source=join(folder,'30fps-source.mp4')
  ff(['-f','lavfi','-i','testsrc2=s=160x90:r=30:d=4','-f','lavfi','-i','sine=frequency=440:sample_rate=48000:duration=4',
    '-c:v','libx264','-threads:v','1','-c:a','aac','-movflags','+faststart',source])
  assert.equal(await countFrames(source),96)
  const first=join(folder,'first.mp4'), second=join(folder,'second.mp4'), changed=join(folder,'changed.mp4')
  const base={source,ratio:'16:9'}
  await renderShot({...base,sourceStartFrame:2,frames:29,out:first})
  await renderShot({...base,sourceStartFrame:8,frames:47,out:second})
  const unchanged=await readFile(first)
  const a=join(folder,'A.mp4'),b=join(folder,'B.mp4'), keepSound=join(folder,'B-original-sound.mp4')
  await assembleTrial({parts:[first,second],out:a,frames:76,ratio:'16:9'})
  exactTimeline(a,76)
  const poster=join(folder,'changed.jpg')
  await renderShot({...base,sourceStartFrame:8,frames:47,out:changed,poster,caption:'镜头 B — {测试} 100%',
    crop:'close',mute:true,effectRange:{startFrame:8,endFrame:28}})
  assert.equal((await sharp(poster).metadata()).format,'jpeg')
  exactTimeline(changed,47)
  const pcm=ff(['-i',changed,'-map','0:a:0','-ac','1','-ar','48000','-f','s16le','pipe:1'])
  assert.ok(rms(pcm,1,6)>800,'audio preceding the edit')
  assert.ok(rms(pcm,11,23)<20,'only the selected interval is muted')
  assert.ok(rms(pcm,32,42)>800,'audio following the edit')
  await assembleTrial({parts:[first,changed],out:b,frames:76,ratio:'16:9'})
  exactTimeline(b,76)
  await assembleTrial({parts:[first,changed],out:keepSound,frames:76,ratio:'16:9',audioMaster:a})
  assert.equal(audioHash(a),audioHash(keepSound))
  assert.deepEqual(await readFile(first),unchanged)
  const videoHashes=path=>ff(['-i',path,'-map','0:v:0','-f','framemd5','pipe:1']).toString().split('\n').filter(l=>l && !l.startsWith('#'))
  const oldHashes=videoHashes(a),newHashes=videoHashes(b)
  assert.deepEqual(oldHashes.slice(0,29),newHashes.slice(0,29))
  assert.notDeepEqual(oldHashes.slice(40,48),newHashes.slice(40,48))
  await assert.rejects(renderShot({...base,sourceStartFrame:90,frames:8,out:join(folder,'beyond.mp4')}))
  await assert.rejects(assembleTrial({parts:[first,second],out:join(folder,'wrong-total.mp4'),frames:75,ratio:'16:9'}))
})

test('source with no audio gets an exact silent track',async()=>{
  const src=join(folder,'silent.mp4'),out=join(folder,'silent-clip.mp4')
  ff(['-f','lavfi','-i','color=c=yellow:s=64x64:r=25:d=1','-c:v','libx264','-threads:v','1',src])
  await renderShot({source:src,out,sourceStartFrame:2,frames:19,ratio:'1:1',crop:'fit'})
  exactTimeline(out,19)
})

test('variable frame rate is mapped by presentation time, not by the source frame count',async()=>{
  const src=join(folder,'vfr-source.mp4'),out=join(folder,'vfr-edit.mp4')
  ff(['-f','lavfi','-i','testsrc2=s=96x64:r=30:d=2','-vf',"select='lt(mod(n,10),3)+eq(mod(n,10),9)'",
    '-fps_mode','vfr','-c:v','libx264','-threads:v','1',src])
  const [v]=streams(src)
  assert.ok(Number(v.nb_frames)<40)
  assert.equal(await countFrames(src),48)
  await renderShot({source:src,out,sourceStartFrame:24,frames:20,ratio:'16:9'})
  exactTimeline(out,20)
})

test('arbitrary cuts retain every original picture outside the changed interval',async()=>{
  const master=join(folder,'idr-master.mp4'),vendor=join(folder,'inter-source.mp4')
  ff(['-f','lavfi','-i','testsrc2=s=128x96:r=24:d=3','-f','lavfi','-i','sine=frequency=520:sample_rate=48000:duration=3',
    '-c:v','libx264','-threads:v','1','-c:a','aac',vendor])
  await renderShot({source:vendor,out:master,sourceStartFrame:0,frames:52,ratio:'16:9'})
  assert.equal(streams(master)[0].profile,'Constrained Baseline')
  assert.equal(streams(master)[0].pix_fmt,'yuv420p')
  const hashes = (file) => ff(['-i',file,'-map','0:v:0','-f','framemd5','pipe:1'])
    .toString().split('\n').filter(row=>row && !row.startsWith('#')).map(row=>row.split(',').at(-1).trim())
  const packets = file => JSON.parse(execFileSync(process.env.FFPROBE_PATH,[
    '-v','error','-select_streams','v:0','-show_packets','-show_data_hash','sha256','-show_entries','packet=data_hash','-of','json',file
  ],{encoding:'utf8'})).packets.map(p=>p.data_hash)
  const head=join(folder,'idr-head.mp4'),tail=join(folder,'idr-tail.mp4')
  const insert=join(folder,'idr-changed.mp4'), final=join(folder,'locked-edit.mp4')
  assert.equal(await sliceTrialPicture(vendor,7,24,join(folder,'not-created.mp4')),false)
  await assert.rejects(readFile(join(folder,'not-created.mp4')),e=>e.code==='ENOENT')
  assert.equal(await sliceTrialPicture(master,0,7,head),true)
  assert.equal(await sliceTrialPicture(master,31,21,tail),true)
  assert.deepEqual(packets(head),packets(master).slice(0,7))
  assert.deepEqual(packets(tail),packets(master).slice(31))
  await renderShot({source:vendor,out:insert,sourceStartFrame:7,frames:24,ratio:'16:9',caption:'更改区间'})
  await assembleTrial({parts:[head,insert,tail],out:final,frames:52,ratio:'16:9',audioMaster:master})
  exactTimeline(final,52)
  const a=hashes(master),b=hashes(final)
  assert.deepEqual(b.slice(0,7),a.slice(0,7))
  assert.deepEqual(b.slice(31),a.slice(31))
  assert.notDeepEqual(b.slice(7,31),a.slice(7,31))
  assert.equal(audioHash(final),audioHash(master))
})
