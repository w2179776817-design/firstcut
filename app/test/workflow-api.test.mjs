import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { openAsBlob, readFileSync, watch } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, truncate, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { after, before, test } from 'node:test'
import ffmpegStatic from 'ffmpeg-static'
import ffprobeStatic from 'ffprobe-static'

const ffmpegBin = process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg'
const ffprobeBin = process.env.FFPROBE_PATH || ffprobeStatic.path || 'ffprobe'
const app = fileURLToPath(new URL('..', import.meta.url))
const temp = await realpath(await mkdtemp(join(tmpdir(), 'studio-workflow-api-')))
const data = join(temp, 'data')
const journal = join(temp, 'provider.jsonl')
const operatorFile = join(temp, 'operator.json')
const legacySettings = join(data, 'settings.json')
const operator = {
  image: {apiKey:'fake-test-credential-1',baseUrl:'https://fixture.invalid/v1',model:'gpt-image-2'},
  xyq: {creditsPerSecond:6,concurrency:3,resolution:'720p'},
}
const oldConfig = {
  llm: {provider:'openai_compatible',baseUrl:'https://unused-fixture.invalid/v1',apiKey:'fake-test-credential-2',model:'unused-model'},
  xyq: {creditsPerSecond:999},
}
const password = 'fake-test-credential-3'
const w = '/api/workflow'
const image = join(temp, 'checker.png')
const video = join(temp, 'blue.mp4')
const derived = join(temp, 'synthetic-keyframe.png')
const holdImage = join(temp, 'pause-image')
const holdAnalysis = join(temp, 'pause-analysis')
const holdStoryboard = join(temp, 'pause-storyboard')
let server, closed, origin, cookie, stderr

async function request(path, {method = 'GET', body, anon = false, headers = {}} = {}) {
  const response = await fetch(origin + path, {
    method,
    headers: {...(cookie && !anon ? {cookie} : {}), ...headers},
    body,
    signal: AbortSignal.timeout(25000),
  })
  const value = method === 'HEAD' ? undefined
    : response.headers.get('content-type')?.includes('application/json')
      ? await response.json() : Buffer.from(await response.arrayBuffer())
  return {status: response.status, headers: response.headers, value}
}
const send = (path, body, method = 'POST') => request(path, {
  method, headers: {'content-type': 'application/json'}, body: JSON.stringify(body),
})
function ok(result) {
  assert.ok(result.status >= 200 && result.status < 300, JSON.stringify({status:result.status,value:result.value}).slice(0,500))
  return result.value
}
function refused(result) {
  assert.ok([400,401,403,404,409,413,415,422].includes(result.status), 'expected refusal, got ' + result.status)
}
const get = async path => ok(await request(path))
const post = async (path, body) => ok(await send(path, body))
async function upload(path, source, name, type) {
  const form = new FormData()
  form.append('file', new Blob([await readFile(source)], {type}), name)
  return ok(await request(path, {method:'POST',body:form}))
}
async function providerCalls() {
  return (await readFile(journal,'utf8')).trim().split('\n').filter(Boolean)
}
async function start({recordSubmissions=false, providerCli=join(temp,'provider.cjs')} = {}) {
  const portFinder = createServer()
  portFinder.listen(0,'127.0.0.1')
  await once(portFinder,'listening')
  const port = portFinder.address().port
  await new Promise(resolve => portFinder.close(resolve))
  origin = 'http://127.0.0.1:' + port
  stderr = ''
  server = spawn(process.execPath, ['--require',join(app,'test','workflow-provider-fixture.cjs'),'--import','tsx','server/src/index.ts'], {
    cwd:app,
    env:{
      HOME:temp, PATH:[dirname(process.execPath),'/usr/bin','/bin'].join(':'),
      NODE_ENV:'test', HOST:'127.0.0.1', PORT:String(port),
      STUDIO_PASSWORD:password, STUDIO_DATA_DIR:data, STUDIO_OFFLINE:recordSubmissions ? '0' : '1',
      OPENAI_API_KEY:'fake-test-credential-4', STUDIO_OPERATOR_CONFIG:operatorFile,
      OPENAI_ORG_ID:'fixture-org', OPENAI_PROJECT_ID:'fixture-tenant',
      WORKFLOW_QA_DIRECTOR_LOG:join(temp,'director-stub'),
      FFMPEG_PATH:ffmpegBin, FFPROBE_PATH:ffprobeBin, XYQ_CLI:providerCli,
      WORKFLOW_QA_EGRESS:join(temp,'egress'),
      WORKFLOW_QA_KEYFRAME:derived, WORKFLOW_QA_IMAGE_LOG:join(temp,'image-stub'), TSX_DISABLE_CACHE:'1',
      WORKFLOW_QA_IMAGE_HOLD:holdImage, WORKFLOW_QA_STORYBOARD_HOLD:holdStoryboard, WORKFLOW_QA_ANALYSIS_HOLD:holdAnalysis,
    },
    stdio:['ignore','pipe','pipe'],
  })
  server.stderr.on('data',chunk=>{ stderr = (stderr + chunk).slice(-5000) })
  server.stdout.on('data',chunk=>{ stderr = (stderr + chunk).slice(-5000) })
  closed = once(server,'close')
  for (let i=0;i<180;i++) {
    if (server.exitCode !== null) throw Error('Server exited: '+stderr)
    try {
      const state=await request('/api/projects',{anon:true})
      if (state.status===401) return
    } catch { /* Server has not bound port yet. */ }
    await delay(80)
  }
  throw Error('Server did not become ready: '+stderr)
}
async function stop(signal='SIGTERM') {
  if (!server) return
  server.kill(signal)
  await closed
  server=undefined
}

before(async () => {
  await mkdir(data)
  await writeFile(journal,'')
  await writeFile(join(temp,'image-stub'),'')
  await writeFile(join(temp,'egress'),'')
  await writeFile(join(temp,'director-stub'),'')
  await writeFile(operatorFile,JSON.stringify(operator),{mode:0o600})
  await writeFile(legacySettings,JSON.stringify(oldConfig),{mode:0o600})
  await writeFile(join(temp,'provider.cjs'), '#!/usr/bin/env node\n'+
    "const fs=require('node:fs'),path=require('node:path');\n"+
    "const privateNames=['OPENAI_API_KEY','STUDIO_PASSWORD','STUDIO_OPERATOR_CONFIG','STUDIO_DATA_DIR','WORKFLOW_QA_IMAGE_LOG'];\n"+
    "if (privateNames.some(name=>Object.hasOwn(process.env,name))) {fs.writeFileSync(path.join(__dirname,'unexpected-cli-env'),'present');process.exit(2)}\n"+
    "fs.appendFileSync(path.join(__dirname,'provider.jsonl'),JSON.stringify(process.argv.slice(2))+'\\n');\n"+
    "if (process.argv[2]==='generate-video') console.log('请求返回失败: ret=3'); else console.log(JSON.stringify({logged_in:false}));\n", {mode:0o700})
  for (const [source,color] of [[image,'yellow'],[video,'blue'],[derived,'magenta']]) {
    const codec = source !== video ? ['-frames:v','1','-threads','1'] : ['-t','0.2','-c:v','libx264','-threads','1','-pix_fmt','yuv420p']
    execFileSync(ffmpegBin,['-hide_banner','-loglevel','error','-f','lavfi','-i','color=c='+color+':s=32x32:r=10',...codec,source])
  }
  // Legacy records are generated in the original file format, without workflow fields.
  for (const id of ['legacy-used','legacy-unrelated']) {
    const dir=join(data,'assets',id)
    await mkdir(dir,{recursive:true})
    const file='assets/'+id+'/fixture.png'
    await writeFile(join(data,file),await readFile(image))
    await writeFile(join(dir,'asset.json'),JSON.stringify({
      id,kind:'image',originalName:id+'.png',file,thumb:file,width:32,height:32,createdAt:'2025-01-01T00:00:00Z',
    }))
  }
  const dir=join(data,'projects','legacy-one')
  await mkdir(dir,{recursive:true})
  await writeFile(join(dir,'project.json'),JSON.stringify({
    id:'legacy-one',title:'合成旧项目',createdAt:'2025-01-01T00:00:00Z',updatedAt:'2025-01-01T00:00:00Z',
    brief:{prompt:'旧项目仅选第一张',ratio:'9:16',duration:12,mode:'review',templateId:'auto',assetIds:['legacy-used']},
    stage:'created',creditsSpent:0,log:[],
  }))
  await start()
  const login=await send('/api/login',{password})
  ok(login)
  cookie=login.headers.get('set-cookie').split(';')[0]
})
after(async () => {
  try {
    await stop()
    assert.ok(!(await readdir(temp)).includes('unexpected-cli-env'), 'private application environment leaked to the video provider')
    assert.equal(await readFile(join(temp,'egress'),'utf8'),'','no outgoing provider HTTP attempts')
  } finally { await rm(temp,{recursive:true,force:true}) }
})

