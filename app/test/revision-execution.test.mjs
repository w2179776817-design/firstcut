import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { after, before, test } from 'node:test'
import { access, readFile, writeFile, mkdir, mkdtemp, copyFile, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import bundledFfmpeg from 'ffmpeg-static'
import bundledFfprobe from 'ffprobe-static'
import sharp from 'sharp'

const ffmpeg = process.env.FFMPEG_PATH || bundledFfmpeg
const ffprobe = process.env.FFPROBE_PATH || bundledFfprobe.path

// Run with node --import tsx --test test/revision-execution.test.mjs from app/.
// Only the video provider is simulated. Project storage, normalization, captions
// and final assembly use their production implementations in a disposable library.
const data = await mkdtemp(join(tmpdir(), 'frame-revision-'))
process.env.STUDIO_DATA_DIR = data
process.env.XYQ_CLI = join(data, 'provider.cjs')
process.env.XYQ_ACCESS_KEY = 'fake-test-credential-1'
const { getProject, saveProject, updateProject } = await import('../server/src/store.ts')
const { assemble, importVideo, inspectProductionVideo, probe } = await import('../server/src/media.ts')
const { DATA_DIR, loadSettings } = await import('../server/src/config.ts')
const { advance, approveStoryboard, assembleNow, chooseConcept, editShot, confirmRevision, recoverRevision, recoverShot, repairLocal, rerollShot, resumeAll, retry } = await import('../server/src/pipeline.ts')
const { buildRevisionPlan, revisionSnapshot } = await import('../server/src/revisionPlan.ts')
const { rememberQuote, findQuote } = await import('../server/src/revisionQuotes.ts')
const { publicProject } = await import('../server/src/publicProject.ts')
const input = '第三个镜头拉近茶壶，片尾店名多留一秒'
const pricing = loadSettings().xyq
const media = join(data, 'fixture.mp4')
const calls = join(data, 'calls.jsonl')
const queries = join(data, 'queries.jsonl')
const queryFault = join(data, 'query-fault')
const intentProbe = join(data, 'intent-probe')
const digest = async path => createHash('sha256').update(await readFile(path)).digest('hex')
const journal = async file => (await readFile(file,'utf8')).trim().split('\n').filter(Boolean).map(line=>JSON.parse(line))

before(async () => {
  await writeFile(process.env.XYQ_CLI, `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path')
const [cmd,...args]=process.argv.slice(2)
const dir=__dirname
if(cmd==='generate-video') {
  const calls=path.join(dir,'calls.jsonl')
  fs.appendFileSync(calls,JSON.stringify(args)+'\\n')
  const number=fs.readFileSync(calls,'utf8').trim().split('\\n').length
  const probe=path.join(dir,'intent-probe')
  if(fs.existsSync(probe)) {
    const {projectId,shotId}=JSON.parse(fs.readFileSync(probe,'utf8'))
    const record=JSON.parse(fs.readFileSync(path.join(dir,'projects',projectId,'project.json'),'utf8'))
    const shot=record.storyboard.shots.find(item=>item.id===shotId)
    fs.writeFileSync(path.join(dir,'intent-observed'),JSON.stringify({providerState:shot.providerState,status:shot.status,hasJob:!!shot.job}))
  }
  if(fs.existsSync(path.join(dir,'reject'))) console.log('请求返回失败: ret=3')
  else console.log(JSON.stringify({thread_id:'mock-thread',run_id:'mock-run-'+number}))
} else if(cmd==='query-result') {
  const download=args[args.indexOf('--download-dir')+1]
  const run=args[args.indexOf('--run-id')+1]
  fs.appendFileSync(path.join(dir,'queries.jsonl'),JSON.stringify({run,download})+'\\n')
  const fault=path.join(dir,'query-fault')
  if(fs.existsSync(fault) && path.basename(path.dirname(download))===fs.readFileSync(fault,'utf8')) {
    console.log('temporary fixture interruption')
  } else {
    const dest=path.join(download,'provider.mp4')
    fs.copyFileSync(path.join(dir,'fixture.mp4'),dest)
    console.log(JSON.stringify({status:'succeeded',videos:[{output_path:dest}]}))
  }
} else process.exitCode=1
`, { mode:0o700 })
  await writeFile(calls,'')
  await writeFile(queries,'')
  execFileSync(ffmpeg,['-hide_banner','-loglevel','error','-f','lavfi','-i','color=s=1280x720:r=30:c=gray',
    '-f','lavfi','-i','anullsrc=r=48000:cl=stereo','-t','1','-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac',media])
})
after(async () => { await rm(data,{recursive:true,force:true}) })

async function createCut(id, stage) {
  const dir=join(data,'projects',id)
  await mkdir(dir)
  const shots=[]
  for (let i=1;i<=3;i++) {
    const output='projects/'+id+'/shot-'+i+'.mp4'
    await copyFile(media,join(data,output))
    shots.push({id:'s'+i,index:i-1,kind:'ai_reference',duration:4,description:'茶桌 '+i,
      prompt:'拍摄茶桌 '+i,refAssetIds:[],attempts:1,status:'done',output})
  }
  const final='projects/'+id+'/final.mp4'
  await copyFile(media,join(data,final))
  const now=new Date().toISOString()
  const p={id,title:'茶馆',productionScope:{projectId:'fixture-owner',runId:id,assetIds:[]},brief:{prompt:'茶馆',templateId:'tvc',assetIds:[],duration:15,ratio:'16:9',mode:'review'},
    createdAt:now,updatedAt:now,stage,creditsSpent:0,log:[],final,storyboard:{templateId:'tvc',by:'rule',
      title:'茶馆',shots,montages:[],endCard:{slogan:'慢下来',brand:'茶屋',subline:'欢迎',duration:3,enabled:true}}}
  await saveProject(p)
  return p
}

async function finished(id) {
  const end=Date.now()+45_000
  while(Date.now()<end) {
    const p=await getProject(id)
    if(p.revision && p.revision.status!=='running') return p
    await delay(60)
  }
  assert.fail('Timed out waiting for revision '+id)
}

async function atStage(id, stage) {
  const end=Date.now()+45_000
  while(Date.now()<end) {
    const p=await getProject(id)
    if(p.stage===stage) return p
    assert.notEqual(p.stage,'error',p.error)
    await delay(60)
  }
  assert.fail('Timed out waiting for '+stage+' in '+id)
}
const reviewed = id => atStage(id, 'review_shots')

async function selectedImage(p, id, color) {
  const path = `projects/${p.id}/inputs/${id}`
  await mkdir(join(data,path),{recursive:true})
  const file = path+'/image.jpg', thumb = path+'/thumb.jpg'
  const jpeg = await sharp({create:{width:64,height:64,channels:3,background:color}}).jpeg().toBuffer()
  await writeFile(join(data,file),jpeg)
  await writeFile(join(data,thumb),jpeg)
  await writeFile(join(data,path,'asset.json'),JSON.stringify({id,file,thumb,width:64,height:64,kind:'image',originalName:id+'.jpg',createdAt:p.createdAt}))
  p.productionScope.assetIds.push(id)
  p.brief.assetIds.push(id)
  return {file:join(data,file), jpeg}
}

test('only the quoted AI shot is submitted once and the old cut remains playable', async () => {
  const p=await createCut('selective','done')
  const oldHash=await digest(join(data,p.final))
  const plan=buildRevisionPlan(p,input,pricing)
  rememberQuote(plan)
  assert.deepEqual(findQuote(p.id,plan.id), plan)
  assert.equal(findQuote('different-project',plan.id),undefined)
  assert.equal(plan.estimatedCredits,24)
  assert.equal(await readFile(calls,'utf8'),'')
  assert.deepEqual(await getProject(p.id),p)
  await Promise.all([confirmRevision(p.id,plan),confirmRevision(p.id,plan)])
  const next=await finished(p.id)
  assert.equal(next.revision.status,'applied',next.revision.error)
  await confirmRevision(p.id,plan)
  assert.equal((await readFile(calls,'utf8')).trim().split('\n').length,1)
  assert.match(await readFile(calls,'utf8'),/拉近茶壶/)
  assert.equal(next.creditsSpent,24)
  assert.deepEqual(next.storyboard.shots.slice(0,2),p.storyboard.shots.slice(0,2))
  for (const shot of p.storyboard.shots) assert.equal(await digest(join(data,shot.output)),oldHash)
  assert.equal(await digest(join(data,p.final)),oldHash)
  assert.notEqual(next.final,p.final)
  assert.equal(next.storyboard.endCard.duration,4)
  assert.equal(next.storyboard.endCard.brandHoldSeconds,1)
  const duration=Number(execFileSync(ffprobe,['-v','error','-show_entries','format=duration','-of','csv=p=0',join(data,next.final)]))
  assert.ok(duration>6.8 && duration<7.4,'real part durations + four-second end card')
  const ass=await readFile(join(data,'projects',p.id,'revisions',plan.id,'assemble','subs','captions.ass'),'utf8')
  function textEnd(style) {
    const event=ass.split('\n').find(line => line.startsWith('Dialogue:') && line.split(',')[3]===style)
    const [hours,minutes,seconds]=event.split(',')[2].split(':').map(Number)
    return hours*3600+minutes*60+seconds
  }
  assert.equal(textEnd('Brand')-textEnd('Slogan'),1)
  assert.equal(textEnd('Brand')-textEnd('Sub'),1)
})

test('a stale quote cannot charge and a rejected replacement preserves every old output', async () => {
  const p=await createCut('failed-cut','done')
  const plan=buildRevisionPlan(p,input,pricing)
  const previousCalls=await readFile(calls,'utf8')
  await updateProject(p.id, v=>{v.storyboard.shots[2].duration=5})
  await assert.rejects(confirmRevision(p.id,plan))
  assert.equal(await readFile(calls,'utf8'),previousCalls)
  const current=await getProject(p.id)
  const updatedPlan=buildRevisionPlan(current,input,pricing)
  await writeFile(join(data,'reject'),'1')
  try {
    await confirmRevision(p.id,updatedPlan)
    const failed=await finished(p.id)
    assert.equal(failed.revision.status,'failed')
    assert.deepEqual(failed.storyboard,current.storyboard)
    assert.equal(failed.final,current.final)
    assert.equal(failed.creditsSpent,0)
    assert.equal(publicProject(failed).revision.blocksEdits,false)
    const failedCalls=await readFile(calls,'utf8')
    await confirmRevision(p.id,updatedPlan)
    assert.equal(await readFile(calls,'utf8'),failedCalls)
  } finally { await rm(join(data,'reject'),{force:true}) }
})

test('confirmed shot reorder publishes a new cut using existing clips and no supplier calls', async () => {
  const project = await createCut('local-reorder', 'done')
  // The first shot's cutaway follows that shot when it moves.
  project.storyboard.montages = [{ id: 'cutaway', style: 'flash', assetIds: [], afterShot: 0, duration: 1,
    status: 'done', output: project.storyboard.shots[0].output }]
  await saveProject(project)
  const before = await readFile(calls, 'utf8')
  const plan = buildRevisionPlan(project, '交换第1和第2镜，全片换暖调胶片，导出1080p', pricing)
  assert.equal(plan.estimatedCredits, 0)
  await confirmRevision(project.id, plan)
  const revised = await finished(project.id)
  assert.equal(revised.revision.status, 'applied', revised.revision.error)
  assert.equal(revised.creditsSpent, project.creditsSpent)
  assert.equal(await readFile(calls, 'utf8'), before)
  assert.equal(revised.storyboard.montages[0].afterShot, 1)
  assert.deepEqual(revised.storyboard.shots.map(s => [s.id, s.index, s.output]), [
    ['s2', 0, project.storyboard.shots[1].output],
    ['s1', 1, project.storyboard.shots[0].output],
    ['s3', 2, project.storyboard.shots[2].output],
  ])
  assert.notEqual(revised.final, project.final)
  const result = await probe(join(data, revised.final))
  assert.deepEqual([result.width, result.height], [1920, 1080])
})

test('restart retrieves an accepted job despite another damaged project and leaves unrelated shots alone', async t => {
  const p=await createCut('resumed-review','review_shots')
  const untouched=p.storyboard.shots[0]
  untouched.status='failed'
  untouched.error='另一镜先前的提交失败'
  await saveProject(p)
  const beforeCalls=await readFile(calls,'utf8')
  const plan=buildRevisionPlan(p,input,pricing)
  const target=p.storyboard.shots[2]
  const visual=plan.changes.find(c => c.kind==='shot_visual')
  const submitted={...target,description:visual.description,prompt:visual.prompt,status:'running',
    output:undefined,job:{threadId:'already-submitted',runId:'already-accepted',submittedAt:new Date().toISOString()}}
  await updateProject(p.id, current=>{
    current.revision={...plan,status:'running'}
    current.revisionWork={plan,shots:[submitted],xyq:pricing}
    current.creditsSpent=24
  })
  const damaged=join(data,'projects','damaged-neighbour')
  await mkdir(damaged)
  t.after(() => rm(damaged,{recursive:true,force:true}))
  await writeFile(join(damaged,'project.json'),'{')
  await Promise.all([resumeAll(),resumeAll()])
  const done=await finished(p.id)
  assert.equal(done.revision.status,'applied',done.revision.error)
  assert.equal(done.stage,'review_shots')
  assert.equal(done.storyboard.shots[2].job.runId,'already-accepted')
  assert.deepEqual(done.storyboard.shots[0],untouched)
  assert.equal(done.creditsSpent,24)
  assert.equal(await readFile(calls,'utf8'),beforeCalls)
  assert.equal(await readFile(join(damaged,'project.json'),'utf8'),'{')

  const unknown=await createCut('interrupted-submit','review_shots')
  const nextPlan=buildRevisionPlan(unknown,input,pricing)
  await updateProject(unknown.id,current=>{
    current.revision={...nextPlan,status:'running'}
    current.revisionWork={plan:nextPlan,xyq:pricing,shots:[{...current.storyboard.shots[2],status:'submitting',job:undefined,output:undefined}]}
  })
  await resumeAll()
  const failed=await finished(unknown.id)
  assert.equal(failed.revision.status,'failed')
  assert.match(failed.revision.error,/不确定是否已提交/)
  assert.deepEqual(failed.storyboard,unknown.storyboard)
  assert.equal(await readFile(calls,'utf8'),beforeCalls)
})

test('concept confirmation persists its new stage in the same write and restart resumes only an already selected concept', async () => {
  async function atConcepts(id, selected) {
    const p = await createCut(id,'concepts')
    p.brief.prompt = `Concept fixture ${id}`
    p.concepts = ['first','second'].map(id => ({id,title:id,logline:id,templateId:'tvc',beats:['fixture']}))
    p.conceptId = selected
    delete p.storyboard
    delete p.final
    await selectedImage(p,'frame','orange')
    await saveProject(p)
    return p
  }
  const manual = await atConcepts('concept-choice')
  const selected = await atConcepts('old-accepted-concept', 'second')
  const waiting = await atConcepts('unselected-concept')
  const providerCalls = []
  const fetch = globalThis.fetch
  const apiKey = process.env.OPENAI_API_KEY
  try {
    process.env.OPENAI_API_KEY = 'fake-test-credential-2'
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url),'https://api.openai.com/v1/responses')
      const record = [manual,selected].find(p => init.body.includes(p.brief.prompt))
      assert.ok(record,'only an already confirmed concept may call the director')
      providerCalls.push(record.id)
      const current = await getProject(record.id)
      assert.equal(current.stage,'storyboarding')
      assert.equal(current.conceptId,'second')
      const value = {title:'合成分镜',shots:[{kind:'local_motion',duration:2,description:'本地图',prompt:'',caption:'',
        frameAssetId:'frame',refAssetIds:[],sourceAssetId:null,sourceStart:null,sourceEnd:null}],montages:[],endCard:{slogan:'',subline:''}}
      return Response.json({status:'completed',output:[{type:'message',role:'assistant',
        content:[{type:'output_text',text:JSON.stringify(value)}]}]})
    }
    await Promise.all([resumeAll(),resumeAll()])
    const confirmed = chooseConcept(manual.id,'second')
    await assert.rejects(chooseConcept(manual.id,'first'),/不能选创意/)
    const committed = await confirmed
    assert.equal(committed.stage,'storyboarding')
    assert.equal(committed.conceptId,'second')
    await Promise.all([atStage(manual.id,'storyboard'),atStage(selected.id,'storyboard')])
    assert.deepEqual(providerCalls.sort(),[manual.id,selected.id].sort())
    assert.equal((await getProject(waiting.id)).stage,'concepts')
    assert.equal((await getProject(waiting.id)).conceptId,undefined)
  } finally {
    globalThis.fetch = fetch
    if (apiKey === undefined) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = apiKey
  }
})

