import assert from 'node:assert/strict'
import { before, after, test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import ffmpegStatic from 'ffmpeg-static'
import ffprobeStatic from 'ffprobe-static'
import sharp from 'sharp'

const ffmpegBin = process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg'
const ffprobeBin = process.env.FFPROBE_PATH || ffprobeStatic.path || 'ffprobe'

const root = await mkdtemp(join(tmpdir(),'studio-trial-worker-'))
const fixture = join(root,'cli.cjs'), controls = join(root,'mode'), calls = join(root,'calls.jsonl')
const data = join(root,'data')
let w, store, render, owner, media, shot, options
const events = []
const log = async () => (await readFile(calls,'utf8')).trim().split('\n').filter(Boolean).map(s=>JSON.parse(s))
function dest(version,id='shot_1') { return join(store.containerDir('work',owner.id),'trial','versions',version,'shots',id) }
function task(version, extra={}) {
  return { ...options, versionId:version, outDir:dest(version), ...extra }
}

before(async () => {
  // Exercise the real CLI adapter with an explicitly pinned, local recorder executable.
  Object.assign(process.env,{STUDIO_OFFLINE:'0',WORKFLOW_STUB:'0',STUDIO_DATA_DIR:data,XYQ_CLI:fixture,
    XYQ_ACCESS_KEY:'fake-test-credential-1',FFMPEG_PATH:ffmpegBin,FFPROBE_PATH:ffprobeBin})
  delete process.env.STUDIO_OPERATOR_CONFIG
  await writeFile(calls,'')
  await writeFile(controls,'success')
  await writeFile(fixture, `#!/usr/bin/env node
const fs=require('node:fs'), path=require('node:path'), args=process.argv.slice(2), root=__dirname
const mode=fs.readFileSync(path.join(root,'mode'),'utf8'), refs=[]
for(let i=0;i<args.length;i++) if(args[i]==='--image') refs.push(fs.readFileSync(args[i+1]).subarray(0,3).toString('hex'))
fs.appendFileSync(path.join(root,'calls.jsonl'),JSON.stringify({args,refs})+'\\n')
if(args[0]==='generate-video') {
  if(mode==='ambiguous') console.log('transport ended')
  else if(mode==='declined') console.log('请求返回失败: ret=3')
  else console.log(JSON.stringify({thread_id:'thread-fixture',run_id:'run-fixture'}))
} else if(args[0]==='query-result') {
  if(mode==='running-error') console.log(JSON.stringify({status:'running',error_message:'recorded stop signal'}))
  else if(mode==='retrieval-uncertain') console.log(JSON.stringify({status:'unknown'}))
  else {
    const folder=args[args.indexOf('--download-dir')+1]
    fs.copyFileSync(path.join(root,'fixture.mp4'),path.join(folder,'fetched.mp4'))
    console.log(JSON.stringify({status:'succeeded',videos:[{output_path:'fetched.mp4'}]}))
  }
} else process.exit(7)
`,{mode:0o700})
  execFileSync(ffmpegBin,['-v','error','-f','lavfi','-i','testsrc2=size=96x64:rate=24','-f','lavfi','-i','sine=frequency=300:sample_rate=48000',
    '-t','4','-threads','1','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',join(root,'fixture.mp4')])
  w = await import('../server/src/trialWorker.ts')
  render = await import('../server/src/trialRender.ts')
  store = await import('../server/src/workflowStore.ts')
  owner = store.emptyContainer('work','test_work','测试独立会话')
  store.save(owner)
  const mediaDir = store.mediaDir('work',owner.id)
  await sharp({create:{width:30,height:20,channels:3,background:'#708090'}}).jpeg().toFile(join(mediaDir,'ref'))
  await writeFile(join(mediaDir,'vid'),await readFile(join(root,'fixture.mp4')))
  for(const [id,name,kind,mime] of [['ref','selected.jpg','image','image/jpeg'],['vid','never-sent.mp4','video','video/mp4']]) {
    owner.assets.push({id,name,kind,mime,size:(await readFile(join(mediaDir,id))).length})
  }
  store.save(owner)
  media = store.selectedAssets(owner,['ref','vid'])
  shot = {id:'shot_1',prompt:'A static shot.',seconds:2,assetIds:['ref','vid'],roles:{ref:'首帧'},providerSeconds:4}
  options = {operation:'create',scope:'work',ownerId:owner.id,shot,ratio:'1:1',model:'seedance2.0_fast_vision',resolution:'480p',media,
    onStage:async (stage,receipt)=>events.push({stage,receipt})}
})
after(async () => {await rm(root,{recursive:true,force:true})})

test('confirmed CLI job receives selected JPEG only, saves originals, first frame and playable clip',async()=>{
  await w.executeTrialShot(task('v1'))
  const history=await log()
  const submit=history.find(x=>x.args[0]==='generate-video')
  assert.deepEqual(submit.refs,['ffd8ff'])
  assert.equal(submit.args[submit.args.indexOf('--model')+1],'seedance2.0_fast_vision')
  assert.equal(submit.args[submit.args.indexOf('--duration')+1],'4')
  assert.equal(submit.args[submit.args.indexOf('--resolution')+1],'480p')
  assert.equal(submit.args[submit.args.indexOf('--generate-type')+1],'1')
  assert.ok(!submit.args.join(' ').includes('never-sent'))
  assert.equal(await render.countFrames(join(dest('v1'),'source.mp4')),96)
  assert.equal(await render.countFrames(join(dest('v1'),'clip.mp4')),48)
  assert.equal((await readFile(join(dest('v1'),'poster.jpg'))).subarray(0,3).toString('hex'),'ffd8ff')
  assert.deepEqual(events.map(e=>e.stage),['submitting','generating','retrieving'])
  assert.deepEqual(await w.readTrialReceipt(dest('v1')),{threadId:'thread-fixture',runId:'run-fixture'})
  await w.assembleTrialVersion({clips:[join(dest('v1'),'clip.mp4')],ratio:'1:1',outDir:dirname(dirname(dest('v1')))})
  assert.equal(await render.countFrames(join(dirname(dirname(dest('v1'))),'final.mp4')),48)
})

test('lost provider acknowledgement survives worker re-entry without another submission',async()=>{
  await writeFile(controls,'ambiguous')
  const before=(await log()).length
  for(let i=0;i<2;i++) await assert.rejects(w.executeTrialShot(task('unknown')),e=>e.uncertain===true && e.submitted===null)
  assert.deepEqual((await log()).slice(before).map(x=>x.args[0]),['generate-video'])
})

test('retry after a known receipt only queries the original remote job',async()=>{
  await writeFile(controls,'retrieval-uncertain')
  const before=(await log()).length
  await assert.rejects(w.executeTrialShot(task('receipt')),e=>e.uncertain && e.receipt?.runId==='run-fixture')
  await writeFile(controls,'success')
  await w.executeTrialShot(task('receipt'))
  assert.deepEqual((await log()).slice(before).map(x=>x.args[0]),['generate-video','query-result','query-result'])
})

test('foreign asset and unknown source path fail before the fake provider',async()=>{
  const before=(await log()).length
  await assert.rejects(w.executeTrialShot(task('foreign',{shot:{...shot,assetIds:['different-owner']}})))
  await assert.rejects(w.executeTrialShot(task('badpath',{operation:'reroll',range:{start:.5,end:1},
    source:{path:join(root,'fixture.mp4'),seconds:2}})))
  assert.equal((await log()).length,before)
})

test('local edits preserve A, use raw handles on extension and make no vendor calls',async()=>{
  const before=(await log()).length
  const parent=dest('v1'), path=join(parent,'clip.mp4'), rawPath=join(parent,'source.mp4')
  const original=await readFile(rawPath)
  const frames=await render.countFrames(path)
  await w.executeTrialShot(task('trim',{operation:'trim',source:{path,rawPath,seconds:2},
    shot:{...shot,seconds:2.5,timelineFrames:60},range:{start:1,end:3.5}}))
  assert.equal(await render.countFrames(join(dest('trim'),'clip.mp4')),60)
  const cropped=task('crop',{operation:'crop',source:{path,rawPath,seconds:2},range:{start:.5,end:1.5}})
  await w.executeTrialShot(cropped)
  assert.equal(await render.countFrames(join(dest('crop'),'clip.mp4')),frames)
  assert.deepEqual(await readFile(rawPath),original)
  assert.equal((await log()).length,before)
})

test('running with error stops on the first query and keeps the accepted receipt',async()=>{
  await writeFile(controls,'running-error')
  const before=(await log()).length
  await assert.rejects(w.executeTrialShot(task('running_error')),e=>e.uncertain && e.submitted && e.receipt.runId==='run-fixture')
  assert.deepEqual((await log()).slice(before).map(x=>x.args[0]),['generate-video','query-result'])
})

test('an offline quote stays offline after the process switches to the real adapter',async()=>{
  const before=(await log()).length
  await w.executeTrialShot(task('frozen_offline',{offline:true}))
  assert.equal(await render.countFrames(join(dest('frozen_offline'),'clip.mp4')),48)
  assert.equal((await log()).length,before)
})