test('registered private API and media routes require a studio session, while login stays public', async () => {
  const mediaPath = '/files/assets/legacy-used/fixture.png'
  const nestedMedia = w+'/library/legacy-used/file'
  const privateRoutes = [
    ['GET','/api/health'], ['GET','/api/projects'], ['GET',w+'/work'],
    ['GET','/api/brand-memory'], ['GET','/api/projects/example/export/jianying'],
    ['GET','/api/trial/index/work'], ['POST','/api/trial/owners/work'],
    ['POST',w+'/projects'], ['GET',nestedMedia], ['HEAD',nestedMedia],
    ['GET',mediaPath], ['HEAD',mediaPath],
  ]
  for (const [method,path] of privateRoutes) {
    const result = await request(path, {method,anon:true})
    assert.equal(result.status,401,method+' '+path)
    assert.equal(result.headers.get('cache-control'),'private, no-store')
  }
  const wrong = await request('/api/login', {method:'POST',anon:true,
    headers:{'content-type':'application/json'},body:JSON.stringify({password:'fake-test-credential-5'})})
  assert.equal(wrong.status,401)
  assert.equal(wrong.value.error,'密码不对')
  assert.equal(wrong.headers.get('set-cookie'),null)
  assert.equal(wrong.headers.get('cache-control'),'no-store')
  const login = await request('/api/login', {method:'POST',anon:true,
    headers:{'content-type':'application/json'},body:JSON.stringify({password})})
  assert.equal(login.status,200)
  assert.match(login.headers.get('set-cookie'),/^studio=/)
  assert.equal((await request(mediaPath,{method:'HEAD'})).status,200)
  assert.equal((await request(nestedMedia,{method:'HEAD'})).status,200)
  assert.equal((await request('/api/trial/index/work')).status,200)
})

test('shared-password boundary, legacy explicit selection, and no library fallback or draft pickup on restart', async () => {
  assert.equal((await request(w+'/work',{anon:true})).status,401)
  const old=await get('/api/projects/legacy-one')
  assert.equal(old.stage,'created')
  assert.deepEqual(old.brief.assetIds,['legacy-used'])
  assert.equal((await get('/api/assets')).length,2)
  refused(await send('/api/projects',{prompt:'需要先确认库选择',assetIds:['legacy-used']}))
  const draft=await post('/api/projects',{prompt:'无默认素材的新草稿',mode:'auto'})
  assert.equal(draft.stage,'created')
  assert.deepEqual(draft.brief.assetIds,[])
  assert.equal(draft.creditsSpent,0)
  const facade='/api/projects/'+draft.id
  refused(await send(facade+'/retry',{confirmed:true}))
  refused(await send('/api/projects/legacy-one/approve',{confirmed:true}))
  for (const action of ['retry','approve','redo-storyboard','assemble','keyframes']) {
    refused(await send(facade+'/'+action,{}))
  }
  refused(await request('/files/projects/legacy-one/project.json'))
  refused(await request('/files/assets/legacy-used/asset.json'))
  await stop()
  await start()
  const persisted=await get(facade)
  assert.equal(persisted.stage,'created')
  assert.equal(persisted.creditsSpent,0)
  assert.deepEqual(persisted.brief.assetIds,[])
  assert.deepEqual((await get('/api/projects/legacy-one')).brief.assetIds,['legacy-used'])
  assert.deepEqual(await providerCalls(),[])
})

test('work, two projects, a new conversation and library have independent upload/read/message ownership',async () => {
  const a=await post(w+'/projects',{title:'项目 A'})
  const b=await post(w+'/projects',{title:'项目 B'})
  const chat=await post(w+'/work',{title:'会话一'})
  const fresh=await post(w+'/work',{})
  const project=w+'/projects/'+a.id, other=w+'/projects/'+b.id, work=w+'/work/'+chat.id, empty=w+'/work/'+fresh.id
  const shot=(await upload(work+'/assets',image,'仅会话.png','image/png')).assets[0]
  const clip=(await upload(project+'/assets',video,'仅项目A.mp4','video/mp4')).assets[0]
  const libraryBefore=await get(w+'/library')
  assert.deepEqual(new Set(libraryBefore.map(item=>item.id)),new Set(['legacy-used','legacy-unrelated']))
  assert.deepEqual((await get(empty)).assets,[])
  assert.deepEqual((await get(empty)).messages,[])
  assert.deepEqual((await get(empty)).drafts,[])
  assert.deepEqual((await get(other)).assets,[])
  assert.deepEqual((await request(shot.url)).value,await readFile(image))
  assert.deepEqual((await request(clip.url)).value,await readFile(video))
  assert.equal((await request(shot.url,{anon:true})).status,401)
  for (const [wrong,id] of [[other,clip.id],[empty,shot.id],[project,shot.id],[work,clip.id],[work,'legacy-used']]) {
    refused(await request(wrong+'/assets/'+id+'/file'))
    refused(await send(wrong+'/messages',{text:'应该拒绝',assetIds:[id],requestId:'wrong-'+id}))
  }
  refused(await send(work+'/import-library',{assetIds:['legacy-used'],requestId:'without-confirmation'}))
  refused(await send(work+'/library-suggestions',{assetIds:['legacy-used'],text:'整理建议',requestId:'unchecked'}))
  const imported=await post(work+'/import-library',{assetIds:['legacy-used'],requestId:'import-one',confirmed:true})
  assert.ok(imported)
  const now=await get(work)
  assert.deepEqual(new Set(now.assets.map(x=>x.name)),new Set(['仅会话.png','legacy-used.png']))
  assert.ok(now.assets.every(x=>x.id!=='legacy-used'))
  await post(work+'/library-suggestions',{assetIds:['legacy-used'],text:'整理建议',requestId:'suggest-one',confirmed:true})
  assert.deepEqual(await get(w+'/library'),libraryBefore)
  assert.deepEqual((await get(empty)).messages,[])
  assert.deepEqual((await get(other)).assets,[])
  assert.deepEqual((await get(project)).assets.map(x=>x.id),[clip.id])
  assert.deepEqual(await providerCalls(),[])
})

test('transfer requires confirmation and moves only checked items; preview and concurrent starts create exactly one isolated production',async () => {
  const work=w+'/work/'+(await post(w+'/work',{title:'移交源'})).id
  const a=await post(w+'/projects',{title:'移交目标 A'})
  const b=await post(w+'/projects',{title:'独立项目 B'})
  const project=w+'/projects/'+a.id, other=w+'/projects/'+b.id
  const chosen=(await upload(work+'/assets',image,'checked.png','image/png')).assets[0]
  const skipped=(await upload(work+'/assets',video,'unchecked.mp4','video/mp4')).assets[0]
  const result=await post(work+'/messages',{text:'为打勾的图片写一个脚本',assetIds:[chosen.id],requestId:'write-script'})
  const draft=result.drafts.at(-1)
  assert.ok(draft?.text.includes('脚本'))
  const duplicate=await post(work+'/messages',{text:'为打勾的图片写一个脚本',assetIds:[chosen.id],requestId:'write-script'})
  assert.equal(duplicate.messages.length,result.messages.length)
  const transfer={projectId:a.id,assetIds:[chosen.id],draftIds:[draft.id],requestId:'move-checked'}
  refused(await send(work+'/transfer',transfer))
  assert.deepEqual((await get(project)).assets,[])
  assert.deepEqual((await get(project)).drafts,[])
  await post(work+'/transfer',{...transfer,confirmed:true})
  await post(work+'/transfer',{...transfer,confirmed:true})
  const target=await get(project)
  assert.deepEqual(target.assets.map(v=>v.name),['checked.png'])
  assert.notEqual(target.assets[0].id,chosen.id)
  assert.equal(target.drafts.length,1)
  assert.equal(target.drafts[0].text,draft.text)
  assert.deepEqual(target.runs,[])
  assert.equal((await get(work)).assets.length,2)
  assert.deepEqual((await get(other)).assets,[])
  refused(await request(other+'/assets/'+target.assets[0].id+'/file'))
  const edit=await send(project+'/drafts/'+target.drafts[0].id,{
    title:'审阅稿',text:'用户手工修改的开场',version:target.version,
  },'PATCH')
  ok(edit)
  const second=(await upload(project+'/assets',video,'project-not-selected.mp4','video/mp4')).assets[0]
  const previewBody={prompt:'只使用勾选图片',assetIds:[target.assets[0].id],ratio:'9:16',duration:12,draftId:target.drafts[0].id}
  for (const fromElsewhere of [chosen.id,skipped.id,'legacy-used']) {
    refused(await send(project+'/preview',{...previewBody,assetIds:[fromElsewhere]}))
  }
  const quote=await post(project+'/preview',previewBody)
  assert.deepEqual(quote.assetIds,previewBody.assetIds)
  const before=await get('/api/projects')
  const oldIds=new Set(before.map(p=>p.id))
  refused(await send(project+'/start',{token:quote.token}))
  refused(await send(other+'/start',{token:quote.token,confirmed:true}))
  assert.deepEqual((await get(project)).runs,[])
  assert.deepEqual(await providerCalls(),[])
  const attempts=await Promise.all([1,2].map(()=>send(project+'/start',{token:quote.token,confirmed:true})))
  assert.ok(attempts.some(r=>r.status>=200&&r.status<300),'one start must succeed')
  assert.ok(attempts.every(r=>r.status>=200&&r.status<300||r.status===409),'duplicate must resolve safely')
  const started=await get(project)
  assert.equal(started.runs.length,1)
  const run=started.runs[0]
  assert.ok(run.productionProjectId,'confirmed run links to a legacy-compatible production')
  assert.deepEqual(run.assetIds,previewBody.assetIds)
  assert.ok(!run.assetIds.includes(second.id))
  const prod='/api/projects/'+run.productionProjectId
  const owner='?ownerProjectId='+a.id
  const built=await get(prod+owner)
  assert.equal(built.brief.assetIds.length,1)
  assert.equal(built.creditsSpent,0)
  assert.deepEqual((await get(other)).runs,[])
  assert.equal(oldIds.has(run.productionProjectId),false)
  refused(await request(prod+'?ownerProjectId='+b.id))
  refused(await request(prod+'/assets?ownerProjectId='+b.id))
  assert.equal((await get(prod+'/assets'+owner)).length,1)
  refused(await send(prod+'/retry'+owner,{}))
  assert.equal((await get(project)).runs.length,1)
  assert.deepEqual(await providerCalls(),[])
})