test('a failed query keeps its receipt and recovery never submits a replacement', async () => {
  const p=await createCut('recover-original','storyboard')
  const shot=p.storyboard.shots[2]
  shot.status='pending'
  delete shot.output
  await saveProject(p)
  const beforeCalls=(await journal(calls)).length
  const beforeQueries=(await journal(queries)).length
  await writeFile(intentProbe,JSON.stringify({projectId:p.id,shotId:shot.id}))
  await writeFile(queryFault,shot.id)
  try {
    await approveStoryboard(p.id,revisionSnapshot(p,pricing))
    const failed=await reviewed(p.id)
    assert.deepEqual(failed.approvedStoryboardSettings,{
      videoModel:pricing.videoModel,resolution:pricing.resolution,creditsPerSecond:pricing.creditsPerSecond,
    })
    assert.deepEqual(JSON.parse(await readFile(join(data,'intent-observed'),'utf8')),{providerState:'intent',status:'submitting',hasJob:false})
    const blocked=failed.storyboard.shots[2]
    assert.equal(blocked.providerState,'accepted')
    assert.equal(blocked.status,'failed')
    assert.equal(failed.creditsSpent,24)
    assert.equal((await journal(calls)).length,beforeCalls+1)
    assert.equal(publicProject(failed).storyboard.shots[2].recovery,'query')
    assert.ok(!JSON.stringify(publicProject(failed)).includes(blocked.job.runId))
    await assert.rejects(rerollShot(p.id,shot.id),/查询.*原任务/)
    assert.throws(()=>buildRevisionPlan(failed,'第三个镜头拉近茶壶',pricing),/确认原任务/)
    await rm(queryFault)
    await Promise.all([recoverShot(p.id,shot.id),recoverShot(p.id,shot.id)])
    const complete=await reviewed(p.id)
    assert.equal(complete.storyboard.shots[2].status,'done')
    assert.deepEqual(complete.storyboard.shots[2].job,blocked.job)
    assert.equal(complete.creditsSpent,24)
    assert.equal((await journal(calls)).length,beforeCalls+1)
    assert.deepEqual((await journal(queries)).slice(beforeQueries).map(q=>q.run),[blocked.job.runId,blocked.job.runId])
  } finally {
    await rm(intentProbe,{force:true})
    await rm(queryFault,{force:true})
  }
})

