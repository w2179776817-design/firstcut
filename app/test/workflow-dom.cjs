// React+HTTP acceptance for machines without a display engine. Called by
// workflow-browser.py --dom or --unconfigured-ui. This harness does not measure pixels or emulate a real IME.
const assert = require('node:assert/strict')
const {readFileSync} = require('node:fs')
const {basename} = require('node:path')
const esbuild = require('esbuild')
const {JSDOM, VirtualConsole} = require(process.env.QA_JSDOM || 'jsdom')
const [base, photo, clip, widthText, scenario = 'offline'] = process.argv.slice(2)
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) throw Error('Use the local disposable fixture server')
const width = Number(widthText)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(read, label) {
  for (let i=0; i<300; i++) {
    const value = await read()
    if (value) return value
    await sleep(12)
  }
  throw Error('Timed out: ' + label)
}
function deferred() {
  let resolve
  const promise = new Promise(done => {resolve=done})
  return {promise,resolve}
}

async function main() {
  const bundle = await esbuild.build({
    entryPoints:['web/src/main.tsx'], bundle:true, write:false, format:'iife', platform:'browser',
    jsx:'automatic', loader:{'.css':'empty'}, define:{'process.env.NODE_ENV':'"production"'},
  })
  const virtualConsole = new VirtualConsole()
  const errors = []
  virtualConsole.on('jsdomError', error => errors.push(error.message))
  const dom = new JSDOM('<!doctype html><html lang="zh-CN"><div id="root"></div></html>', {
    url:base + '/#/settings', pretendToBeVisual:true, runScripts:'outside-only', virtualConsole,
  })
  const w = dom.window, d = w.document
  const originalFetch = globalThis.fetch
  let cookie = '', gate
  const writes = [], requests = [], loginResponses = [], storyboardApprovals = []
  const settingsPath = pathname => /^\/api\/settings(?:\/|$)/.test(pathname)
  const configLabel = /工作室设置|导演类型|服务预设|接口地址|服务地址|供应商设置|凭据|密钥|API[ _-]?Key|Base[ _-]?URL|保存设置/i
  function assertNoServiceControls() {
    assert.equal(d.querySelector('a[href^="#/settings"]'), null, 'a service settings route is exposed')
    assert.equal(d.querySelector('input[type=password],input[type=url]'), null, 'a service configuration field is exposed')
    const labels = [...d.querySelectorAll('button,a,label,legend,[aria-label]')].flatMap(el =>
      [el.getAttribute('aria-label'), el.matches('button,a,label,legend') && el.textContent].filter(Boolean))
    assert.deepEqual(labels.filter(value => configLabel.test(value)), [], 'provider control is exposed')
    assert.deepEqual(requests.filter(r => settingsPath(r.pathname)), [], 'the UI accessed service settings')
  }
  w.addEventListener('error', e => errors.push(e.error?.message || e.message))
  w.innerWidth = width; w.innerHeight = 780
  w.matchMedia = q => {
    const max = q.match(/max-width:\s*(\d+)px/), min = q.match(/min-width:\s*(\d+)px/)
    const matches = q.includes('pointer: coarse') || q.includes('prefers-reduced-motion') ||
      (!!(max || min) && (!max || width <= +max[1]) && (!min || width >= +min[1]))
    return {matches, addEventListener(){},removeEventListener(){}}
  }
  w.CSS = {supports:()=>false, escape:s=>s}
  w.HTMLElement.prototype.scrollIntoView = () => {}
  w.scrollTo = () => {}
  w.HTMLElement.prototype.getAnimations = () => []
  w.HTMLCanvasElement.prototype.getContext = () => null
  w.ResizeObserver = class {observe(){} unobserve(){} disconnect(){}}
  w.HTMLElement.prototype.showPopover = function() {}
  w.HTMLElement.prototype.hidePopover = function() {}
  Object.defineProperty(w.HTMLElement.prototype, 'popover', {configurable:true,value:''})
  w.HTMLDialogElement.prototype.showModal = function(){this.open=true}
  w.HTMLDialogElement.prototype.close = function(){this.open=false;this.dispatchEvent(new w.Event('close'))}
  // Use the document's form serializer for controls and Node's multipart body for fetch uploads.
  const BrowserFormData = w.FormData
  w.FormData = class extends globalThis.FormData {
    constructor(form) {
      super()
      if (form) for (const [name,value] of new BrowserFormData(form)) this.append(name,value)
    }
  }
  w.AbortController = globalThis.AbortController
  w.AbortSignal = globalThis.AbortSignal
  w.structuredClone = structuredClone
  w.fetch = async (url, options = {}) => {
    const target = new URL(String(url), base)
    assert.equal(target.origin,base)
    const headers = new Headers(options.headers)
    if (cookie) headers.set('cookie',cookie)
    const method = options.method || 'GET'
    requests.push({method,pathname:target.pathname})
    if (method !== 'GET') writes.push(target.pathname)
    const pause = gate?.path === target.pathname && method === 'POST' &&
      (!gate.file || options.body?.get?.('file')?.name===gate.file) ? gate : undefined
    if (pause?.before) {pause.seen.resolve(); await pause.resume.promise}
    const response = await originalFetch(target,{...options,headers,redirect:'error'})
    if (method === 'POST' && target.pathname.endsWith('/approve'))
      storyboardApprovals.push({token:JSON.parse(options.body).storyboardApprovalToken,status:response.status})
    if (target.pathname === '/api/health' || target.pathname === '/api/login')
      loginResponses.push([method,target.pathname,response.status])
    const setCookie = response.headers.get('set-cookie')
    if (setCookie) cookie = setCookie.split(';')[0]
    if (pause && !pause.before) {pause.seen.resolve(); await pause.resume.promise}
    if (pause) pause.done.resolve()
    if (pause?.loseReply) throw new TypeError('Fixture dropped the upload receipt')
    return response
  }
  require('./xhr-via-fetch.cjs')(w)
  const selector = (s, parent=d) => waitFor(()=>parent.querySelector(s),s)
  const button = (name, parent=d) => waitFor(()=>[...parent.querySelectorAll('button')].find(b=>
    !b.disabled && ((b.getAttribute('aria-label') || b.textContent).trim() === name)),name)
  const check = (name,parent=d) => waitFor(()=>[...parent.querySelectorAll('label')].find(l=>
    l.textContent.includes(name) && l.control?.type === 'checkbox')?.control,'checkbox '+name)
  function input(el, text) {
    const proto = el.tagName==='TEXTAREA' ? w.HTMLTextAreaElement.prototype : w.HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(proto,'value').set.call(el,text)
    el.dispatchEvent(new w.Event('input',{bubbles:true}))
  }
  async function upload(el, files) {
    Object.defineProperty(el,'files',{configurable:true,value:files})
    el.dispatchEvent(new w.Event('change',{bubbles:true}))
  }
  const api = async (path, body) => {
    const response = await w.fetch('/api/workflow'+path,body ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)} : {})
    assert.ok(response.ok, await response.clone().text())
    return response.json()
  }
  const live = (path, predicate) => waitFor(async()=>{
    const doc=await api(path);return predicate(doc) ? doc : undefined
  },path)
  const img = new File([readFileSync(photo)],basename(photo),{type:'image/png'})
  const vid = new File([readFileSync(clip)],basename(clip),{type:'video/mp4'})
  // The home box opens a new work: words and attached files, then one send.
  async function startWork(text, files=[], previous) {
    w.location.hash='/'
    const box=await selector('#sea-brief')
    input(box,text)
    if(files.length) await upload(await selector('input[aria-label="选择图片或视频文件"]'),files)
    ;(await button('开始创作')).click()
    return waitFor(()=>{const id=/^#\/trial\/projects\/([\w-]+)$/.exec(w.location.hash)?.[1];return id&&id!==previous&&id},'new work opened')
  }
  let step = 'initial render'
  try {
    w.eval(bundle.outputFiles[0].text)
    const password = await selector('input[type=password]')
    assert.ok(loginResponses.some(([method,path,status]) => method==='GET' && path==='/api/health' && status===401))
    assert.equal(cookie,'')
    input(password,'test-only-studio-password')
    password.form.requestSubmit()
    await selector('#sea-brief')
    const expectedHome = () => d.querySelector('.sea-create-headline')?.textContent === 'What’s next?' && w.location.hash === '#/'
    await waitFor(expectedHome,'settings bookmark canonicalized to Home')
    assert.ok(loginResponses.some(([method,path,status]) => method==='POST' && path==='/api/login' && status===200))
    assert.ok(loginResponses.some(([method,path,status]) => method==='GET' && path==='/api/health' && status===200))
    assert.ok(cookie.startsWith('studio='))
    assert.deepEqual([...d.querySelectorAll('nav[aria-label="主导航"] a')].map(a=>a.textContent.trim()),
      ['首页','项目','素材库','音乐库'])
    assertNoServiceControls()
    w.location.hash='/projects'
    await selector('#project-search')
    const statusPanel=await selector('#studio-status')
    assert.equal(statusPanel.querySelector('input,select,textarea,form'),null)
    assertNoServiceControls()
    w.location.hash='/settings'
    await waitFor(expectedHome,'authenticated settings bookmark canonicalized to Home')
    assertNoServiceControls()
    if (scenario === 'unconfigured') {
      step = 'unconfigured: the home box still opens a work with the words and files'
      const health = await (await w.fetch('/api/health')).json()
      assert.equal(health.llm, false)
      assert.equal(health.offline, false)
      const idea = '先保留这条想法'
      const id = await startWork(idea, [img, vid])
      const uploaded = await live('/projects/'+id, work => work.assets.length === 2)
      assert.deepEqual(uploaded.assets.map(a => a.name), [img.name, vid.name])
      await waitFor(() => /本次素材\s*2 份/.test(d.querySelector('.trial-write .trial-drawer-trigger')?.textContent || ''), 'both files selected')
      await waitFor(() => d.querySelector('.trial-error[role="alert"]') && d.querySelector('#trial-prompt')?.value === idea, 'director service failure leaves the idea editable')
      assert.equal(d.querySelector('.trial-proposal'), null)
      assert.equal((await (await w.fetch('/api/trial/projects/'+id)).json()).ledger.length, 0)
      assert.deepEqual(writes.filter(path => /\/(messages|quote|references|start|confirm)$/.test(path)), [])
      assertNoServiceControls()
      assert.deepEqual(errors, [])
      console.log('PASS unconfigured UI ' + width + 'px touch DOM: bookmark returned home, four tabs, director failure preserves words and both files, nothing priced or confirmed, zero chat/start/settings requests.')
      return
    }
    step = 'home box: IME guard, then words and files open a new work'
    const other='/projects/'+(await api('/projects',{title:'手机项目 B '+width})).id
    w.location.hash='/'
    const box=await selector('#sea-brief')
    input(box,'手机上做一段咖啡馆早晨的短片')
    const before=writes.length
    box.dispatchEvent(new w.CompositionEvent('compositionstart',{bubbles:true}))
    box.dispatchEvent(new w.KeyboardEvent('keydown',{key:'Enter',isComposing:true,keyCode:229,bubbles:true}))
    box.form.requestSubmit()
    box.dispatchEvent(new w.CompositionEvent('compositionend',{bubbles:true}))
    await sleep(60)
    assert.equal(writes.length,before,'a pending IME candidate must not open a work')
    const first=await startWork('手机上做一段咖啡馆早晨的短片',[img,vid])
    const project='/projects/'+first
    const uploaded=await live(project,x=>x.assets.length===2)
    assert.deepEqual(uploaded.assets.map(x=>x.name),[img.name,vid.name])
    await waitFor(()=>/本次素材\s*2 份/.test(d.querySelector('.trial-write .trial-drawer-trigger')?.textContent||''),'home files selected')
    // Her words are sent at once and answered with a proposal that names its cost; nothing is charged yet.
    await waitFor(()=>d.querySelector('.trial-talk')?.textContent==='手机上做一段咖啡馆早晨的短片','her words shown in the studio')
    await waitFor(()=>[...d.querySelectorAll('.trial-proposal button')].some(b=>/确认参考图并开拍 · \d+ 积分/.test(b.textContent)), 'references ready for inspection')
    assert.equal((await selector('#trial-prompt')).value,'')
    assert.equal((await (await w.fetch('/api/trial/projects/'+first)).json()).ledger.length,0)
    assert.deepEqual(writes.filter(path=>path.endsWith('/messages')),[],'no chat request')
    step='late work creation must not pull her away from where she went'
    gate={path:'/api/trial/owners/projects',before:false,seen:deferred(),resume:deferred(),done:deferred()}
    w.location.hash='/'
    input(await selector('#sea-brief'),'迟到的新作品');(await button('开始创作')).click()
    await gate.seen.promise
    w.location.hash='/assets'
    await selector('.compose-tile')
    gate.resume.resolve();await gate.done.promise;gate=undefined
    await sleep(60)
    assert.equal(w.location.hash,'#/assets')
    step='late multipart into a different work'
    w.location.hash='/trial/projects/'+first
    const drawer=await selector('.trial-write')
    gate={path:'/api/workflow'+project+'/assets',before:true,seen:deferred(),resume:deferred(),done:deferred()}
    await upload(await selector('input[type=file]',drawer),[vid]);await gate.seen.promise
    const second=await startWork('第二个作品',[],first)
    gate.resume.resolve();await gate.done.promise;gate=undefined
    assert.equal((await live(project,x=>x.assets.length===3)).assets[2].name,vid.name)
    assert.deepEqual((await api('/projects/'+second)).assets,[])
    await sleep(30)
    assert.ok(!d.querySelector('.trial-studio').textContent.includes(vid.name))
    step='projects page: new work, then its project page manages files and drafts only'
    w.location.hash='/projects'
    ;(await button('新建作品')).click()
    input(await selector('.trial-create input'),'手机项目 A '+width)
    ;(await button('开始创作')).click()
    const named=await waitFor(()=>/^#\/trial\/projects\/([\w-]+)$/.exec(w.location.hash)?.[1],'named work opened')
    await waitFor(()=>d.querySelector('.trial-top h1')?.textContent==='手机项目 A '+width,'work title')
    ;(await button('返回')).click()
    await waitFor(()=>w.location.hash==='#/projects','back to the projects page')
    assert.ok(named!==first)
    const draft=await api(project+'/drafts',{title:'脚本草稿',text:'早晨开门，咖啡特写',requestId:'draft-'+width})
    assert.equal(draft.drafts.length,1)
    const row=await waitFor(()=>[...d.querySelectorAll('.trial-project-row')].find(r=>r.textContent.includes('手机上做一段咖啡馆早晨的短片')),'work row')
    const manage=[...row.querySelectorAll('a')].find(a=>a.textContent==='项目资料');manage.click()
    await waitFor(()=>w.location.hash==='#/p/'+first,'project page')
    await selector('.project-files')
    ;(await button('品牌记忆')).click()
    const tone=await selector('dialog input[name="visualTone"]')
    input(tone,'自然晨光 '+width)
    ;(await button('保存品牌记忆')).click()
    await waitFor(()=>!d.querySelector('dialog[open]'),'saved brand profile')
    ;(await button('品牌记忆')).click()
    const savedTone=await selector('dialog input[name="visualTone"]')
    assert.equal(savedTone.value,'自然晨光 '+width)
    ;(await button('取消',savedTone.closest('dialog'))).click()
    assert.equal(d.querySelector('#project-prompt'),null,'no production input on the project page')
    assert.ok(![...d.querySelectorAll('button')].some(b=>/发送项目消息|核对制作清单|用作制作提示词/.test(b.textContent)))
    assert.ok([...d.querySelectorAll('a')].some(a=>a.textContent==='继续创作' && a.getAttribute('href')==='#/trial/projects/'+first))
    const summary=await selector('.project-draft summary')
    summary.click()
    const draftField=await selector('.project-draft textarea')
    input(draftField,'编辑后仅在项目内保留')
    ;(await button('保存修改')).click()
    await live(project,x=>x.drafts[0].text==='编辑后仅在项目内保留')
    const libraryName='library-'+width+'.png'
    const form=new FormData()
    form.append('file',img,libraryName)
    const added=await w.fetch('/api/assets',{method:'POST',body:form})
    assert.ok(added.ok && (await added.json())[0].ok)
    ;(await button('从素材库选择')).click()
    const library=await selector('dialog[open]')
    ;(await check(libraryName,library)).click()
    assert.equal((await api(project)).assets.length,3)
    ;(await button('确认加入此项目',library)).click()
    const withLibrary=await live(project,x=>x.assets.length===4)
    assert.equal(withLibrary.assets[3].name,libraryName)
    await waitFor(()=>!d.querySelector('dialog[open]'),'library closed')
    const picker=await selector('input[aria-label="上传项目图片或视频"]')
    await upload(picker,[img])
    await live(project,x=>x.assets.length===5)
    await waitFor(()=>d.querySelectorAll('.project-files li').length===5,'files listed')
    step='earlier production pipeline: a run started before 2a still opens and keeps its guards'
    const audio=new FormData()
    // One silent sample of 8 kHz, mono, 16-bit PCM in a valid WAV container.
    audio.append('file',new Blob([Buffer.from('UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQIAAAAAAA==','base64')],{type:'audio/wav'}),'synthetic-'+width+'.wav')
    const audioUpload=await w.fetch('/api/music',{method:'POST',body:audio})
    assert.ok(audioUpload.ok)
    const [musicId]=await audioUpload.json()
    const brand='合成品牌'+width,endLine='测试片尾'+width
    const imageId=uploaded.assets[0].id
    const preview=await api(project+'/preview',{prompt:'仅选定的青色样片',assetIds:[imageId],ratio:'9:16',duration:0,templateId:'tvc',captions:true,brand,endLine,bgmId:musicId})
    const started=await api(project+'/start',{token:preview.token,confirmed:true})
    const run=(await live(project,x=>x.runs.length===1 && x.runs[0].productionProjectId)).runs[0]
    assert.equal(started.runs.length,1)
    assert.deepEqual(run.assetIds,[imageId])
    const made=await w.fetch('/api/projects/'+run.productionProjectId+'?ownerProjectId='+first)
    assert.ok(made.ok)
    const production=await made.json()
    for (const saved of [run,production.brief]) {
      assert.equal(saved.bgmId,musicId);assert.equal(saved.templateId,'tvc');assert.equal(saved.brand,brand)
      assert.equal(saved.endLine,endLine);assert.equal(saved.captions,true)
    }
    const untouched=await api(other);assert.deepEqual(untouched.assets,[]);assert.deepEqual(untouched.runs,[])
    const projectId=first
    step='review bound production controls'
    w.location.hash='/p/'+projectId+'?run='+run.productionProjectId
    ;(await button('选这个创意')).click()
    let confirmStage=await selector('dialog[open]')
    assert.ok(confirmStage.textContent.includes(img.name) && !confirmStage.textContent.includes(vid.name))
    const readStage=async()=>(await w.fetch('/api/projects/'+run.productionProjectId+'?ownerProjectId='+projectId)).json()
    assert.equal((await readStage()).stage,'concepts')
    ;(await button('选择创意并编排分镜',confirmStage)).click()
    await selector('#studio-board')
    ;[...d.querySelectorAll('button')].find(b=>b.textContent.startsWith('确认生成 · 约')).click()
    confirmStage=await selector('dialog[open]')
    assert.ok(confirmStage.textContent.includes(img.name) && !confirmStage.textContent.includes(vid.name))
    const reviewed=await readStage()
    const shot=reviewed.storyboard.shots[0]
    const description=shot.description+'，换一个构图'
    const edited=await w.fetch('/api/projects/'+run.productionProjectId+'/shots/'+shot.id+'?ownerProjectId='+projectId,{
      method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({description}),
    })
    assert.equal(edited.status,200)
    assert.notEqual((await edited.json()).storyboardApprovalToken,reviewed.storyboardApprovalToken)
    ;(await button('确认生成视频',confirmStage)).click()
    await waitFor(()=>d.querySelector('.shot-description')?.value===description,'updated storyboard shown after stale approval')
    assert.deepEqual(storyboardApprovals,[{token:reviewed.storyboardApprovalToken,status:409}])
    assert.equal(d.querySelector('dialog[open]'),null)
    ;[...d.querySelectorAll('button')].find(b=>b.textContent.startsWith('确认生成 · 约')).click()
    confirmStage=await selector('dialog[open]')
    ;(await button('取消',confirmStage)).click()
    assert.equal((await readStage()).stage,'storyboard')
    assert.equal((await readStage()).creditsSpent,0)
    ;(await button('一句话改片')).click()
    await selector('dialog[open] .revision-input')
    step='move a library item into one chosen project'
    w.location.hash='/assets'
    const entry=await selector('.compose-tile')
    await waitFor(()=>!entry.disabled,'library loaded')
    input(await selector('input[aria-label="搜索素材"]'),libraryName)
    await waitFor(()=>d.querySelector('.media-copy h2')?.textContent===libraryName,'selected library image')
    entry.click()
    const copy=await selector('dialog[open]')
    const dest=await selector('#library-project',copy)
    assert.equal(dest.value,'')
    await waitFor(()=>dest.options.length>1,'project choices')
    dest.value=other.split('/').pop();dest.dispatchEvent(new w.Event('change',{bubbles:true}))
    // Choosing the project and pressing the button that names it is the whole confirmation.
    assert.equal(copy.querySelector('input[type=checkbox]'),null,'no extra consent checkbox')
    assert.deepEqual((await api(other)).assets,[])
    const otherTitle=[...dest.options].find(o=>o.value===dest.value).textContent.split(' · ')[0]
    ;(await button('复制到「'+otherTitle+'」',copy)).click()
    const afterCopy=await live(other,p=>p.assets.length===1)
    assert.equal(afterCopy.assets[0].name,libraryName)
    assert.deepEqual(afterCopy.runs,[])
    assert.equal((await api(project)).assets.length,5)
    if(width===320){
      step='cancel a later upload batch after earlier files have been accepted'
      w.location.hash='/p/'+first
      const picker=await selector('input[aria-label="上传项目图片或视频"]')
      const files=Array.from({length:17},(_,i)=>new File([img],'batch-'+i+'.png',{type:img.type}))
      const path='/api/workflow'+project+'/assets'
      const before=writes.filter(p=>p===path).length
      gate={path,file:files[8].name,before:false,seen:deferred(),resume:deferred(),done:deferred()}
      await upload(picker,files)
      await gate.seen.promise
      ;(await button('取消上传')).click()
      await waitFor(()=>d.querySelector('.project-studio-body [role=status]')?.textContent.includes('已取消上传。已导入 8 份。'),'first batch receipt retained')
      assert.match(d.querySelector('.project-studio-body [role=status]').textContent,/9 份未确认导入/)
      assert.equal((await api(project)).assets.length,5+16,'unacknowledged batch may already be committed')
      assert.equal(d.querySelectorAll('.project-files li').length,5+16,'cancellation reconciles the server list')
      gate.resume.resolve();await gate.done.promise;gate=undefined
      assert.equal(writes.filter(p=>p===path).length-before,2,'cancelled queue sent a subsequent batch or replayed a batch')

      step='a lost upload receipt cannot erase acknowledged files or silently replay a batch'
      w.location.hash='/trial'+other
      const input=await selector('.trial-write input[type=file]')
      const otherPath='/api/workflow'+other+'/assets'
      const priorCount=writes.filter(p=>p===otherPath).length
      gate={path:otherPath,file:files[8].name,loseReply:true,seen:deferred(),resume:deferred(),done:deferred()}
      await upload(input,files)
      await gate.seen.promise;gate.resume.resolve();await gate.done.promise;gate=undefined
      await waitFor(()=>d.querySelector('.trial-notice')?.textContent.includes('已导入 9 份。'),'acknowledged first and last batches')
      assert.match(d.querySelector('.trial-notice').textContent,/8 份未确认导入/)
      assert.equal((await api(other)).assets.length,1+17,'lost a receipt after the server committed')
      assert.match(d.querySelector('.trial-write .trial-drawer-trigger').textContent,/9\s*份/,'selected only acknowledged uploads')
      assert.equal(writes.filter(p=>p===otherPath).length-priorCount,3,'receipt loss replayed an upload')
    }
    console.log('PASS extra: guarded concept & storyboard confirm/cancel; read-only preview; zero credits; destination-named global library copy.')
    assertNoServiceControls()
    console.log('PASS authenticated UI '+width+'px: guest health 401, password login 200, bookmarks return home, four public tabs, read-only status, zero GET/write to settings.')
    assert.deepEqual(errors,[])
    console.log('PASS React DOM + loopback HTTP '+width+'px touch inputs; home box IME, words + files into a new work, late-creation and late-upload races, project page manages files and drafts only.')
  } catch(e) {
    console.error('Failed at',step,w.location.hash,'\n',d.body.textContent.slice(-1100),errors);throw e
  } finally {dom.window.close()}
}
const watchdog=setTimeout(()=>{console.error('DOM test timed out');process.exit(1)},35000)
main().then(()=>clearTimeout(watchdog),err=>{clearTimeout(watchdog);console.error(err);process.exitCode=1})