test('legacy project media access honors recorded asset references; metadata files stay private',async () => {
  const project='/api/projects/legacy-one'
  const assets=await get(project+'/assets')
  assert.deepEqual(assets.map(a=>a.id),['legacy-used'])
  const filePath=id=>'assets/'+id+'/fixture.png'
  assert.deepEqual((await request('/files/'+filePath('legacy-used'))).value,await readFile(image))
  refused(await request('/files/projects/legacy-one/project.json'))
  assert.deepEqual((await request(project+'/file?path='+encodeURIComponent(filePath('legacy-used')))).value,await readFile(image))
  refused(await request(project+'/file?path='+encodeURIComponent(filePath('legacy-unrelated'))))
  refused(await request(project+'/file?path='+encodeURIComponent('projects/legacy-one/project.json')))
})

test('library deletion preserves referenced legacy media and serializes with new project creation', async () => {
  const block = await request('/api/assets/legacy-used', {method:'DELETE'})
  assert.equal(block.status,409)
  assert.match(block.value.error,/项目使用/)
  assert.deepEqual(await get('/files/assets/legacy-used/fixture.png'),await readFile(image))

  const [asset] = await upload('/api/assets',image,'library-race.png','image/png')
  assert.equal(asset.ok,true)
  const source = '/api/assets/' + asset.id
  const [creation, removal] = await Promise.all([
    send('/api/projects',{prompt:'同时建立项目',assetIds:[asset.id],confirmed:true}),
    request(source,{method:'DELETE'}),
  ])
  if (creation.status === 200) {
    assert.equal(removal.status,409)
    const root = '/api/projects/' + creation.value.id
    assert.equal((await get(root+'/assets'))[0].id,asset.id)
    ok(await request(root,{method:'DELETE'}))
    ok(await request(source,{method:'DELETE'}))
  } else {
    assert.equal(creation.status,404)
    assert.equal(removal.status,200)
  }
  assert.ok(!(await get('/api/assets')).some(item => item.id === asset.id))
})

test('asset uploads split by count and report only acknowledged files across failed groups', async () => {
  const { uploadOwnerFiles } = await import('../web/src/uploads.ts')
  const project=await post(w+'/projects',{title:'分批素材'})
  const path=w+'/projects/'+project.id
  const png=await readFile(image)
  const files=Array.from({length:9},(_,i)=>new File([png],i+'.png'))
  const sizes=[]
  const sendBatch=async form=>{
    sizes.push(form.getAll('file').length)
    return ok(await request(path+'/assets',{method:'POST',body:form}))
  }
  const eight=await uploadOwnerFiles(files.slice(0,8),sendBatch)
  assert.deepEqual(sizes.splice(0),[8])
  assert.equal(eight.assets.length,8)
  const nine=await uploadOwnerFiles(files,sendBatch)
  assert.deepEqual(sizes.splice(0),[8,1])
  assert.equal(nine.assets.length,9)
  const many=[...files.slice(0,8),new File(['broken'],'bad.png'),...files.slice(1)]
  const partial=await uploadOwnerFiles(many,sendBatch)
  assert.deepEqual(sizes,[8,8,1])
  assert.equal(partial.assets.length,9)
  assert.match(partial.summary,/已导入 9 份。.*8 份未确认导入。.*bad\.png/)
  const saved=await get(path)
  assert.deepEqual(saved.assets.map(a=>a.id),[...eight.assets,...nine.assets,...partial.assets].map(a=>a.id))
})

test('asset endpoints enforce 8 files, 64 MiB per file and 192 MiB per batch inclusively', async () => {
  const owner=await post(w+'/work',{})
  const path=w+'/work/'+owner.id
  const png=await readFile(image)
  const small=new Blob([png],{type:'image/png'})
  // Sparse source files keep these real multipart transfers streaming on disk.
  async function padded(name,size) {
    const file=join(temp,name)
    await writeFile(file,png)
    await truncate(file,size)
    return openAsBlob(file,{type:'image/png'})
  }
  const limit=64*1024*1024
  const full=await padded('64MiB.png',limit)
  const almostFull=await padded('under64MiB.png',limit-png.length+1)
  const tooLarge=await padded('over64MiB.png',limit+1)
  async function sendFiles(url,blobs,unsupportedIndex=-1) {
    const form=new FormData()
    for(const [i,blob] of blobs.entries())form.append('file',blob,'boundary-'+i+(i===unsupportedIndex?'.txt':'.png'))
    return request(url,{method:'POST',body:form})
  }
  for(const url of [path+'/assets','/api/assets']) {
    const previous= url==='/api/assets' ? (await get(url)).length : (await get(path)).assets.length
    const accepted=ok(await sendFiles(url,[full,full,full]))
    if(url==='/api/assets')assert.equal(accepted.filter(a=>a.ok).length,3)
    else assert.deepEqual(accepted.assets.map(a=>a.size),[limit,limit,limit])
    for(const rejected of [Array(9).fill(small),[tooLarge],[full,full,almostFull,small]]) {
      assert.equal((await sendFiles(url,rejected)).status,413)
    }
    if(url==='/api/assets')assert.equal((await sendFiles(url,[full,full,almostFull,small],0)).status,413)
    const after= url==='/api/assets' ? (await get(url)).length : (await get(path)).assets.length
    assert.equal(after,previous+3)
  }
  const { uploadOwnerFiles }=await import('../web/src/uploads.ts')
  const sizes=[]
  const files=[full,tooLarge,full,full,small].map((blob,i)=>new File([blob],'picked-'+i+'.png'))
  const imported=await uploadOwnerFiles(files,form=>{
    sizes.push(form.getAll('file').map(file=>file.size))
    return request(path+'/assets',{method:'POST',body:form}).then(ok)
  })
  assert.deepEqual(sizes,[[limit,limit,limit],[small.size]])
  assert.equal(imported.assets.length,4)
  assert.match(imported.summary,/已导入 4 份。.*1 份未确认导入。.*picked-1\.png.*64 MiB/)
})

test('streaming multipart upload remains bound to its original conversation while another owner commits',async () => {
  const first=await post(w+'/work',{})
  const second=await post(w+'/work',{})
  const root1=w+'/work/'+first.id, root2=w+'/work/'+second.id
  const bytes=await readFile(video)
  const boundary='studio-workflow-boundary'
  const opening=Buffer.from('--'+boundary+'\r\nContent-Disposition: form-data; name="file"; filename="slow.mp4"\r\nContent-Type: video/mp4\r\n\r\n')
  const closing=Buffer.from('\r\n--'+boundary+'--\r\n')
  const socket=httpRequest(origin+root1+'/assets',{method:'POST',headers:{
    cookie, 'Content-Type':'multipart/form-data; boundary='+boundary,
    'Content-Length':opening.length+bytes.length+closing.length,
  }})
  const result=once(socket,'response')
  const offset=Math.floor(bytes.length/2)
  try {
    await new Promise((resolve,reject)=>socket.write(Buffer.concat([opening,bytes.subarray(0,offset)]),err=>err?reject(err):resolve()))
    const quick=await upload(root2+'/assets',image,'quick.png','image/png')
    assert.equal(quick.assets.length,1)
    assert.deepEqual((await get(root2)).assets.map(a=>a.name),['quick.png'])
    assert.deepEqual((await get(root1)).assets,[])
    socket.end(Buffer.concat([bytes.subarray(offset),closing]))
    const [response]=await result
    const chunks=[]
    for await(const chunk of response) chunks.push(chunk)
    assert.equal(response.statusCode,200,Buffer.concat(chunks).toString())
    const uploaded=JSON.parse(Buffer.concat(chunks)).assets[0]
    assert.deepEqual((await request(uploaded.url)).value,bytes)
    assert.deepEqual((await get(root1)).assets.map(a=>a.name),['slow.mp4'])
    assert.deepEqual((await get(root2)).assets.map(a=>a.name),['quick.png'])
    refused(await request(root2+'/assets/'+uploaded.id+'/file'))
  } finally { socket.destroy() }
})