test('restart uses the model, resolution and per-shot rate approved before the interruption', async () => {
  const p=await createCut('approved-settings','generating')
  const shot=p.storyboard.shots[2]
  shot.status='pending'
  delete shot.output
  p.approvedStoryboardSettings={videoModel:'fixture-approved-model',resolution:'480p',creditsPerSecond:0.1}
  await saveProject(p)
  const before=(await journal(calls)).length
  await resumeAll()
  const result=await reviewed(p.id)
  const submitted=(await journal(calls)).slice(before)
  assert.equal(submitted.length,1)
  const [args]=submitted
  assert.equal(args[args.indexOf('--model')+1],'fixture-approved-model')
  assert.equal(args[args.indexOf('--resolution')+1],'480p')
  assert.equal(result.storyboard.shots[2].status,'done')
  assert.equal(result.creditsSpent,1,'four seconds at the reviewed rate, rounded per shot')
})

test('interrupted intent and ambiguous old records never resubmit on general retry', async () => {
  const p=await createCut('legacy-uncertain','error')
  const [old,interrupted]=p.storyboard.shots
  old.status='failed'
  old.error='提交失败（没有扣费）：旧版记录没有有效回执'
  interrupted.status='submitting'
  interrupted.providerState='intent'
  await saveProject(p)
  assert.deepEqual(publicProject(p).storyboard.shots.slice(0,2).map(s=>s.recovery),['verify','verify'])
  assert.deepEqual(publicProject({...p,stage:'generating'}).storyboard.shots.slice(0,2).map(s=>s.recovery),[undefined,undefined])
  const beforeCalls=(await journal(calls)).length
  await assert.rejects(rerollShot(p.id,old.id),/待核实/)
  await assert.rejects(recoverShot(p.id,old.id),/没有可查询的原任务/)
  await retry(p.id)
  const reviewedProject=await reviewed(p.id)
  assert.deepEqual(reviewedProject.storyboard.shots.slice(0,2).map(s=>s.providerState),['unknown','unknown'])
  assert.deepEqual(publicProject(reviewedProject).storyboard.shots.slice(0,2).map(s=>s.recovery),['verify','verify'])
  assert.equal((await journal(calls)).length,beforeCalls)
})

test('a partial revision resumes the original receipt and reuses its completed replacement', async () => {
  const p=await createCut('partial-revision-recovery','done')
  const plan=buildRevisionPlan(p,'第一个镜头拉近茶壶，第三个镜头拉近花盘',pricing)
  const beforeCalls=(await journal(calls)).length
  const beforeQueries=(await journal(queries)).length
  await writeFile(queryFault,'s3')
  try {
    await confirmRevision(p.id,plan)
    const failed=await finished(p.id)
    assert.equal(failed.revision.status,'failed')
    assert.equal(failed.final,p.final)
    assert.equal(publicProject(failed).revision.recovery,'resume')
    assert.equal(publicProject(failed).revision.blocksEdits,true)
    const [done,accepted]=failed.revisionWork.shots
    assert.equal(done.status,'done')
    assert.equal(accepted.providerState,'accepted')
    assert.equal(failed.creditsSpent,48)
    assert.equal((await journal(calls)).length,beforeCalls+2)
    await rm(queryFault)
    await Promise.all([recoverRevision(p.id,plan.id),recoverRevision(p.id,plan.id)])
    const complete=await finished(p.id)
    assert.equal(complete.revision.status,'applied',complete.revision.error)
    assert.equal(complete.storyboard.shots[0].output,done.output)
    assert.deepEqual(complete.storyboard.shots[2].job,accepted.job)
    assert.notEqual(complete.final,p.final)
    assert.equal(complete.creditsSpent,48)
    assert.equal((await journal(calls)).length,beforeCalls+2)
    assert.deepEqual((await journal(queries)).slice(beforeQueries).map(q=>q.run),[done.job.runId,accepted.job.runId,accepted.job.runId])
  } finally { await rm(queryFault,{force:true}) }
})