test('field preconditions merge independent storyboard edits and atomically reject stale shot and end card patches',async () => {
  const id='legacy-concurrent-edit'
  const dir=join(data,'projects',id)
  await mkdir(dir)
  const seed=JSON.parse(await readFile(join(data,'projects','legacy-one','project.json'),'utf8'))
  const shot={id:'one',index:0,kind:'local_motion',duration:3,description:'原说明',prompt:'原提示',refAssetIds:[],status:'pending',attempts:0}
  await writeFile(join(dir,'project.json'),JSON.stringify({...seed,id,stage:'storyboard',
    storyboard:{title:'分镜',templateId:'auto',by:'rule',shots:[shot],montages:[]}}))
  const path='/api/projects/'+id
  const editShot = patch => send(path+'/shots/one',patch,'PATCH')
  const editCard = patch => send(path+'/endcard',patch,'PATCH')
  const independent=await Promise.all([
    editShot({description:'新说明',expected:{description:'原说明'}}),
    editShot({caption:'第一版',expected:{caption:''}}),
  ])
  independent.forEach(ok)
  const competing=await Promise.all(['第二版 A','第二版 B'].map(caption => editShot({caption,expected:{caption:'第一版'}})))
  assert.deepEqual(competing.map(r=>r.status).sort(),[200,409])
  const winner=competing.find(r=>r.status===200).value.storyboard.shots[0].caption
  const conflict=competing.find(r=>r.status===409).value
  assert.equal(conflict.code,'edit_conflict')
  assert.equal(conflict.project.storyboard.shots[0].caption,winner)
  assert.equal((await editShot({caption:'旧窗口',description:'不可部分保存',expected:{caption:'第一版',description:'新说明'}})).status,409)
  assert.equal((await editShot({caption:'覆盖',description:'越过比较',expected:{caption:winner}})).status,400)
  assert.equal((await get(path)).storyboard.shots[0].description,'新说明')
  ok(await editCard({enabled:true,expected:{enabled:false}}))
  ok(await editCard({brand:'甲店',expected:{brand:''}}))
  assert.equal((await editCard({brand:'乙店',expected:{brand:''}})).status,409)
  const retry=ok(await editCard({brand:'乙店',expected:{brand:'甲店'}}))
  assert.deepEqual(retry.storyboard.endCard,{enabled:true,slogan:'',brand:'乙店',subline:'',duration:3})
  const oldClient=ok(await editShot({caption:'旧客户端'}))
  assert.equal(oldClient.storyboard.shots[0].caption,'旧客户端')
  assert.equal(oldClient.storyboard.shots[0].description,'新说明')
})

test('stale storyboard approval submits nothing and concurrent approval of the reviewed edit submits once',async () => {
  await stop()
  await start({recordSubmissions:true})
  const a=await post(w+'/projects',{title:'录制供应商入参'})
  const p=w+'/projects/'+a.id
  const checked=(await upload(p+'/assets',image,'收据内.png','image/png')).assets[0]
  const skipped=(await upload(p+'/assets',video,'收据外.mp4','video/mp4')).assets[0]
  const body={prompt:'探店推荐',ratio:'9:16',duration:8,assetIds:[checked.id]}
  const quote=await post(p+'/preview',body)
  refused(await send(p+'/start',{token:quote.token,confirmed:false}))
  assert.deepEqual(await providerCalls(),[])
  const started=await post(p+'/start',{token:quote.token,confirmed:true})
  const run=started.runs[0]
  const path='/api/projects/'+run.productionProjectId
  const owner='?ownerProjectId='+a.id
  async function stage(name) {
    for(let i=0;i<150;i++) {
      const value=await get(path+owner)
      if(value.stage===name) return value
      assert.notEqual(value.stage,'error',value.error)
      await delay(50)
    }
    assert.fail('did not reach '+name)
  }
  const production=await stage('concepts')
  const concept=production.concepts.find(x=>x.templateId==='tandian') ?? production.concepts[0]
  await post(path+'/concept'+owner,{conceptId:concept.id,confirmed:true})
  const board=await stage('storyboard')
  const aiShots=board.storyboard.shots.filter(s=>s.kind.startsWith('ai_'))
  assert.equal(aiShots.length,1)
  assert.equal(board.estimate.credits,24)
  assert.ok(board.storyboardApprovalToken)
  const approval=path+'/approve'+owner
  refused(await send(approval,{confirmed:false,storyboardApprovalToken:board.storyboardApprovalToken}))
  assert.equal((await send(approval,{confirmed:true})).status,409)

  // Another editor changes the quote after the first editor has opened the confirmation dialog.
  ok(await send(path+'/shots/'+aiShots[0].id+owner,{duration:15},'PATCH'))
  const stale=await send(approval,{confirmed:true,storyboardApprovalToken:board.storyboardApprovalToken})
  assert.equal(stale.status,409)
  const edited=await get(path+owner)
  assert.equal(edited.stage,'storyboard')
  assert.equal(edited.estimate.credits,90)
  assert.ok(edited.storyboardApprovalToken)
  assert.notEqual(edited.storyboardApprovalToken,board.storyboardApprovalToken)
  assert.deepEqual(await providerCalls(),[])
  const accepted=await Promise.all([1,2].map(()=>send(approval,{confirmed:true,storyboardApprovalToken:edited.storyboardApprovalToken})))
  assert.deepEqual(accepted.map(x=>x.status).sort(),[200,409])
  const reviewed=await stage('review_shots')
  assert.equal(reviewed.creditsSpent,0,'local fixture rejected generation without a bill')
  const logged=(await providerCalls()).map(line=>JSON.parse(line))
  assert.equal(logged.length,1,'one confirmed storyboard produces one CLI invocation')
  const args=logged[0]
  assert.equal(args[0],'generate-video')
  assert.equal(args[args.indexOf('--duration')+1],'15','the supplier receives the reviewed duration')
  const modelFlag = args.indexOf('--model')
  assert.ok(modelFlag >= 0)
  assert.equal(args[modelFlag+1],'seedance2.0_fast_vision','default video model arrives at the CLI')
  const refs=args.flatMap((v,i)=>v==='--image'?[args[i+1]]:[])
  assert.equal(refs.length,1)
  assert.equal(dirname(refs[0]),join(data,'projects',run.productionProjectId,'inputs',checked.id))
  assert.ok(!args.some(v=>v.includes(skipped.id)))
  assertPixels(refs[0],image)
  const directorTasks = (await readFile(join(temp,'director-stub'),'utf8')).trim().split('\n')
  for (const stage of ['items','concepts','title']) assert.ok(directorTasks.includes(stage),'confirmed production exercised the model '+stage+' fixture')
})