test('repairing an omitted video keeps the original ending montage last in the exported MP4', async () => {
  const p = await createCut('repair-montage-anchor', 'review_shots')
  p.brief.captions = false
  const red = await selectedImage(p, 'red-ending', 'red')
  p.storyboard.montages.push({id:'last-flash', style:'flash', assetIds:['red-ending'], duration:0.45, afterShot:2, status:'pending'})
  const dir = `projects/${p.id}/inputs/omitted`
  await mkdir(join(data, dir), {recursive:true})
  await copyFile(media, join(data, dir, 'video.mp4'))
  await writeFile(join(data, dir, 'thumb.jpg'), red.jpeg)
  await writeFile(join(data, dir, 'asset.json'), JSON.stringify({
    id:'omitted', kind:'video', originalName:'omitted.mp4', file:dir+'/video.mp4', thumb:dir+'/thumb.jpg',
    width:1280, height:720, duration:1, createdAt:p.createdAt,
  }))
  p.productionScope.assetIds.push('omitted')
  p.brief.assetIds.push('omitted')
  await saveProject(p)

  const callsBefore = await journal(calls)
  await repairLocal(p.id)
  await reviewed(p.id)
  await assembleNow(p.id)
  const done = await atStage(p.id, 'done')
  const file = join(data, done.final)
  const {duration} = await probe(file)
  const [r,g,b] = execFileSync(ffmpeg, [
    '-v','error','-ss',String(duration - 0.2),'-i',file,'-frames:v','1','-vf','crop=2:2,scale=1:1',
    '-pix_fmt','rgb24','-f','rawvideo','-',
  ])
  assert.ok(r > 180 && g < 70 && b < 70, `expected the red ending montage, got RGB ${[r,g,b]}`)
  assert.equal(done.storyboard.shots.at(-1).id, 's3')
  assert.equal(done.storyboard.montages[0].afterShot, done.storyboard.shots.at(-1).index)
  assert.deepEqual(await journal(calls), callsBefore)
})

test('a failed montage blocks automatic and manual delivery, and local repair submits nothing', async () => {
  const p = await createCut('no-partial-delivery','generating')
  p.brief.mode = 'auto'
  delete p.final
  await selectedImage(p,'first','yellow')
  const second = await selectedImage(p,'second','blue')
  await writeFile(second.file,'unreadable image')
  Object.assign(p.storyboard.shots[0],{kind:'local_motion',frameAssetId:'first',duration:0.5,status:'pending'})
  p.storyboard.montages.push({id:'grid',style:'grid',assetIds:['second'],duration:1.2,afterShot:0,status:'pending'})
  await saveProject(p)
  const beforeCalls = await readFile(calls,'utf8')
  const beforeQueries = await readFile(queries,'utf8')
  advance(p.id)
  const blocked = await reviewed(p.id)
  assert.ok(blocked.storyboard.shots.every(shot=>shot.status==='done'))
  assert.equal(blocked.storyboard.montages[0].status,'failed')
  assert.equal(blocked.final,undefined)
  assert.equal(publicProject(blocked).delivery.ready,false)
  assert.equal(publicProject(blocked).delivery.canRepairLocal,true)
  await assert.rejects(assembleNow(p.id),/穿插素材/)

  // A pending AI shot would submit if repair used the general generation path.
  await updateProject(p.id, project => { project.storyboard.shots[1].status = 'pending' })
  await writeFile(second.file,second.jpeg)
  await repairLocal(p.id)
  const repaired = await reviewed(p.id)
  assert.equal(repaired.storyboard.shots[1].status,'pending')
  assert.equal(repaired.storyboard.montages[0].status,'done')
  assert.equal(repaired.creditsSpent,0)
  assert.equal(await readFile(calls,'utf8'),beforeCalls)
  assert.equal(await readFile(queries,'utf8'),beforeQueries)
  await updateProject(p.id, project => { project.storyboard.shots[1].status = 'done' })
  await assembleNow(p.id)
  const full = await atStage(p.id,'done')
  assert.equal(full.coverage.total,2)
  assert.equal(full.coverage.covered,2)
  assert.equal(publicProject(full).delivery.published,true)
})

test('montage coverage reports the first decoded frame of each grid page and flash image', async t => {
  const p = await createCut('montage-appearance', 'generating')
  p.brief.mode = 'auto'
  p.brief.captions = false
  delete p.final
  p.storyboard.shots = []
  const colors = {
    red:[255,0,0], yellow:[255,255,0], green:[0,255,0], orange:[255,128,0],
    blue:[0,0,255], magenta:[255,0,255], white:[255,255,255], cyan:[0,255,255],
  }
  for (const [id,[r,g,b]] of Object.entries(colors)) await selectedImage(p,id,{r,g,b})
  const montage = (id, style, assetIds, duration) => ({id,style,assetIds,duration,afterShot:-1,status:'pending'})
  p.storyboard.montages = [
    montage('single','grid',['red','yellow'],1.2),
    montage('two-pages','grid',['green','green','green','green','green','orange','blue','blue','blue','blue','magenta'],2.4),
    montage('flash','flash',['red','white','cyan'],1.35),
  ]
  await saveProject(p)
  const beforeCalls = await readFile(calls,'utf8')
  advance(p.id)
  const full = await atStage(p.id, 'done')
  assert.equal(await readFile(calls,'utf8'),beforeCalls)
  assert.equal(full.coverage.covered,8)
  const final = join(data, full.final)
  const frameTimes = JSON.parse(execFileSync(ffprobe,['-v','error','-select_streams','v:0','-show_frames',
    '-show_entries','frame=best_effort_timestamp_time','-of','json',final])).frames
  const pixels = execFileSync(ffmpeg,['-v','error','-i',final,'-vf','scale=32:18,settb=1/30,setpts=N','-vsync','0','-enc_time_base','1/30',
    '-pix_fmt','rgb24','-f','rawvideo','pipe:1'])
  const frameBytes = 32 * 18 * 3
  assert.equal(pixels.length, frameTimes.length * frameBytes)
  const firstFrame = {}
  const reported = Object.fromEntries(full.coverage.items.map(item => [item.assetId,item.at]))
  for (const [id, rgb] of Object.entries(colors)) {
    const frame = frameTimes.findIndex((_, i) => {
      let matches = 0
      for (let offset = i * frameBytes; offset < (i+1) * frameBytes; offset += 3) {
        if (rgb.every((channel, c) => Math.abs(pixels[offset+c] - channel) < 25)) matches++
      }
      return matches >= 8
    })
    assert.ok(frame >= 0, id+' missing from decoded video')
    firstFrame[id] = Number(frameTimes[frame].best_effort_timestamp_time)
  }
  t.diagnostic(JSON.stringify({firstFrame,reported}))
  assert.equal(firstFrame.red,firstFrame.yellow)
  assert.equal(firstFrame.green,firstFrame.orange)
  assert.equal(firstFrame.blue,firstFrame.magenta)
  assert.ok(firstFrame.red < firstFrame.green && firstFrame.green < firstFrame.blue)
  assert.ok(firstFrame.blue < firstFrame.white && firstFrame.white < firstFrame.cyan)
  for (const [id, seconds] of Object.entries(firstFrame)) {
    // Reports round to tenths. A stream's first frame can start one frame after its container starts.
    assert.ok(Math.abs(reported[id] - seconds) <= 0.05 + 1/30, id+' report '+reported[id]+'s, frame '+seconds+'s')
  }
  assert.equal(reported.red,reported.yellow)
  assert.equal(reported.green,reported.orange)
  assert.equal(reported.blue,reported.magenta)
})

test('an older unpublished montage invalidates its final even if each selected asset appeared elsewhere', async () => {
  const p = await createCut('older-duplicate-asset-montage','done')
  await selectedImage(p,'selected','yellow')
  Object.assign(p.storyboard.shots[0],{kind:'local_motion',frameAssetId:'selected'})
  p.storyboard.montages.push({id:'grid',style:'grid',assetIds:['selected'],duration:1.2,afterShot:0,status:'failed'})
  p.coverage = {total:1,covered:1,items:[{assetId:'selected',kind:'image',usedIn:['镜头1','拼图1'],at:0}]}
  const view = publicProject(p)
  assert.equal(view.stage,'review_shots')
  assert.equal(view.delivery.published,false)
  assert.equal(view.final,undefined)
  assert.equal(await digest(join(data,p.final)),await digest(media))
})

test('unusable segments and missing selected assets preserve the last verified final', async () => {
  const p = await createCut('preserved-complete-final','review_shots')
  delete p.final
  const input = await selectedImage(p,'selected-source','yellow')
  Object.assign(p.storyboard.shots[0],{kind:'local_motion',frameAssetId:'selected-source',duration:0.5})
  await saveProject(p)
  const beforeCalls = await readFile(calls,'utf8')
  const beforeQueries = await readFile(queries,'utf8')
  await assembleNow(p.id)
  const first = await atStage(p.id,'done')
  assert.deepEqual([first.coverage.covered,first.coverage.total],[1,1])
  const previousHash = await digest(join(data,first.final))
  await writeFile(join(data,first.storyboard.shots[0].output),'an unreadable but nonempty clip')

  const revision = buildRevisionPlan(first,'第一个镜头字幕改成「新的字幕」',pricing)
  await confirmRevision(p.id,revision)
  const revisionFailed = await finished(p.id)
  assert.equal(revisionFailed.revision.status,'failed')
  assert.equal(revisionFailed.stage,'done')
  assert.equal(publicProject(revisionFailed).final,first.final)

  await assembleNow(p.id)
  const blocked = await reviewed(p.id)
  assert.equal(blocked.storyboard.shots[0].status,'failed')
  assert.equal(publicProject(blocked).delivery.canRepairLocal,true)
  assert.equal(publicProject(blocked).delivery.published,true)
  assert.equal(publicProject(blocked).final,first.final)
  assert.equal(await digest(join(data,first.final)),previousHash)

  await repairLocal(p.id)
  const repaired = await reviewed(p.id)
  assert.equal(publicProject(repaired).delivery.ready,true)
  await rm(input.file)
  await assert.rejects(assembleNow(p.id),/恢复原素材/)
  const missing = await getProject(p.id)
  assert.equal(publicProject(missing).delivery.published,true)
  assert.equal(publicProject(missing).delivery.ready,false)
  assert.equal(publicProject(missing).delivery.canRepairLocal,false)
  assert.deepEqual([missing.coverage.covered,missing.coverage.total],[1,1])
  await updateProject(p.id, project => {
    project.stage = 'error'
    project.storyboard.shots[2].status = 'pending'
  })
  await assert.rejects(retry(p.id),/恢复原素材/)
  await updateProject(p.id, project => { project.stage = 'generating' })
  advance(p.id)
  await reviewed(p.id)
  assert.equal(await readFile(calls,'utf8'),beforeCalls)
  assert.equal(await readFile(queries,'utf8'),beforeQueries)
})

test('a free motion edit zooms the original video and leaves its sound and the other shots intact', async () => {
  const p=await createCut('local-zoom','review_shots')
  const assetDir=join(data,'projects',p.id,'inputs','pattern')
  await mkdir(assetDir,{recursive:true})
  const source='projects/'+p.id+'/inputs/pattern/video.mp4'
  p.productionScope.assetIds=['pattern']
  p.brief.assetIds=['pattern']
  execFileSync(ffmpeg,['-hide_banner','-loglevel','error','-f','lavfi','-i',
    'color=c=black:s=320x180:r=30,drawbox=x=130:y=54:w=60:h=72:color=red:t=fill',
    '-f','lavfi','-i','sine=frequency=440','-t','1','-c:v','libx264','-c:a','aac',join(data,source)])
  await writeFile(join(assetDir,'asset.json'),JSON.stringify({id:'pattern',kind:'video',originalName:'test.mp4',width:320,
    height:180,duration:1,file:source,thumb:'',createdAt:p.createdAt}))
  p.storyboard.shots[2]={...p.storyboard.shots[2],kind:'source_video',source:{assetId:'pattern',start:0,end:1},duration:1}
  await saveProject(p)
  const plan=buildRevisionPlan(p,'第三个镜头向中心推近',pricing)
  assert.equal(plan.estimatedCredits,0)
  const priorCalls=await readFile(calls,'utf8')
  await confirmRevision(p.id,plan)
  const next=await finished(p.id)
  assert.equal(next.revision.status,'applied',next.revision.error)
  assert.deepEqual(next.storyboard.shots.slice(0,2),p.storyboard.shots.slice(0,2))
  assert.equal(next.creditsSpent,0)
  assert.equal(await readFile(calls,'utf8'),priorCalls)
  const output=join(data,next.storyboard.shots[2].output)
  function redPixels(at) {
    const frame=execFileSync(ffmpeg,['-loglevel','error','-ss',at,'-i',output,'-frames:v','1',
      '-vf','scale=320:180','-an','-f','rawvideo','-pix_fmt','rgb24','pipe:1'])
    let count=0
    for(let i=0;i<frame.length;i+=3) if(frame[i]>160 && frame[i+1]<60 && frame[i+2]<60) count++
    return count
  }
  assert.ok(redPixels('0.85')>redPixels('0.05')*1.14,'center target grows through the shot')
  assert.match(execFileSync(ffprobe,['-v','error','-select_streams','a','-show_entries','stream=codec_name',
    '-of','csv=p=0',output],{encoding:'utf8'}),/aac/)
})