function rgb(file) {
  return execFileSync(ffmpegBin,['-hide_banner','-loglevel','error','-i',file,'-frames:v','1',
    '-vf','scale=1:1','-threads','1','-pix_fmt','rgb24','-f','rawvideo','pipe:1'])
}
function assertPixels(actual,reference) {
  const got=rgb(actual), expected=rgb(reference)
  assert.equal(got.length,3)
  assert.ok(got.every((component,i)=>Math.abs(component-expected[i])<8),
    'expected '+JSON.stringify([...expected])+', got '+JSON.stringify([...got]))
}
async function waitFor(path,predicate) {
  let last
  for(let i=0;i<140;i++) {
    last=await get(path)
    if(predicate(last)) return last
    assert.notEqual(last.stage,'error',last.error)
    await delay(80)
  }
  assert.fail('timed out waiting for production, latest stage '+last?.stage)
}
test('killed production pauses offline and resumes its receipt beside a damaged project without ordering twice', async t => {
  await stop()
  const providerCli = join(temp,'recovery-cli.cjs')
  const cliLog = join(temp,'recovery-cli.jsonl')
  const release = join(temp,'release-recovery-video')
  const damaged = join(data,'projects','damaged-neighbor')
  const config = await readFile(operatorFile)
  t.after(async () => {
    await rm(damaged,{recursive:true,force:true})
    await writeFile(operatorFile,config)
  })
  await writeFile(cliLog,'')
  await writeFile(providerCli, String.raw`#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
const log = path.join(__dirname,'recovery-cli.jsonl')
fs.appendFileSync(log,JSON.stringify(args)+'\n')
if (args[0] === 'generate-video') {
  const n = fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse).filter(call => call[0] === 'generate-video').length
  console.log(JSON.stringify({thread_id:'test-thread',run_id:'test-run-'+n}))
} else if (args[0] === 'query-result') {
  if (fs.existsSync(path.join(__dirname,'release-recovery-video'))) {
    const output = path.join(args[args.indexOf('--download-dir')+1],'video.mp4')
    fs.copyFileSync(path.join(__dirname,'blue.mp4'),output)
    console.log(JSON.stringify({status:'succeeded',videos:[{output_path:output}]}))
  } else console.log(JSON.stringify({status:'running'}))
}
`,{mode:0o700})
  const calls = async () => (await readFile(cliLog,'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse)
  await writeFile(operatorFile,JSON.stringify({...operator,xyq:{...operator.xyq,concurrency:1}}))
  await start({recordSubmissions:true,providerCli})
  const project = await post(w+'/projects',{title:'中断恢复'})
  const root = w+'/projects/'+project.id
  const asset = (await upload(root+'/assets',image,'restart.png','image/png')).assets[0]
  const quote = await post(root+'/preview',{prompt:'两个产品镜头',assetIds:[asset.id]})
  const startRequest = {token:quote.token,confirmed:true}
  const run = (await post(root+'/start',startRequest)).runs[0]
  const base = '/api/projects/'+run.productionProjectId
  const owner = '?ownerProjectId='+project.id
  const record = join(data,'projects',run.productionProjectId,'project.json')
  const ready = await waitFor(base+owner,p=>p.stage==='concepts')
  await post(base+'/concept'+owner,{confirmed:true,conceptId:ready.concepts.find(c=>c.templateId==='tvc').id})
  const board = await waitFor(base+owner,p=>p.stage==='storyboard')
  const approval = {confirmed:true,storyboardApprovalToken:board.storyboardApprovalToken}
  await post(base+'/approve'+owner,approval)
  await waitFor(base+owner,()=>readFileSync(cliLog,'utf8').includes('"query-result"'))
  await stop('SIGKILL')
  const interrupted = await readFile(record)
  const before = JSON.parse(interrupted)
  const [first,second] = before.storyboard.shots
  assert.equal(first.providerState,'accepted')
  assert.equal(first.job.runId,'test-run-1')
  assert.equal(second.status,'pending')
  const atCrash = await calls()
  assert.deepEqual(atCrash.map(call=>call[0]),['generate-video','query-result'])

  await mkdir(damaged)
  await writeFile(join(damaged,'project.json'),'{')
  await start({providerCli})
  assert.ok((await get('/api/projects')).some(p=>p.id==='legacy-one'))
  refused(await send(base+'/retry'+owner,{confirmed:true}))
  await stop()
  assert.deepEqual(await readFile(record),interrupted,'mismatched mode leaves the receipt and pending shot untouched')
  assert.deepEqual(await calls(),atCrash)

  await writeFile(release,'')
  await start({recordSubmissions:true,providerCli})
  const replay = await post(root+'/start',startRequest)
  assert.deepEqual(replay.runs.map(r=>r.productionProjectId),[run.productionProjectId])
  assert.equal((await send(base+'/approve'+owner,approval)).status,409)
  const recovered = await waitFor(base+owner,p=>p.stage==='review_shots')
  assert.ok(recovered.delivery.ready)
  const jobs = JSON.parse(await readFile(record)).storyboard.shots
  assert.deepEqual(jobs[0].job,first.job)
  assert.deepEqual(jobs.map(s=>[s.status,s.attempts,s.job.runId]),[['done',1,'test-run-1'],['done',1,'test-run-2']])
  assert.equal(recovered.creditsSpent,board.estimate.credits)
  const afterRestart = (await calls()).slice(atCrash.length)
  assert.deepEqual(afterRestart.map(call=>call[0]),['query-result','generate-video','query-result'])
  assert.deepEqual(afterRestart.filter(call=>call[0]==='query-result').map(call=>call[call.indexOf('--run-id')+1]),['test-run-1','test-run-2'])
  assert.equal(await readFile(join(damaged,'project.json'),'utf8'),'{')

  await stop()
  await start({recordSubmissions:true,providerCli:join(temp,'missing-cli')})
  await post(base+'/shots/'+first.id+'/reroll'+owner,{confirmed:true})
  const declined = await waitFor(base+owner,p=>p.stage==='review_shots')
  const failed = JSON.parse(await readFile(record)).storyboard.shots[0]
  assert.equal(failed.status,'failed')
  assert.equal(failed.providerState,'not_submitted')
  assert.equal(failed.job,undefined)
  assert.equal(failed.attempts,first.attempts)
  assert.equal(declined.creditsSpent,recovered.creditsSpent)
})

test('a generated storyboard keyframe and unchecked media never replace the selected image at the video supplier boundary',async () => {
  await stop()
  await start({recordSubmissions:true})
  const previousCalls=(await providerCalls()).length
  const a=await post(w+'/projects',{title:'核对派生图片'})
  const root=w+'/projects/'+a.id
  const selected=(await upload(root+'/assets',image,'yellow.png','image/png')).assets[0]
  const extra=(await upload(root+'/assets',derived,'purple-unselected.png','image/png')).assets[0]
  const clip=(await upload(root+'/assets',video,'blue-unselected.mp4','video/mp4')).assets[0]
  const preview=await post(root+'/preview',{prompt:'电视广告',assetIds:[selected.id],ratio:'9:16',duration:12})
  const batch=await post(root+'/start',{confirmed:true,token:preview.token})
  const run=batch.runs[0]
  const base='/api/projects/'+run.productionProjectId
  const owner='?ownerProjectId='+a.id
  const read=base+owner
  const atConcept=await waitFor(read,p=>p.stage==='concepts')
  const concept=atConcept.concepts.find(c=>c.templateId==='tvc')
  assert.ok(concept,'fixture director returns an advertising concept with a selected reference')
  await post(base+'/concept'+owner,{confirmed:true,conceptId:concept.id})
  const storyboard=await waitFor(read,p=>p.stage==='storyboard')
  const refShot=storyboard.storyboard.shots.find(s=>s.kind==='ai_reference')
  assert.ok(refShot)
  assert.equal((await providerCalls()).length,previousCalls)
  refused(await send(base+'/keyframes'+owner,{shotIds:[refShot.id],confirmed:false}))
  assert.equal(await readFile(join(temp,'image-stub'),'utf8'),'')
  await post(base+'/keyframes'+owner,{shotIds:[refShot.id],confirmed:true})
  const withKey=await waitFor(read,p=>{
    const shot=p.storyboard.shots.find(s=>s.id===refShot.id)
    assert.notEqual(shot.keyframeStatus,'failed',shot.keyframeError)
    return shot.keyframeStatus==='done'
  })
  const keyframe=withKey.storyboard.shots.find(s=>s.id===refShot.id).keyframe
  assertPixels(join(data,keyframe),derived)
  assert.equal(await readFile(join(temp,'image-stub'),'utf8'),'edit\n')
  assert.equal((await providerCalls()).length,previousCalls,'the image stub creates no video submission')
  await post(base+'/approve'+owner,{confirmed:true,storyboardApprovalToken:withKey.storyboardApprovalToken})
  const final=await waitFor(read,p=>p.stage==='review_shots')
  const cli=(await providerCalls()).slice(previousCalls).map(line=>JSON.parse(line))
  assert.equal(cli.length,final.storyboard.shots.filter(s=>s.kind.startsWith('ai_')).length)
  assert.ok(cli.length>=2)
  const expectedDir=join(data,'projects',run.productionProjectId,'inputs',selected.id)
  for(const args of cli) {
    assert.equal(args[0],'generate-video')
    const refs=args.flatMap((v,i)=>v==='--image'?[args[i+1]]:[])
    assert.equal(refs.length,1,'only the selected reference reaches the CLI')
    assert.equal(dirname(refs[0]),expectedDir)
    assertPixels(refs[0],image)
    assert.ok(args.every(v=>!v.includes(extra.id) && !v.includes(clip.id) && !v.includes('/keyframes/')))
  }
})

test('restart of an in-flight online director request waits for explicit retry before calling again', async () => {
  await stop()
  await start({recordSubmissions:true})
  const project=await post(w+'/projects',{title:'导演中断恢复'})
  const root=w+'/projects/'+project.id
  const asset=(await upload(root+'/assets',image,'restart-director.png','image/png')).assets[0]
  const preview=await post(root+'/preview',{prompt:'产品短片',ratio:'9:16',duration:8,assetIds:[asset.id]})
  const log=()=>readFileSync(join(temp,'director-stub'),'utf8')
  const owner='?ownerProjectId='+project.id
  let base
  let concept
  for (const [hold,finished] of [[holdAnalysis,'concepts'],[holdStoryboard,'storyboard']]) {
    const before=log()
    await writeFile(hold,'')
    try {
      if (hold === holdAnalysis) {
        const batch=await post(root+'/start',{confirmed:true,token:preview.token})
        base='/api/projects/'+batch.runs[0].productionProjectId
      } else await post(base+'/concept'+owner,{confirmed:true,conceptId:concept})
      await waitFor(base+owner,()=>log()!==before)
      const dispatched=log()
      await stop('SIGKILL')
      await rm(hold)
      await start({recordSubmissions:true})
      const paused=await waitFor(base+owner,p=>p.stage==='error')
      assert.match(paused.error,/可能已经计费/)
      assert.equal(log(),dispatched)
      await post(base+'/retry'+owner,{confirmed:true})
      const result=await waitFor(base+owner,p=>p.stage===finished)
      assert.notEqual(log(),dispatched)
      concept=result.concepts[0].id
    } finally { await rm(hold,{force:true}) }
  }
})

test('late storyboard preview is discarded while a newly confirmed storyboard is still being built', async () => {
  await stop()
  await start({recordSubmissions:true})
  const project=await post(w+'/projects',{title:'重编分镜并发'})
  const root=w+'/projects/'+project.id
  const asset=(await upload(root+'/assets',image,'reference.png','image/png')).assets[0]
  const quote=await post(root+'/preview',{prompt:'产品视频',ratio:'9:16',duration:8,assetIds:[asset.id]})
  const batch=await post(root+'/start',{confirmed:true,token:quote.token})
  const productionId=batch.runs[0].productionProjectId
  const base='/api/projects/'+productionId
  const owner='?ownerProjectId='+project.id
  const read=base+owner
  const concepts=await waitFor(read,p=>p.stage==='concepts')
  await post(base+'/concept'+owner,{confirmed:true,conceptId:concepts.concepts[0].id})
  const board=await waitFor(read,p=>p.stage==='storyboard')
  const shot=board.storyboard.shots.find(s=>s.kind==='ai_reference')
  const imageLog=join(temp,'image-stub')
  const previousEdits=readFileSync(imageLog,'utf8')
  const keyframes=join(data,'projects',productionId,'keyframes')
  try {
    await writeFile(holdImage,'')
    const drawing=await post(base+'/keyframes'+owner,{confirmed:true,shotIds:[shot.id]})
    assert.equal(drawing.storyboard.shots[0].keyframeJobId,undefined)
    await waitFor(read,()=>readFileSync(imageLog,'utf8')!==previousEdits)
    await writeFile(holdStoryboard,'')
    await post(base+'/redo-storyboard'+owner,{confirmed:true})
    await waitFor(read,p=>p.stage==='storyboarding' && !p.storyboard)
    const watcher=watch(keyframes)
    try {
      const wroteImage=once(watcher,'change',{signal:AbortSignal.timeout(4000)})
      await rm(holdImage)
      await wroteImage
      for (let i=0; i<80 && (await readdir(keyframes)).length; i++) await delay(25)
      assert.deepEqual(await readdir(keyframes),[],'the outdated preview file was removed')
      const stillBuilding=await get(read)
      assert.equal(stillBuilding.stage,'storyboarding')
      assert.equal(stillBuilding.storyboard,undefined)
    } finally { watcher.close() }
  } finally {
    await rm(holdImage,{force:true})
    await rm(holdStoryboard,{force:true})
  }
  const rebuilt=await waitFor(read,p=>p.stage==='storyboard')
  assert.ok(rebuilt.storyboard.shots.every(s=>s.id!==shot.id && !s.keyframe))
  await post(base+'/keyframes'+owner,{confirmed:true,shotIds:[rebuilt.storyboard.shots[0].id]})
  const done=await waitFor(read,p=>p.storyboard.shots[0].keyframeStatus==='done')
  assertPixels(join(data,done.storyboard.shots[0].keyframe),derived)
})

test('an older partial publication is reopened for review and repaired through the scoped local-only endpoint', async () => {
  await stop()
  await start({recordSubmissions:true})
  const project=await post(w+'/projects',{title:'补齐旧成片'})
  const root=w+'/projects/'+project.id
  const [first,second]=(await Promise.all([
    upload(root+'/assets',image,'opening.png','image/png'),
    upload(root+'/assets',derived,'missing.png','image/png'),
  ])).map(result=>result.assets[0])
  const quote=await post(root+'/preview',{prompt:'两张商品图都要出场',ratio:'16:9',duration:8,assetIds:[first.id,second.id]})
  const batch=await post(root+'/start',{confirmed:true,token:quote.token})
  const run=batch.runs[0]
  const productionId=run.productionProjectId
  const base='/api/projects/'+productionId
  const owner='?ownerProjectId='+project.id
  const read=base+owner
  await waitFor(read,p=>p.stage==='concepts')

  const folder=join(data,'projects',productionId)
  const oldClip='projects/'+productionId+'/old-clip.mp4'
  const oldFinal='projects/'+productionId+'/old-partial.mp4'
  await writeFile(join(data,oldClip),await readFile(video))
  await writeFile(join(data,oldFinal),await readFile(video))
  const file=join(folder,'project.json')
  const record=JSON.parse(await readFile(file,'utf8'))
  record.stage='done'
  record.final=oldFinal
  record.storyboard={title:'旧版只渲染了开场',templateId:'tandian',by:'rule',shots:[
    {id:'opening',index:0,kind:'local_motion',duration:1,description:'商品开场',prompt:'',refAssetIds:[],
      frameAssetId:first.id,status:'done',output:oldClip,attempts:0},
  ],montages:[
    {id:'product-grid',style:'grid',afterShot:0,duration:2,assetIds:[second.id],status:'failed'},
  ]}
  record.coverage={total:2,covered:1,items:[
    {assetId:first.id,kind:'image',usedIn:['镜头1（原图动效）'],at:0},
    {assetId:second.id,kind:'image',usedIn:['拼图1']},
  ]}
  await writeFile(file,JSON.stringify(record))

  const incomplete=await get(read)
  assert.equal(incomplete.stage,'review_shots')
  assert.equal(incomplete.final,undefined)
  assert.equal(incomplete.delivery.published,false)
  assert.equal(incomplete.delivery.ready,false)
  assert.equal(incomplete.delivery.canRepairLocal,true)
  assert.equal((await get(root)).runs.find(item=>item.id===run.id).status,'review_shots')
  const download=base+'/file'+owner+'&path='+encodeURIComponent(oldFinal)
  assert.equal((await request(download)).status,404)
  await refused(await send(base+'/assemble'+owner,{confirmed:true}))
  await refused(await send(base+'/repair-local'+owner,{confirmed:false}))

  const before=await providerCalls()
  await post(base+'/repair-local'+owner,{confirmed:true})
  const repaired=await waitFor(read,p=>p.stage==='review_shots' && p.delivery?.ready)
  assert.equal(repaired.storyboard.montages[0].status,'done')
  assert.equal(repaired.storyboard.shots[0].output,oldClip)
  assert.equal(repaired.delivery.published,false)
  assert.equal(repaired.creditsSpent,record.creditsSpent)
  assert.deepEqual(await providerCalls(),before)
  assert.deepEqual(await readFile(join(data,oldFinal)),await readFile(video),'partial file remains on disk for inspection')
})

test('process restart reconnects a claimed production and marks an ambiguous start interrupted without resubmission',async () => {
  const project=await post(w+'/projects',{title:'模拟崩溃边界'})
  const root=w+'/projects/'+project.id
  const checked=(await upload(root+'/assets',image,'restart.png','image/png')).assets[0]
  const preview=await post(root+'/preview',{prompt:'恢复确认记录',assetIds:[checked.id],ratio:'9:16',duration:6})
  const started=await post(root+'/start',{token:preview.token,confirmed:true})
  const known=started.runs[0]
  const owner='?ownerProjectId='+project.id
  await waitFor('/api/projects/'+known.productionProjectId+owner,p=>p.stage==='concepts')
  const before=await providerCalls()
  await stop()
  // Model two interrupted writes in the temporary test store while the server is stopped.
  // The first has a verified production file. The second stopped before creating one.
  const meta=join(data,'workflow-v2','projects',project.id,'container.json')
  const box=JSON.parse(await readFile(meta,'utf8'))
  const row=box.runs[0]
  row.status='starting'
  delete row.productionProjectId
  box.runs.push({...row,id:'run-simulated-unknown',token:'fake-test-credential-6',workerEpoch:'old-process'})
  await writeFile(meta,JSON.stringify(box))
  const productionDirs=await readdir(join(data,'projects'))
  await start({recordSubmissions:true})
  const restored=await get(root)
  assert.equal(restored.runs[0].productionProjectId,known.productionProjectId)
  assert.equal(restored.runs[0].status,'concepts')
  assert.equal(restored.runs[1].status,'interrupted')
  assert.equal(restored.runs[1].productionProjectId,undefined)
  for(const token of [preview.token,'fake-test-credential-6']) {
    const replay=await post(root+'/start',{confirmed:true,token})
    assert.deepEqual(replay.runs,restored.runs)
  }
  assert.deepEqual((await readdir(join(data,'projects'))).sort(),productionDirs.sort())
  assert.deepEqual(await providerCalls(),before)
})


test('operator configuration stays server-side across retired settings requests and health polling', async () => {
  await stop()
  await start({recordSubmissions:true})
  const supplied = {
    llm: {provider:'openai_compatible',apiKey:'fake-test-credential-7',baseUrl:'https://client.invalid/v1',model:'client-model'},
    image: {model:'client-image'}, xyq: {creditsPerSecond:998},
  }
  const previousConfig = await readFile(operatorFile,'utf8')
  const previousLegacy = await readFile(legacySettings,'utf8')
  const hidden = ['fake-test-credential-4','fake-test-credential-1','fake-test-credential-2',
    'LNG4','IMG4','OLD4','USER','https://fixture.invalid','https://unused-fixture.invalid','https://client.invalid',
    'openai_compatible','apiKey','baseUrl','STUDIO_OPERATOR_CONFIG',operatorFile]
  function noSecrets(value) {
    const body = JSON.stringify(value)
    for (const marker of hidden) assert.ok(!body.includes(marker), 'unexpected private configuration marker in HTTP response')
  }
  for (const method of ['GET','PUT']) {
    const opts = method === 'PUT' ? {method, headers:{'content-type':'application/json'},body:JSON.stringify(supplied)} : {method}
    const anon = await request('/api/settings',{...opts,anon:true})
    assert.equal(anon.status,401)
    noSecrets(anon.value)
    const authenticated = await request('/api/settings',opts)
    assert.equal(authenticated.status,404)
    noSecrets(authenticated.value)
  }
  assert.equal((await request('/api/health',{anon:true})).status,401)
  const beforeHealth = (await providerCalls()).length
  const [health, ...concurrent] = await Promise.all(Array.from({length: 12}, () => get('/api/health')))
  for (const snapshot of concurrent) assert.deepEqual(snapshot, health)
  assert.deepEqual(await get('/api/health'), health)
  const probes = (await providerCalls()).slice(beforeHealth).map(line => JSON.parse(line)[0]).sort()
  assert.deepEqual(probes, ['get-credit-balance', 'status'])
  const allowed = ['passwordProtected','xyqLoggedIn','balance','llm','imageGen','offline','creditsPerSecond','videoModel','languageModel']
  assert.deepEqual(Object.keys(health).filter(k=>!allowed.includes(k)),[])
  for (const field of ['passwordProtected','xyqLoggedIn','llm','imageGen','offline']) assert.equal(typeof health[field],'boolean',field)
  assert.equal(health.offline,false)
  assert.equal(health.imageGen,true)
  assert.equal(health.llm,true)
  assert.equal(health.creditsPerSecond,operator.xyq.creditsPerSecond)
  assert.equal(health.videoModel,'seedance2.0_fast_vision')
  assert.equal(health.languageModel,'gpt-6.2-sol')
  noSecrets(health)
  assert.equal(await readFile(operatorFile,'utf8'),previousConfig)
  assert.equal(await readFile(legacySettings,'utf8'),previousLegacy)
})

test('music uploads publish only complete, decodable tracks after the whole multipart request finishes',async () => {
  const library='/api/music'
  const dir=join(data,'music')
  const source=join(temp,'streamed-tone.wav')
  execFileSync(ffmpegBin,['-v','error','-f','lavfi','-i','sine=frequency=440:duration=1',source])
  const wav=await readFile(source)
  const [existing]=await upload(library,source,'keep.wav','audio/wav')
  const before=await get(library)
  const original=await readdir(dir)
  const newFiles=async ()=>(await readdir(dir)).filter(id=>!original.includes(id))
  const waitForFiles=async predicate=>{
    for (let i=0;i<200;i++) {
      const files=await newFiles()
      if (predicate(files)) return files
      await delay(20)
    }
    assert.fail('unexpected music directory entries: '+JSON.stringify(await newFiles()))
  }
  const { musicUploadLimits } = await import('../shared/uploadLimits.ts')
  const padding=join(temp,'music-upload-budget.bin')
  await writeFile(padding,'')
  await truncate(padding,musicUploadLimits.batchSize/2)
  const half=await openAsBlob(padding)
  const overBudget=new FormData()
  overBudget.append('file',new Blob([wav]),'first.wav')
  overBudget.append('file',half,'ignored-a.bin')
  overBudget.append('file',half,'ignored-b.bin')
  assert.equal((await request(library,{method:'POST',body:overBudget})).status,413)
  assert.deepEqual(await newFiles(),[])
  const project=await post(w+'/projects',{title:'上传中配乐'})
  const root=w+'/projects/'+project.id
  const asset=(await upload(root+'/assets',image,'source.png','image/png')).assets[0]
  const preview=bgmId=>send(root+'/preview',{prompt:'配乐预检',assetIds:[asset.id],bgmId})
  const boundary='studio-music-upload'
  const headers={'Content-Type':'multipart/form-data; boundary='+boundary}
  const part=name=>Buffer.from('--'+boundary+'\r\nContent-Disposition: form-data; name="file"; filename="'+name+'"\r\nContent-Type: audio/wav\r\n\r\n')
  const socket=httpRequest(origin+library,{method:'POST',headers:{cookie,...headers}})
  socket.on('error',()=>{}) // The client deliberately abandons the incomplete request.
  try {
    socket.write(Buffer.concat([part('first.wav'),wav,Buffer.from('\r\n'),part('second.wav'),wav.subarray(0,32768)]))
    const inflight=await waitForFiles(files=>files.length===2)
    assert.deepEqual(await get(library),before)
    for (const file of inflight) {
      assert.equal((await request('/files/music/'+encodeURIComponent(file))).status,404)
      refused(await preview(file))
    }
    const second=httpRequest(origin+library,{method:'POST',headers:{cookie,...headers}})
    second.on('error',()=>{})
    try {
      second.write(Buffer.concat([part('open.wav'),wav.subarray(0,32768)]))
      await waitForFiles(files=>files.length===3)
      const third=new FormData()
      third.append('file',new Blob([wav]),'later.wav')
      assert.equal((await request(library,{method:'POST',body:third})).status,429)
    } finally { second.destroy() }
  } finally { socket.destroy() }
  await waitForFiles(files=>files.length===0)
  assert.deepEqual(await get(library),before)
  assert.deepEqual(await get('/files/music/'+existing),wav)

  // Both an open file and an incomplete following part lack a closing multipart boundary.
  for (const tail of [Buffer.alloc(0),Buffer.from('\r\n--'+boundary+'\r\n')]) {
    const broken=await request(library,{method:'POST',headers,body:Buffer.concat([part('broken.wav'),wav,tail])})
    assert.equal(broken.status,400,JSON.stringify(broken.value))
    assert.deepEqual(await newFiles(),[])
  }
  for (const invalid of [await readFile(image),wav.subarray(0,Math.floor(wav.length/2)),Buffer.alloc(0)]) {
    const form=new FormData()
    form.append('file',new Blob([wav]),'first.wav')
    form.append('file',new Blob([invalid]),'bad.wav')
    const rejected=await request(library,{method:'POST',body:form})
    assert.equal(rejected.status,422,JSON.stringify(rejected.value))
    assert.deepEqual(await newFiles(),[])
  }
  const interrupted=httpRequest(origin+library,{method:'POST',headers:{cookie,...headers}})
  interrupted.on('error',()=>{})
  try {
    interrupted.write(Buffer.concat([part('crash.wav'),wav.subarray(0,32768)]))
    await waitForFiles(files=>files.length===1)
    await stop('SIGKILL')
  } finally {
    interrupted.destroy()
    if (!server) await start()
  }
  assert.deepEqual(await newFiles(),[])
  assert.deepEqual(await get(library),before)

  const retry=httpRequest(origin+library,{method:'POST',headers:{cookie,...headers}})
  const response=once(retry,'response')
  retry.write(Buffer.concat([part('retry.wav'),wav,Buffer.from('\r\n--'+boundary+'-')]))
  await waitForFiles(files=>files.length===1)
  assert.deepEqual(await get(library),before)
  retry.end('-\r\nepilogue')
  const [reply]=await response
  const chunks=[]
  for await (const chunk of reply) chunks.push(chunk)
  assert.equal(reply.statusCode,200,Buffer.concat(chunks).toString())
  const [id]=JSON.parse(Buffer.concat(chunks).toString())
  assert.deepEqual(await newFiles(),[id])
  assert.deepEqual((await get(library)).filter(row=>row.id===id),[{id,name:'retry.wav',size:wav.length}])
  assert.deepEqual(await get('/files/music/'+id),wav)
  ok(await preview(id))
  for (const ext of ['mp3','m4a','aac']) {
    const encoded=join(temp,'fixture-tone.'+ext)
    execFileSync(ffmpegBin,['-v','error','-i',source,encoded])
    const [track]=await upload(library,encoded,'format.'+ext,'application/octet-stream')
    assert.deepEqual(await get('/files/music/'+track),await readFile(encoded))
  }
})

test('an original project exports its library soundtrack and protects it until the project is removed', async () => {
  const id='original-music-project'
  const source=join(temp,'original-music0.wav')
  execFileSync(ffmpegBin,['-v','error','-f','lavfi','-i','sine=frequency=440:duration=0.3',source])
  const [bgmId]=await upload('/api/music',source,'original.wav','audio/wav')
  const folder=join(data,'projects',id)
  await mkdir(folder)
  await writeFile(join(folder,'clip.mp4'),await readFile(video))
  const record=JSON.stringify({id,title:'老茶馆',stage:'done',createdAt:'2025-01-02T00:00:00Z',
    updatedAt:'2025-01-02T00:00:00Z',creditsSpent:0,log:[],
    brief:{prompt:'剪辑',templateId:'tvc',ratio:'16:9',mode:'review',duration:1,assetIds:[],bgmId},
    storyboard:{title:'老茶馆',templateId:'tvc',montages:[],shots:[{id:'s1',index:0,kind:'source_video',
      duration:0.2,description:'原片',prompt:'',refAssetIds:[],status:'done',attempts:0,output:'projects/'+id+'/clip.mp4'}]}})
  await writeFile(join(folder,'project.json'),record)
  const route='/api/projects/'+id
  const musicRoute='/api/music/'+encodeURIComponent(bgmId)
  const denied=await request(musicRoute,{method:'DELETE'})
  assert.equal(denied.status,409)
  assert.match(denied.value.error,/旧项目/)
  const draft=await request(route+'/export/jianying')
  assert.equal(draft.status,200)
  const archive=join(temp,'original-music-draft.zip')
  await writeFile(archive,draft.value)
  execFileSync('unzip',['-t',archive])
  const root='VideoStudio_'+id+'/'
  assert.deepEqual(execFileSync('unzip',['-p',archive,root+'media/bgm.wav']),await readFile(source))
  const content=JSON.parse(execFileSync('unzip',['-p',archive,root+'draft_content.json']))
  assert.deepEqual(content.tracks.map(track=>track.type),['video','audio'])
  assert.equal(content.tracks[1].segments[0].material_id,content.materials.audios[0].id)
  assert.deepEqual((await readdir(folder)).sort(),['clip.mp4','project.json'])
  assert.equal(await readFile(join(folder,'project.json'),'utf8'),record)
  ok(await request(route,{method:'DELETE'}))
  ok(await request(musicRoute,{method:'DELETE'}))
  assert.equal((await send('/api/projects',{prompt:'旧曲已移除',bgmId,confirmed:true})).status,404)
})

test('confirmed and legacy soundtracks survive library deletion, restart, export and revision', async t => {
  await stop()
  await start()
  const callsBefore=await providerCalls()
  const project=await post(w+'/projects',{title:'已确认配乐'})
  const root=w+'/projects/'+project.id
  const source=join(temp,'silent-picture.mp4')
  const music=join(temp,'reference-tone.wav')
  execFileSync(ffmpegBin,['-v','error','-f','lavfi','-i','testsrc2=size=160x96:rate=24',
    '-t','2','-c:v','libx264','-threads','1','-an',source])
  execFileSync(ffmpegBin,['-v','error','-f','lavfi','-i','sine=frequency=880:duration=1',music])
  const asset=(await upload(root+'/assets',source,'picture.mp4','video/mp4')).assets[0]
  const [bgmId]=await upload('/api/music',music,'tone.wav','audio/wav')
  const brief={prompt:'剪辑原片',assetIds:[asset.id],ratio:'16:9',duration:2,captions:false,bgmId}
  const confirm=async()=>{
    const {token}=await post(root+'/preview',brief)
    const batch=await post(root+'/start',{confirmed:true,token})
    return {id:batch.runs.at(-1).productionProjectId,token}
  }
  const current=await confirm()
  const historical=await confirm()
  const snapshot=id=>join(data,'projects',id,'soundtrack',bgmId)
  const track=await readFile(music)
  assert.deepEqual(await readFile(snapshot(current.id)),track)
  await stop()
  // A pre-upgrade production has only its approved music ID on disk.
  await rm(snapshot(historical.id))
  await start()
  // A migration write failure must leave the shared source intact for a retry.
  await mkdir(snapshot(historical.id))
  assert.equal((await request('/api/music/'+encodeURIComponent(bgmId),{method:'DELETE'})).status,409)
  assert.deepEqual(await get('/files/music/'+encodeURIComponent(bgmId)),track)
  await rm(snapshot(historical.id),{recursive:true})
  ok(await request('/api/music/'+encodeURIComponent(bgmId),{method:'DELETE'}))
  assert.deepEqual(await readFile(snapshot(historical.id)),track)
  assert.equal((await get('/api/music')).some(row=>row.id===bgmId),false)
  assert.equal((await request('/files/music/'+encodeURIComponent(bgmId))).status,404)
  ok(await request('/api/music/'+encodeURIComponent(bgmId),{method:'DELETE'}))
  refused(await send(root+'/preview',brief))
  const replay=await post(root+'/start',{confirmed:true,token:current.token})
  assert.deepEqual(replay.runs.map(r=>r.productionProjectId),[current.id,historical.id])

  const base='/api/projects/'+current.id
  const owner='?ownerProjectId='+project.id
  const read=base+owner
  const concepts=await waitFor(read,p=>p.stage==='concepts')
  await post(base+'/concept'+owner,{confirmed:true,conceptId:concepts.concepts[0].id})
  const board=await waitFor(read,p=>p.stage==='storyboard')
  assert.deepEqual(board.storyboard.shots.map(s=>s.kind),['source_video'])
  await post(base+'/approve'+owner,{confirmed:true,storyboardApprovalToken:board.storyboardApprovalToken})
  await waitFor(read,p=>p.stage==='review_shots' && p.delivery.ready)
  await post(base+'/assemble'+owner,{confirmed:true})
  const first=await waitFor(read,p=>p.stage==='done')

  async function checkDownload(p,name) {
    const path=join(temp,name)
    const bytes=await get(base+'/file'+owner+'&path='+encodeURIComponent(p.final))
    await writeFile(path,bytes)
    const info=JSON.parse(execFileSync(ffprobeBin,['-v','error','-of','json','-show_entries',
      'stream=codec_name:format=duration',path],{encoding:'utf8'}))
    assert.deepEqual(info.streams.map(s=>s.codec_name),['h264','aac'])
    assert.ok(Math.abs(Number(info.format.duration)-2)<0.15)
    // The input picture is silent. Decode a quarter-second of audio and identify the approved 880 Hz tone.
    const samples=execFileSync(ffmpegBin,['-v','error','-ss','0.25','-i',path,
      '-t','0.25','-vn','-ac','1','-ar','8000','-f','f32le','pipe:1'])
    let crossings=0,peak=0,last=0
    for(let i=0;i<samples.length;i+=4) {
      const value=samples.readFloatLE(i)
      if(last<=0 && value>0)crossings++
      peak=Math.max(peak,Math.abs(value))
      last=value
    }
    assert.ok(peak>0.025 && Math.abs(crossings-220)<=2,'expected audible 880 Hz soundtrack')
    t.diagnostic(`${name}: ${bytes.length} bytes, H.264/AAC, ${info.format.duration}s, ${crossings} positive zero crossings in 250 ms`)
  }
  await checkDownload(first,'approved-export.mp4')
  const draftPath = base+'/export/jianying'
  assert.equal((await request(draftPath+'?ownerProjectId=another-owner')).status,404)
  const draft = await request(draftPath+owner)
  ok(draft)
  assert.match(draft.headers.get('content-type'), /^application\/zip/)
  assert.match(draft.headers.get('content-disposition'), /filename\*=UTF-8''/)
  assert.equal(draft.value.readUInt32LE(0), 0x04034b50)
  assert.ok(draft.value.includes(track), 'archive includes the exact confirmed soundtrack after library deletion')
  const plan=await post(base+'/revisions/preview'+owner,{text:'第1镜向中心推近'})
  assert.equal(plan.estimatedCredits,0)
  await post(base+'/revisions/confirm'+owner,{confirmed:true,planId:plan.id})
  const revised=await waitFor(read,p=>{
    assert.notEqual(p.revision?.status,'failed',p.revision?.error)
    return p.revision?.status==='applied'
  })
  assert.notEqual(revised.final,first.final)
  assert.equal(revised.storyboard.shots[0].cameraMotion,'in')
  await checkDownload(revised,'revised-export.mp4')
  assert.equal(revised.creditsSpent,0)
  assert.deepEqual(await providerCalls(),callsBefore)
})

test('deleting a track migrates confirmed studio versions and leaves a pending quote uncharged',async()=>{
  const music=join(temp,'trial-legacy-track.wav')
  execFileSync(ffmpegBin,['-v','error','-f','lavfi','-i','sine=frequency=660:duration=0.5',music])
  const [bgmId]=await upload('/api/music',music,'studio-tone.wav','audio/wav')
  const old=await post('/api/trial/owners/work',{title:'旧对话配乐'})
  const pending=await post('/api/trial/owners/projects',{title:'仅有报价'})
  const first='/api/trial/work/'+old.id, second='/api/trial/projects/'+pending.id
  const input={prompt:'固定镜头',seconds:4,bgmId}
  const quote=await post(first+'/quote',input)
  await post(first+'/confirm',{confirmed:true,quoteId:quote.id,maxCredits:quote.estimatedCredits})
  await waitFor(first,record=>record.versions[0]?.status==='ready')
  const unconfirmed=await post(second+'/quote',input)
  const dest=join(data,'workflow-v2','work',old.id,'trial','soundtrack',bgmId)
  await rm(dest) // A pre-upgrade owner has only the referenced music ID.
  ok(await request('/api/music/'+encodeURIComponent(bgmId),{method:'DELETE'}))
  assert.deepEqual(await readFile(dest),await readFile(music))
  assert.equal((await post(first+'/quote',input)).bgmId,bgmId,'confirmed owner can still use its track')
  const rejected=await send(second+'/confirm',{confirmed:true,quoteId:unconfirmed.id,maxCredits:unconfirmed.estimatedCredits})
  assert.equal(rejected.status,409)
  assert.equal((await get(second)).ledger.length,0)
})