test('a single-shot reroll leaves other failed shots alone', async () => {
  const p=await createCut('single-reroll','review_shots')
  p.storyboard.shots[0].status='failed'
  p.storyboard.shots[0].error='unrelated shot'
  await saveProject(p)
  const previous=await readFile(calls,'utf8')
  await rerollShot(p.id,'s3','确认的镜头三')
  const deadline=Date.now()+30000
  let next=await getProject(p.id)
  while(next.stage==='generating' && Date.now()<deadline) {
    await delay(50)
    next=await getProject(p.id)
  }
  assert.equal(next.stage,'review_shots')
  assert.equal(next.storyboard.shots[2].status,'done')
  assert.deepEqual(next.storyboard.shots[0],p.storyboard.shots[0])
  const extra=(await readFile(calls,'utf8')).slice(previous.length).trim().split('\n')
  assert.equal(extra.length,1)
  assert.match(extra[0],/确认的镜头三/)
})

test('legacy and offline demonstration records cannot be approved for live production',async () => {
  const p=await createCut('offline-barrier','storyboard')
  const prev=await readFile(calls,'utf8')
  p.productionScope.offline=true
  await saveProject(p)
  await assert.rejects(approveStoryboard(p.id,revisionSnapshot(p,pricing)),/离线演练/)
  delete p.productionScope
  await saveProject(p)
  await assert.rejects(approveStoryboard(p.id,revisionSnapshot(p,pricing)),/确认开始制作/)
  assert.equal((await getProject(p.id)).stage,'storyboard')
  assert.equal(await readFile(calls,'utf8'),prev)
})


test('library video validation precedes bounded local preview and segment extraction', async () => {
  const out=join(data,'library-copy.mp4')
  const thumb=join(data,'library-thumb.jpg')
  const video=await importVideo(media,out,thumb)
  assert.equal(video.width,1280)
  assert.ok(video.duration>0 && video.segments.length>0)
  assert.equal(await digest(media),await digest(out))
  assert.ok((await readFile(thumb)).byteLength>0)
  const rotated=join(data,'phone-rotation.mp4')
  // Newer FFmpeg writes the display matrix with an input option. Older builds use the rotate tag.
  const rotation=spawnSync(ffmpeg,['-v','error','-display_rotation','90','-i',media,'-c','copy',rotated],{encoding:'utf8'})
  if (rotation.error) throw rotation.error
  if (rotation.status !== 0) {
    assert.match(rotation.stderr,/Unrecognized option 'display_rotation'/)
    execFileSync(ffmpeg,['-v','error','-i',media,'-c','copy','-metadata:s:v:0','rotate=90',rotated])
  }
  const phone=await inspectProductionVideo(rotated)
  assert.equal(phone.width,video.height)
  assert.equal(phone.height,video.width)
  const wrong=join(data,'not-a-video.mp4')
  await writeFile(wrong,'plain text')
  await assert.rejects(inspectProductionVideo(wrong))
})

test('short WAV and MP3 loop to the picture length, with a closing fade and preserved original audio', {timeout:30_000}, async () => {
  const picture = join(data,'bgm-picture.mp4')
  execFileSync(ffmpeg,['-hide_banner','-loglevel','error','-f','lavfi','-i','color=c=green:s=176x128:r=30',
    '-f','lavfi','-i','sine=frequency=330:sample_rate=48000','-t','7','-c:v','libx264','-pix_fmt','yuv420p',
    '-c:a','aac','-ac','2',picture])

  function tone(file, seconds, frequency) {
    const samples = execFileSync(ffmpeg,['-hide_banner','-loglevel','error','-ss',String(seconds),'-i',file,
      '-t','0.2','-vn','-ac','1','-ar','48000','-f','f32le','pipe:1'])
    let cosine = 0, sine = 0
    for (let offset=0;offset<samples.length;offset+=4) {
      const angle = 2*Math.PI*frequency*(offset/4)/48000
      const amplitude = samples.readFloatLE(offset)
      cosine += amplitude*Math.cos(angle)
      sine += amplitude*Math.sin(angle)
    }
    return 2*Math.hypot(cosine,sine)/(samples.length/4)
  }

  for (const [suffix, seconds] of [['short.wav',1],['short.mp3',0.7],['long.wav',9]]) {
    const input = join(data,suffix)
    const work = join(data,'mix-'+suffix)
    const output = join(work,'result.mp4')
    execFileSync(ffmpeg,['-hide_banner','-loglevel','error','-f','lavfi','-i','sine=frequency=880:sample_rate=44100',
      '-t',String(seconds),input])
    await assemble([picture],output,work,input)
    const info = await probe(output)
    assert.ok(Math.abs(info.duration-7)<0.08, `${suffix} must match picture duration, got ${info.duration}`)
    assert.equal(info.hasAudio,true)
    assert.match(execFileSync(ffprobe,['-v','error','-select_streams','a','-show_entries','stream=codec_name',
      '-of','csv=p=0',output],{encoding:'utf8'}),/^aac\r?\n$/)
    const during = tone(output,4,880)
    assert.ok(during>0.04, `${suffix} is still audible after 4 seconds`)
    assert.ok(tone(output,6.7,880)<during*0.25, `${suffix} fades out at the end`)
    const originalLevel = tone(output,4,330)/tone(picture,4,330)
    assert.ok(originalLevel>0.24 && originalLevel<0.36, `original audio retains about 30% level, got ${originalLevel}`)
  }
})

test('restarting offline preserves online batches and receipts until a matching process resumes them', async () => {
  const pending=await createCut('online-pending','generating')
  pending.productionScope.offline=false
  const shot=pending.storyboard.shots[0]
  shot.status='pending'
  delete shot.output
  await saveProject(pending)

  const revision=await createCut('legacy-online-revision','review_shots')
  // Old confirmed batches lack the offline field. Their accepted orders are still online work.
  const plan=buildRevisionPlan(revision,input,pricing)
  const receipt={threadId:'accepted-thread',runId:'accepted-before-restart',submittedAt:revision.createdAt}
  revision.revision={...plan,status:'running'}
  revision.revisionWork={plan,xyq:pricing,shots:[{...revision.storyboard.shots[2],status:'running',job:receipt,output:undefined}]}
  revision.creditsSpent=24
  await saveProject(revision)

  const root=join(data,'mode-switch')
  const folder=id=>join(root,'projects',id)
  const record=id=>readFile(join(folder(id),'project.json'),'utf8')
  await mkdir(join(root,'projects'),{recursive:true})
  for (const p of [pending,revision]) await rename(join(data,'projects',p.id),folder(p.id))
  function restart(offline, work) {
    execFileSync(process.execPath,['--import','tsx','--input-type=module','-e',work],{
      cwd:new URL('../',import.meta.url),timeout:30_000,
      env:{PATH:process.env.PATH,HOME:root,STUDIO_DATA_DIR:root,STUDIO_OFFLINE:offline?'1':'0',
        XYQ_CLI:process.env.XYQ_CLI,XYQ_ACCESS_KEY:'fake-test-credential-1',FFMPEG_PATH:ffmpeg,FFPROBE_PATH:ffprobe},
    })
  }
  const before=await Promise.all([record(pending.id),record(revision.id),readFile(calls,'utf8'),readFile(queries,'utf8')])
  restart(true,`
    import assert from 'node:assert/strict'
    import { advance, dropKeyframe, retry, recoverRevision, resumeAll } from './server/src/pipeline.ts'
    await resumeAll()
    advance('online-pending')
    await assert.rejects(retry('online-pending'),/在线模式/)
    await assert.rejects(dropKeyframe('online-pending','s1'),/在线模式/)
    await assert.rejects(recoverRevision('legacy-online-revision',${JSON.stringify(plan.id)}),/在线模式/)
  `)
  assert.deepEqual(await Promise.all([record(pending.id),record(revision.id),readFile(calls,'utf8'),readFile(queries,'utf8')]),before)
  await assert.rejects(access(join(folder(pending.id),'shots')),{code:'ENOENT'})
  await assert.rejects(access(join(folder(revision.id),'revisions')),{code:'ENOENT'})
  const resume="import { resumeAll } from './server/src/pipeline.ts'; await resumeAll()"
  restart(false,resume)
  restart(false,resume)
  const resumed=JSON.parse(await record(pending.id))
  assert.equal(resumed.stage,'review_shots')
  assert.equal(resumed.storyboard.shots[0].status,'done')
  const revised=JSON.parse(await record(revision.id))
  assert.equal(revised.revision.status,'applied')
  assert.deepEqual(revised.storyboard.shots[2].job,receipt)
  assert.equal(revised.creditsSpent,24)
  assert.equal((await readFile(calls,'utf8')).slice(before[2].length).trim().split('\n').filter(Boolean).length,1)
  const queried=(await readFile(queries,'utf8')).slice(before[3].length).trim().split('\n').map(line=>JSON.parse(line).run)
  assert.deepEqual(queried.sort(),[receipt.runId,resumed.storyboard.shots[0].job.runId].sort())
})

test('approved first/last frame generation uses only the two reviewed batch images in order', async () => {
  const project = await createCut('first-last-frames', 'storyboard')
  await selectedImage(project, 'first', 'red')
  await selectedImage(project, 'last', 'blue')
  const shot = project.storyboard.shots[0]
  Object.assign(shot, { kind: 'ai_first_frame', frameAssetId: 'first', status: 'pending', output: undefined, attempts: 0 })
  await saveProject(project)
  const before = (await journal(calls)).length
  const initialToken = revisionSnapshot(project, pricing)

  await assert.rejects(editShot(project.id, shot.id, { endFrameAssetId: 'unselected' }))
  await assert.rejects(editShot(project.id, shot.id, { endFrameAssetId: 'first' }))
  const select = expected => editShot(project.id, shot.id, { endFrameAssetId: 'last' }, { endFrameAssetId: expected })
  await select('')
  await assert.rejects(select(''), /其他窗口/)
  await assert.rejects(approveStoryboard(project.id, initialToken), /重新审阅/)
  const cleared = await editShot(project.id, shot.id, { endFrameAssetId: '' }, { endFrameAssetId: 'last' })
  assert.equal(cleared.storyboard.shots[0].endFrameAssetId, undefined)
  assert.equal(cleared.storyboard.shots[0].prompt, shot.prompt)
  const reviewedProject = await select('')
  await approveStoryboard(project.id, revisionSnapshot(reviewedProject, pricing))
  const result = await reviewed(project.id)
  assert.equal(result.storyboard.shots[0].status, 'done', result.storyboard.shots[0].error)
  assert.equal(result.creditsSpent, pricing.creditsPerSecond * shot.duration)
  const submitted = (await journal(calls)).slice(before)
  assert.equal(submitted.length, 1)
  const args = submitted[0]
  assert.equal(args[args.indexOf('--generate-type') + 1], '1')
  assert.deepEqual(args.flatMap((arg, i) => arg === '--image' ? [args[i + 1]] : []),
    ['first', 'last'].map(id => join(DATA_DIR, 'projects', project.id, 'inputs', id, 'frame_16x9.jpg')))
})
