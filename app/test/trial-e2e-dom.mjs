// Run through trial-e2e.py. Dispatch real React events and use the application's HTTP routes.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'
import sharp from 'sharp'
import installXhrViaFetch from './xhr-via-fetch.cjs'

const { JSDOM, VirtualConsole } = createRequire(import.meta.url)(process.env.QA_JSDOM || 'jsdom')
const [base, image, video, widthArg, providerJournal] = process.argv.slice(2)
assert.match(base,/^http:\/\/127\.0\.0\.1:\d+$/)
const width = Number(widthArg)
const errors = [], calls = []
const bundle = await build({entryPoints:['web/src/main.tsx'],bundle:true,write:false,format:'iife',
  platform:'browser',jsx:'automatic',loader:{'.css':'empty'},define:{'process.env.NODE_ENV':'"production"'}})
const vc = new VirtualConsole()
vc.on('jsdomError',error=>errors.push(error.message))
const dom = new JSDOM('<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>',
  {url:base+'/#/',pretendToBeVisual:true,runScripts:'outside-only',virtualConsole:vc})
const w = dom.window, d = w.document
let cookie = '', step = 'boot', failNextConfirm = false, failOpen = ''
w.innerWidth = width
w.innerHeight = 780
w.matchMedia = query => ({matches:query.includes('prefers-reduced-motion') || query.includes('pointer: coarse') ||
  (query.includes('max-width') && width<=Number(query.match(/max-width:\s*(\d+)/)?.[1])),
  addEventListener(){},removeEventListener(){}})
w.HTMLElement.prototype.scrollIntoView = ()=>{}
w.HTMLElement.prototype.getAnimations = ()=>[]
w.HTMLElement.prototype.showPopover = function(){ this.dataset.open='true' }
w.HTMLElement.prototype.hidePopover = function(){ delete this.dataset.open }
Object.defineProperty(w.HTMLElement.prototype,'popover',{value:'',configurable:true})
w.HTMLMediaElement.prototype.pause = ()=>{}
w.HTMLDialogElement.prototype.showModal = function(){ this.open=true }
w.HTMLDialogElement.prototype.close = function(){ this.open=false;this.dispatchEvent(new w.Event('close')) }
w.HTMLCanvasElement.prototype.getContext = ()=>null
w.CSS = {supports:()=>false,escape:s=>s}
w.ResizeObserver = class {observe(){} disconnect(){} unobserve(){}}
w.scrollTo = ()=>{}
w.FormData = FormData
w.AbortController = AbortController
w.AbortSignal = AbortSignal
w.structuredClone = structuredClone
w.addEventListener('error',e=>errors.push(String(e.error||e.message)))
w.fetch = async(path,opts={})=>{
  const url = new URL(path,base)
  assert.equal(url.origin,base,'blocked browser egress')
  const headers = new Headers(opts.headers)
  if(cookie)headers.set('cookie',cookie)
  const method = opts.method || 'GET'
  if(method==='GET' && failOpen===url.pathname)
    throw new TypeError('离线测试：制作记录暂不可达')
  if(method!=='GET')calls.push({method,path:url.pathname,body:typeof opts.body==='string'?JSON.parse(opts.body):undefined})
  let res
  try { res = await fetch(url,{...opts,headers,redirect:'error'}) }
  catch(error){ throw new w.Error(error.message+' ('+url.pathname+')') }
  const set = res.headers.get('set-cookie')
  if(set)cookie=set.split(';')[0]
  if(failNextConfirm && url.pathname.endsWith('/confirm') && res.ok){
    failNextConfirm=false
    // The server accepted the confirmed request; the browser never receives this single reply.
    throw new TypeError('离线测试：已确认回包暂不可达')
  }
  return res
}
installXhrViaFetch(w)
async function until(check,label,ms=15000) {
  const end = Date.now()+ms
  while(Date.now()<end){const value=await check();if(value)return value;await delay(40)}
  throw Error('Timed out: '+label+'; '+d.body.textContent.slice(-1200))
}
const sel=(s,parent=d)=>until(()=>parent.querySelector(s),s)
function caption(el){return (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g,' ').trim()}
function controlMatch(el,name){return name instanceof RegExp?name.test(caption(el)):caption(el)===name}
function findAction(name,parent=d){return [...parent.querySelectorAll('button,a')].find(el=>!el.disabled&&controlMatch(el,name))}
async function act(name,parent=d){const el=await until(()=>findAction(name,parent),String(name));el.click();return el}
const dialog=()=>sel('dialog[open]')
async function openAssets(parent=d){
  await act(/^本次素材/,parent)
  return dialog()
}
async function selectChoice(name,option,parent=d){
  await act(name,parent)
  const list=await sel('[role=listbox]')
  await act(option,list)
  await until(()=>!list.isConnected,'choice closed')
}
async function releaseReferenceImages(path,quote) {
  const latest=await live(path,s=>s.quote?.id===quote.id&&s.quote.directorReview?.status==='ready')
  for(const image of latest.quote.directorReview.images){
    const element=await sel('.director-card img[src="'+image.url+'"]')
    const res=await w.fetch(image.url)
    assert.ok(res.ok,'each approval image must be readable')
    const decoded=await sharp(Buffer.from(await res.arrayBuffer())).raw().toBuffer({resolveWithObject:true})
    assert.ok(decoded.info.width>0&&decoded.info.height>0)
    element.dispatchEvent(new w.Event('load'))
  }
}

function fill(el,text){
  const proto=el.tagName==='TEXTAREA'?w.HTMLTextAreaElement.prototype:w.HTMLInputElement.prototype
  Object.getOwnPropertyDescriptor(proto,'value').set.call(el,text)
  el.dispatchEvent(new w.Event('input',{bubbles:true}))
}
async function response(path,data){
  return w.fetch(path,data===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})
}
async function api(path,data){
  const res=await response(path,data)
  assert.ok(res.ok,res.status+': '+(await res.clone().text()).slice(0,250))
  return res.json()
}
const paths=(scope,id)=>({trial:'/api/trial/'+scope+'/'+id,box:'/api/workflow/'+scope+'/'+id})
function live(path,condition,ms=25000){
  return until(async()=>{const s=await api(path);return condition(s)?s:undefined},path,ms)
}
function file(path,type,name=basename(path)){return new File([readFileSync(path)],name,{type})}
function wavFile(name,seconds=0.5,hz=523.25){
  const rate=48000,samples=Math.round(rate*seconds),pcm=Buffer.alloc(44+samples*2)
  pcm.write('RIFF',0);pcm.writeUInt32LE(36+samples*2,4);pcm.write('WAVEfmt ',8);pcm.writeUInt32LE(16,16)
  pcm.writeUInt16LE(1,20);pcm.writeUInt16LE(1,22);pcm.writeUInt32LE(rate,24);pcm.writeUInt32LE(rate*2,28)
  pcm.writeUInt16LE(2,32);pcm.writeUInt16LE(16,34);pcm.write('data',36);pcm.writeUInt32LE(samples*2,40)
  for(let i=0;i<samples;i++)pcm.writeInt16LE(Math.round(Math.sin(2*Math.PI*hz*i/rate)*8000),44+i*2)
  return new File([pcm],name,{type:'audio/wav'})
}
async function verifyMovie(url) {
  const res=await w.fetch(url)
  assert.ok(res.ok,'missing movie '+url)
  const bytes=Buffer.from(await res.arrayBuffer())
  assert.equal(bytes.toString('ascii',4,8),'ftyp')
  const digest=createHash('sha256').update(bytes).digest('hex')
  const fixture=join(dirname(image),digest+'.mp4')
  writeFileSync(fixture,bytes,{mode:0o600})
  const probe=JSON.parse(execFileSync('ffprobe',['-v','error','-show_entries','stream=codec_type,codec_name',
    '-of','json',fixture],{encoding:'utf8'}))
  assert.ok(probe.streams.some(s=>s.codec_type==='video'&&s.codec_name==='h264'))
  assert.ok(probe.streams.some(s=>s.codec_type==='audio'))
  return digest
}
async function reconcile(scope,id) {
  w.location.hash='/'
  await sel('#sea-brief')
  w.location.hash='/trial/'+scope+'/'+id
  await sel('textarea[aria-label="制作需求"]')
}
async function enter(scope) {
  w.location.hash='/'
  const home=await sel('#sea-brief')
  if(scope==='projects'){
    // Every new work starts in the home box: say what to make and send.
    fill(home,'离线试片 '+scope+' '+width)
    await act('开始创作')
  } else {
    // The conversation entrance is retired; its films still open in the same studio.
    const owner=await api('/api/trial/owners/work',{title:'离线试片 '+scope+' '+width})
    w.location.hash='/trial/work/'+owner.id
  }
  const rx=new RegExp('^#/trial/'+scope+'/([\\w-]+)$')
  const id=await until(()=>rx.exec(w.location.hash)?.[1],scope+' created')
  if(scope==='projects'){
    // Words from the home box are sent at once: the studio replies with a proposal, and nothing is charged.
    const first=await sel('.trial-proposal')
    assert.match(first.textContent,/预计.*积分/)
    assert.equal((await api(paths(scope,id).trial)).ledger.length,0)
    await act('取消',first)
    await until(()=>!d.querySelector('.trial-proposal')&&!d.querySelector('.trial-talk'),'proposal set aside')
  }
  return id
}
const proposal=()=>sel('.trial-proposal')
async function say(text){
  fill(await sel('textarea[aria-label="制作需求"]'),text)
  await act('发送')
}
async function confirmQuote(path, editing, dropReply) {
  const quote=(await api(path)).quote
  const panel=await until(()=>{const p=d.querySelector('.trial-proposal');return p&&p.textContent.includes(quote.estimatedCredits+' 积分')&&p},'proposal for the latest quote')
  assert.ok(quote&&Number.isFinite(quote.estimatedCredits))
  assert.ok(panel.textContent.includes('积分'),'quote must show cost')
  // One explicit click confirms, and the button itself states what the click will cost.
  if(quote.directorReview) {
    const drawBtn = findAction('先画分镜参考图再拍', panel)
    if (drawBtn) { drawBtn.click(); await releaseReferenceImages(path,quote) }
    else await releaseReferenceImages(path,quote)
  }
  const button=(quote.directorReview?'确认参考图并开拍':editing?'确认本次修改':'开始制作')+' · '+quote.estimatedCredits+' 积分'
  const before=(await api(path)).ledger.length
  await until(()=>findAction(button,d.querySelector('.trial-proposal')||d),'visible approval button naming estimated credits')
  assert.equal(panel.querySelector('input[type=checkbox]'),null,'no extra consent checkbox')
  await delay(200)
  assert.equal((await api(path)).ledger.length,before,'reviewing a quote must not charge anything')
  failNextConfirm=dropReply
  await act(button,await proposal())
  const s=await live(path,x=>x.ledger.length===before+1)
  const key=s.ledger.find(x=>x.quoteId===quote.id).versionId
  const replay=await api(path+'/confirm',{quoteId:quote.id,maxCredits:quote.estimatedCredits,confirmed:true,...(quote.directorReview?{approvedReferenceQuoteId:quote.id}:{})})
  assert.equal(replay.ledger.filter(x=>x.quoteId===quote.id).length,1,'replay created another receipt')
  assert.equal(replay.versions.filter(x=>x.id===key).length,1)
  return {key,quote}
}

async function scenario(scope) {
  step=scope+' creation'
  const id=await enter(scope)
  const {trial,box}=paths(scope,id)
  const firstState=await api(trial)
  assert.equal(firstState.offline,true)
  assert.deepEqual(firstState.versions,[])
  assert.deepEqual(firstState.ledger,[])
  const sign=(await api(box)).assets
  assert.deepEqual(sign,[])
  const otherScope=scope==='work'?'projects':'work'
  assert.ok([400,403,404,409].includes((await response(paths(otherScope,id).trial)).status))
  const prompt=await sel('textarea[aria-label="制作需求"]')
  const chooser=await sel('input[type=file]')
  Object.defineProperty(chooser,'files',{configurable:true,value:[file(image,'image/png'),file(video,'video/mp4')]})
  chooser.dispatchEvent(new w.Event('change',{bubbles:true}))
  const uploaded=await live(box,x=>x.assets.length===2)
  assert.deepEqual(new Set(uploaded.assets.map(x=>x.kind)),new Set(['video','image']))
  const fileDrawer=await openAssets()
  const imageLabel=await until(()=>[...fileDrawer.querySelectorAll('label')].find(l=>l.textContent.includes(basename(image))),'selected image label')
  const videoLabel=await until(()=>[...fileDrawer.querySelectorAll('label')].find(l=>l.textContent.includes(basename(video))),'unselected video label')
  if(!imageLabel.control.checked)imageLabel.control.click()
  if(videoLabel.control.checked)videoLabel.control.click()
  await act('完成',fileDrawer)
  if(scope==='projects' && width===320) {
    step='conversation refines one proposal'
    await say('拍个杯子视频')
    const vague=await proposal()
    await until(()=>vague.textContent.includes('画幅先按竖屏 9:16'),'assumptions are stated')
    assert.equal(d.querySelector('dialog[open]'),null,'no blocking questions')
    await say('改成方形')
    await until(()=>d.querySelector('.trial-proposal-line')?.textContent.startsWith('1:1'),'a follow-up refines the proposal')
    assert.equal(d.querySelectorAll('.trial-talk .trial-user-bubble').length,2)
    assert.equal((await api(trial)).quote.prompt,'拍个杯子视频','a settings-only message changes settings, not the picture')
    assert.equal(d.querySelector('button[aria-label="画幅"]').dataset.value,'1:1')
    assert.equal((await api(trial)).ledger.length,0)
    await act('取消',await proposal())
    await until(()=>!d.querySelector('.trial-talk'),'cancel starts over')
  }
  step=scope+' create quote'
  await say('写实电影感，竖屏，两镜各四秒。第一镜杯子全景，然后杯沿特写。')
  await proposal()
  await adjustTwoShots(trial)
  const reader=await proposal()
  const before=await api(trial)
  assert.equal(before.quote.ratio,'9:16')
  assert.deepEqual(before.quote.shots.map(s=>s.prompt),['横移看杯子全景','固定机位，特写杯口'])
  assert.equal(before.ledger.length,0)
  assert.equal(before.quote.ownerId,id)
  assert.equal(before.quote.shots.length,2,'test setup must create two distinct shots')
  assert.ok(reader.textContent.includes('积分'))
  const used=before.quote.assetIds
  assert.deepEqual(used,[uploaded.assets.find(x=>x.kind==='image').id])
  const denied=await response(trial+'/confirm',{quoteId:before.quote.id,maxCredits:before.quote.estimatedCredits,confirmed:false})
  assert.ok([400,403,409,422].includes(denied.status))
  if(scope==='projects'){
    const field=await sel('#trial-prompt')
    fill(field,'临时改动，先不确认旧方案')
    await until(()=>findAction('按当前需求更新方案'),'unsent change blocks previous approval')
    assert.equal((await api(trial)).ledger.length,0)
    fill(field,'')
  }
  const {key}=await confirmQuote(trial,false,scope==='work' && width===320)
  if(scope==='projects'){
    const still=await sel('.trial-grid .trial-still-fish')
    assert.ok(still.textContent.includes('>'))
    assert.equal(d.querySelector('.trial-fish-canvas'),null,'reduced-motion status must be static')
    assert.equal((await sel('#trial-prompt')).value,'','the cleared composer must stay empty after confirmation')
    await reconcile(scope,id)
    assert.equal((await sel('#trial-prompt')).value,'','cleared text reappeared after reopening the studio')
  }
  if(scope==='work' && width===320)await reconcile(scope,id)
  step=scope+' ready media'
  const finished=await live(trial,s=>s.versions.find(v=>v.id===key)?.status==='ready',90000)
  const original=finished.versions.find(v=>v.id===key)
  assert.equal(original.shots.length,2)
  assert.equal(finished.ledger[0].actualCredits,0)
  const originalMovie=await verifyMovie(original.finalUrl)
  const unchanged=await verifyMovie(original.shots[0].url)
  if(!finished.currentVersionId)await chooseVersion(trial,key)
  await until(()=>[...d.querySelectorAll('[aria-label="预览镜头 02"]')].length,'two shot cards')
  const draft=await sel('.trial-write:not([hidden])')
  const unsent='留给下一版的创作草稿'
  assert.equal(draft.querySelector('#trial-prompt').value,'')
  fill(draft.querySelector('#trial-prompt'),unsent)
  const draftAssets=await openAssets(draft)
  const imageCheck=sheet=>[...sheet.querySelectorAll('label')].find(l=>l.textContent.includes(basename(image))).control
  if(scope==='work' && width===320){if(!imageCheck(draftAssets).checked)imageCheck(draftAssets).click()}
  else assert.equal(imageCheck(draftAssets).checked,true)
  const purpose=basename(image)+'的用途'
  await selectChoice(purpose,'风格参考',draftAssets)
  if(draftAssets.isConnected)await act('完成',draftAssets)
  await selectChoice('画幅',/^4:3/,draft)
  await selectChoice('时长','15 秒',draft)
  async function assertDraftRestored() {
    assert.equal(d.querySelector('.trial-write:not([hidden])'),draft)
    assert.equal(draft.querySelector('#trial-prompt').value,unsent)
    assert.equal(draft.querySelector('button[aria-label="画幅"]').dataset.value,'4:3')
    assert.equal(draft.querySelector('button[aria-label="时长"]').dataset.value,'15')
    const sheet=await openAssets(draft)
    assert.equal(imageCheck(sheet).checked,true)
    assert.equal(sheet.querySelector('button[aria-label="'+purpose+'"]').dataset.value,'style')
    await act('完成',sheet)
  }
  const link=await sel('[aria-label="预览镜头 02"]')
  await until(()=>link.querySelector('img'),'shot poster',20000)
  link.click()
  const player=await dialog()
  assert.ok(player.querySelector('video[controls]'),'second shot player unavailable')
  assert.ok(player.querySelector('a[download]'),'download missing')
  await act(/^改这段/,player)
  const shotEditor=await sel('.trial-edit')
  assert.equal(draft.hidden,true,'inactive creation composer must be hidden')
  await act('取消修改',shotEditor)
  await until(()=>!d.querySelector('.trial-edit'),'return from shot editing')
  await assertDraftRestored()
  link.click()
  await act(/^改这段/,await dialog())
  step=scope+' target shot edit'
  await configureEdit()
  await act('核对修改清单')
  const review=(await api(trial)).quote
  assert.deepEqual(review.affectedShotIds,[original.shots[1].id])
  const editing=await confirmQuote(trial,true,false)
  await until(()=>!d.querySelector('.trial-edit'),'return from confirmed shot edit')
  await assertDraftRestored()
  const changed=await live(trial,s=>s.versions.find(v=>v.id===editing.key)?.status==='ready',90000)
  const version=changed.versions.find(v=>v.id===editing.key)
  assert.equal(version.parentId,original.id)
  assert.equal(changed.currentVersionId,original.id,'candidate must not auto-adopt')
  assert.equal(await verifyMovie(version.shots[0].url),unchanged,'untouched first shot changed')
  assert.equal(await verifyMovie(original.finalUrl),originalMovie)
  await verifyMovie(version.finalUrl)
  const candidate=await sel('#trial-v-'+version.id)
  await act('对比原版',candidate)
  const comparison=await dialog()
  const previewUrl=()=>comparison.querySelector('video[controls]')?.getAttribute('src')
  await until(()=>previewUrl()===version.finalUrl,'new cut before adoption')
  await act('原版',comparison)
  await until(()=>previewUrl()===original.finalUrl,'original side of comparison')
  await act('新版',comparison)
  await until(()=>previewUrl()===version.finalUrl,'revision side of comparison')
  await act('关闭窗口',comparison)
  step=scope+' adopt / restore'
  await chooseVersion(trial,version.id,original.id)
  const done=await api(trial)
  assert.equal(done.ledger.length,2,'version selection charged another generation')
  assert.ok(done.ledger.every(line=>line.actualCredits===0))
  assert.equal(await verifyMovie(done.versions.find(v=>v.id===done.currentVersionId).finalUrl),originalMovie)
  let charges=2
  if(scope==='projects'){
    step=scope+' free edit applies at once'
    const count=done.versions.length
    await act('改这段 · 镜头 01',await sel('#trial-v-'+done.currentVersionId))
    const form=await sel('[aria-label="局部修改"]')
    await selectChoice('修改方式',/字幕/,form)
    fill(await sel('textarea',form),'早安')
    await act('应用修改',form)
    const after=await live(trial,s=>s.versions.length===count+1)
    assert.equal(d.querySelector('.trial-proposal'),null,'a free edit needs no confirmation')
    assert.equal(after.versions.at(-1).operation,'caption')
    assert.equal(after.ledger.at(-1).estimatedCredits,0)
    await until(()=>!d.querySelector('.trial-edit'),'editor closes after a free edit')
    await assertDraftRestored()
    step=scope+' talking edits'
    const settled=()=>live(trial,s=>s.versions.at(-1).status==='ready',90000)
    await settled()
    const made=(await api(trial)).versions.length
    // Naming the shot and the change in one sentence applies a free change at once, to the newest version.
    await say('第 2 镜字幕改成「晚安」')
    let latest=await live(trial,s=>s.versions.length===made+1)
    assert.equal(latest.versions.at(-1).operation,'caption')
    assert.equal(latest.versions.at(-1).parentId,latest.versions.at(-2).id)
    assert.equal(latest.versions.at(-1).shots[1].caption,'晚安')
    assert.equal(latest.versions.at(-1).prompt,'第 2 镜字幕改成「晚安」','the version keeps her words')
    assert.equal(d.querySelector('.trial-proposal'),null,'a free change needs no confirmation')
    await settled()
    // Without a shot the studio asks which one; picking it completes her sentence.
    await say('把字幕去掉')
    const ask=await sel('.trial-reply-options')
    assert.ok([...d.querySelectorAll('.trial-reply-text')].some(el=>el.textContent==='要改哪一镜？'))
    await act(/^02/,ask)
    latest=await live(trial,s=>s.versions.length===made+2)
    assert.equal(latest.versions.at(-1).shots[1].caption,'')
    await settled()
    // Regenerating a shot is priced first; setting it aside charges nothing.
    await say('第 1 镜换成俯拍')
    const paid=await proposal()
    assert.match(paid.textContent,/基于版本 \d+/)
    const pending=(await api(trial)).quote
    const drawBtn = findAction('先画分镜参考图再拍', paid)
    if (drawBtn) drawBtn.click()
    await releaseReferenceImages(trial,pending)
    await until(()=>findAction(/^确认参考图并开拍 · \d+ 积分$/,paid),'the confirm button names the cost')
    const ledger=(await api(trial)).ledger.length
    await act('取消',paid)
    assert.equal((await api(trial)).ledger.length,ledger)
    await say('第 9 镜换成特写')
    await until(()=>/只有 2 个镜头/.test(d.body.textContent),'a shot that does not exist is explained')
    charges=5
    if(width===390){
      step=scope+' phase2c endcard, music, >8 upload and library auto-pick'
      const mfd=new w.FormData();mfd.append('files',wavFile('晨光钢琴.wav'))
      assert.ok((await w.fetch('/api/music',{method:'POST',body:mfd})).ok,'upload music')
      const afd=new w.FormData()
      afd.append('files',file(image,'image/png','招牌桂花拿铁.png'))
      afd.append('files',file(image,'image/png','茶馆门头.png'))
      assert.ok((await w.fetch('/api/assets',{method:'POST',body:afd})).ok,'seed library')
      await reconcile(scope,id)
      const countBefore=(await api(trial)).versions.length
      await say('片尾改成：秋日茶馆 · 桂花拿铁上市')
      let packed=await live(trial,s=>s.versions.length===countBefore+1)
      assert.equal(packed.versions.at(-1).operation,'endcard')
      assert.deepEqual(packed.versions.at(-1).endCard,{brand:'秋日茶馆',endLine:'桂花拿铁上市',seconds:2.5})
      assert.equal(d.querySelector('.trial-proposal'),null,'endcard edit is 0 credits and immediate')
      await settled()
      assert.ok((await sel('#trial-v-'+packed.versions.at(-1).id+' .trial-final-tile figcaption')).textContent.includes('10.5 秒'),'final tile duration includes endcard tail')
      await verifyMovie((await api(trial)).versions.at(-1).finalUrl)
      await say('配乐换成「晨光钢琴」')
      packed=await live(trial,s=>s.versions.length===countBefore+2)
      assert.equal(packed.versions.at(-1).operation,'music')
      assert.equal(packed.versions.at(-1).bgmName,'晨光钢琴.wav')
      assert.equal(d.querySelector('.trial-proposal'),null,'music edit is 0 credits and immediate')
      await settled()
      assert.ok((await sel('#trial-v-'+packed.versions.at(-1).id+' .trial-final-tile figcaption')).textContent.includes('10.5 秒'),'final tile duration includes endcard tail')
      await verifyMovie((await api(trial)).versions.at(-1).finalUrl)
      charges=7
      const writeBox=await sel('.trial-write:not([hidden])')
      fill(writeBox.querySelector('#trial-prompt'),'桂花拿铁探店种草')
      const pickSheet=await openAssets(writeBox)
      await act('从素材库导入',pickSheet)
      await act('按需求自动挑图',pickSheet)
      await until(()=>pickSheet.textContent.includes('挑出 2 份素材'),'auto-pick note')
      assert.equal((await api(box)).assets.length,2,'auto-pick never mutates container before confirm')
      await act('确认导入 2 份',pickSheet)
      await live(box,s=>s.assets.length===4)
      const batchChooser=writeBox.querySelector('input[aria-label="上传本次素材"]')
      Object.defineProperty(batchChooser,'files',{configurable:true,value:Array.from({length:9},(_,i)=>file(image,'image/png',`多图测试-${i+1}.png`))})
      batchChooser.dispatchEvent(new w.Event('change',{bubbles:true}))
      await live(box,s=>s.assets.length===13)
      const activeSheet=await until(()=>d.querySelector('dialog[open]') || findAction(/^本次素材/,writeBox),'current selection')
      const selected=activeSheet.tagName==='DIALOG'?activeSheet:await openAssets(writeBox)
      await until(()=>selected.textContent.includes('每镜最多 8 份'),'>8 assets guidance')
      await act('完成',selected)
      fill(writeBox.querySelector('#trial-prompt'),'')
    }
  }
  console.log('PASS',scope,width+'px DOM','conversation proposal, two-shot MP4, scoped upload, quote/confirm/replay, one-shot change, preserved draft, untouched footage, adopt and rollback'+(scope==='projects'?', free edit applied at once, talking edits (free, asked, priced, explained)':''))
  return {scope,id,trial,box,charges}
}

async function adjustTwoShots(trial){
  const card=await proposal()
  const before=(await api(trial)).quote.id
  await act('调整',card)
  const rows=await until(()=>{const all=card.querySelectorAll('.trial-plan-row');return all.length===2&&all},'two editable shot rows')
  for(const [i,row] of [...rows].entries()){
    fill(row.querySelector('textarea'),i?'固定机位，特写杯口':'横移看杯子全景')
    fill(row.querySelector('input[type=number]'),'4')
  }
  await act('按调整重新估价',card)
  await live(trial,s=>s.quote&&s.quote.id!==before)
}
async function configureEdit(){
  const form=await sel('[aria-label="局部修改"]')
  assert.match(form.querySelector('h2').textContent,/镜头 02/)
  fill(await sel('textarea',form),'只把第二镜改为缓慢拉近杯沿，保留第一镜。')
}
async function chooseVersion(path,after,original){
  for(const id of [after,original].filter(Boolean)){
    const row=await sel('#trial-v-'+id)
    await act('采用此版本',row)
    const sheet=await dialog()
    assert.ok(sheet.textContent.includes('采用'))
    await act('确认采用',sheet)
    await live(path,s=>s.currentVersionId===id)
    await until(()=>!d.querySelector('dialog[open]'),'adopt acknowledged')
  }
}
async function oldProject(){
  const old=await api('/api/projects',{prompt:'旧版验收笔记 '+width,assetIds:[],mode:'review'})
  w.location.hash='/projects'
  const target=await sel('a[href="#/p/'+old.id+'"]')
  assert.match(target.textContent,/旧版验收笔记/)
  target.click()
  const legacy=await api('/api/projects/'+old.id)
  assert.equal(legacy.brief.prompt,'旧版验收笔记 '+width)
  await until(()=>w.location.hash==='#/p/'+old.id && d.body.textContent.includes('旧版验收笔记'),'legacy project UI')
  assert.equal(legacy.creditsSpent,0)
}
function sampleLocalMovie(path){
  const pixel=execFileSync('ffmpeg',['-v','error','-i',path,'-vf','crop=2:2:(iw-2)/2:(ih-2)/2,scale=1:1',
    '-frames:v','1','-f','rawvideo','-pix_fmt','rgb24','pipe:1'])
  const audio=execFileSync('ffmpeg',['-v','error','-ss','0.25','-i',path,'-t','0.25','-vn',
    '-ac','1','-ar','8000','-f','s16le','pipe:1'])
  assert.equal(pixel.length,3)
  const n=audio.length/2
  assert.ok(n>=1900,'missing source audio')
  let crossings=0, power=0, last=0
  for(let i=0;i<n;i++){
    const v=audio.readInt16LE(i*2)
    if(i && last<=0 && v>0)crossings++
    power+=v*v
    last=v
  }
  assert.ok(Math.sqrt(power/n)>300,'source audio was silenced')
  return {rgb:[...pixel],hz:8000*crossings/n}
}
async function localMovieCase(journal){
  step='local video upload, confirmation and finished playback'
  const baseline=readFileSync(journal,'utf8')
  const id=await enter('work'), {trial,box}=paths('work',id)
  const prompt=await sel('textarea[aria-label="制作需求"]')
  fill(prompt,'写实固定机位，保留红色卡片和原片声音，竖屏剪一镜 1 秒。')
  const chooser=await sel('input[aria-label="上传本次素材"]')
  Object.defineProperty(chooser,'files',{configurable:true,value:[file(video,'video/mp4')]})
  chooser.dispatchEvent(new w.Event('change',{bubbles:true}))
  const boxState=await live(box,s=>s.assets.length===1)
  const asset=boxState.assets[0]
  assert.equal(asset.kind,'video')
  const drawer=await openAssets()
  const checkbox=await sel('.trial-ref input[type=checkbox]',drawer)
  if(!checkbox.checked)checkbox.click()
  const role=await sel('button[aria-label="'+asset.name+'的用途"]',drawer)
  assert.equal(role.dataset.value,'reference')
  await selectChoice(asset.name+'的用途',/^本地原片/,drawer)
  if(drawer.isConnected)await act('完成',drawer)
  await act('发送')
  const sheet=await proposal()
  assert.ok(sheet.textContent.includes(asset.name)&&/0\s*(?:视频)?积分/.test(sheet.textContent))
  const {quote,ledger}=await api(trial)
  assert.equal(ledger.length,0)
  assert.equal(quote.estimatedCredits,0)
  assert.deepEqual(quote.assetIds,[asset.id])
  assert.equal(quote.shots.length,1)
  assert.equal(quote.shots[0].localVideoId,asset.id)
  assert.equal(quote.shots[0].providerSeconds,0)
  assert.equal(quote.shots[0].sourceFrames,36)
  const {key}=await confirmQuote(trial,false,false)
  const s=await live(trial,state=>state.versions.find(v=>v.id===key)?.status==='ready',90000)
  const v=s.versions.find(v=>v.id===key)
  assert.equal(s.ledger.length,1)
  assert.equal(s.ledger[0].actualCredits,0)
  assert.equal(v.shots[0].timelineFrames,24)
  const row=await sel('#trial-v-'+key)
  const shotButton=await sel('[aria-label="预览镜头 01"]',row)
  await until(()=>shotButton.querySelector('img'),'local footage poster')
  shotButton.click()
  const player=await dialog()
  assert.ok(player.querySelector('video[controls]')&&player.querySelector('a[download]'))
  const digest=await verifyMovie(v.finalUrl)
  const original=sampleLocalMovie(video), final=sampleLocalMovie(join(dirname(image),digest+'.mp4'))
  assert.ok(original.rgb[0]>225&&original.rgb[1]<20&&original.rgb[2]<20)
  assert.ok(final.rgb.every((c,i)=>Math.abs(c-original.rgb[i])<=16),'selected clip pixels missing')
  assert.ok(Math.abs(original.hz-660)<=8&&Math.abs(final.hz-original.hz)<=8,'selected clip tone missing')
  assert.equal(readFileSync(journal,'utf8'),baseline,'local workflow contacted provider CLI')
  console.log('PASS local-only UI upload, explicit local role and confirmation, 0 estimated/actual credits, 0 CLI calls, decoded selected red frame and 660 Hz audio')
}
async function outcomeCards(journal) {
  const records=()=>readFileSync(journal,'utf8').trim().split('\n').filter(Boolean).map(x=>JSON.parse(x))
  for(const [scope,status,marker] of [['projects','failed','拒绝样片'],['work','unknown','回执样片']]) {
    step=scope+' provider '+status
    const id=await enter(scope), {trial}=paths(scope,id)
    const s=await api(trial)
    assert.equal(s.offline,false,'exercise actual CLI path with pinned local recorder')
    const prompt='写实电影感。用固定机位拍摄'+marker+'，一镜 4 秒。'
    await say(prompt)
    await proposal()
    const result=await confirmQuote(trial,false,false)
    const state=await live(trial,s=>s.versions.find(v=>v.id===result.key)?.status===status)
    const version=state.versions[0]
    const label=status==='unknown'?'待核对':'失败'
    const card=await until(()=>d.querySelector('article[aria-label="版本 1 · '+label+'"]'),'visible '+label+' card')
    assert.equal(card.querySelector('.trial-play,video,a[download]'),null)
    assert.equal(state.ledger.length,1)
    assert.equal(state.ledger[0].actualCredits,status==='unknown'?null:0)
    assert.equal(state.ledger[0].status,status==='unknown'?'unknown':'released')
    assert.equal(version.finalUrl,undefined)
    assert.equal(version.shots[0].url,undefined)
    assert.equal((await response(trial+'/file/'+version.id+'/final')).status,404)
    await act('预览镜头 01',card)
    const panel=await dialog()
    assert.ok(panel.textContent.includes(label))
    assert.equal(panel.querySelector('video,a[download]'),null)
    await act('关闭窗口',panel)
    if(status==='failed'){
      await act('以原需求重新起草',card)
      assert.equal((await sel('textarea[aria-label="制作需求"]')).value,prompt)
      assert.equal((await api(trial)).ledger.length,1)
      assert.equal(records().filter(r=>r.cmd==='generate-video').length,1)
    }else{
      const before=records().filter(r=>r.cmd==='query-result').length
      assert.equal(before,1)
      await act('核对原任务状态',card)
      await until(()=>records().filter(r=>r.cmd==='query-result').length>before,'original receipt queried again')
      const refreshed=await live(trial,s=>s.versions[0].status==='unknown')
      assert.equal(refreshed.ledger.length,1)
      assert.equal(refreshed.ledger[0].actualCredits,null)
      assert.equal(refreshed.ledger[0].quoteId,result.quote.id)
      const submits=records().filter(r=>r.cmd==='generate-video')
      assert.deepEqual(submits.map(r=>r.reject),[true,false])
      const queries=records().filter(r=>r.cmd==='query-result')
      assert.equal(queries.length,2)
      assert.ok(queries.every(r=>r.thread==='trial-receipt-1'&&r.run==='trial-receipt-2'))
    }
    console.log('PASS real React + loopback + synthetic CLI',label,'one confirmation, unavailable media blocked, no second submit')
  }
  await localMovieCase(journal)
  assert.deepEqual(errors,[])
}
async function runAll(){
  w.eval(bundle.outputFiles[0].text)
  const password=await sel('input[type=password]')
  fill(password,'test-only-studio-password')
  await act(/^进入工作室/)
  await sel('#sea-brief')
  if(providerJournal)return outcomeCards(providerJournal)
  assert.ok(w.matchMedia('(prefers-reduced-motion: reduce)').matches)
  const made=[]
  for(const scope of ['projects','work'])made.push(await scenario(scope))
  step='fresh context and previous work'
  await act('工作室菜单')
  await act('归档对话',await dialog())
  let archive=await dialog()
  fill(await sel('input',archive),'移动验收')
  assert.ok(!(await api(made[1].trial)).archive)
  await act('确认归档',archive)
  await live(made[1].trial,s=>s.archive?.group==='移动验收')
  w.location.hash='/'
  await sel('#sea-brief')
  // Sending an empty home box opens a fresh, untitled work.
  await act('开始创作')
  const fresh=await until(()=>{const id=/^#\/trial\/projects\/([\w-]+)$/.exec(w.location.hash)?.[1]
    return id&&id!==made[0].id&&id},'fresh work identity')
  assert.deepEqual((await api(paths('projects',fresh).trial)).versions,[])
  assert.deepEqual((await api(paths('projects',fresh).box)).assets,[])
  assert.deepEqual((await api(paths('projects',fresh).trial+'/brief')).answers,{})
  assert.equal((await sel('textarea[aria-label="制作需求"]')).value,'')
  w.location.hash='/projects'
  // Archived conversation films now sit in the one project directory, labelled with their group.
  const directory=await sel('section[aria-labelledby="project-archive"]')
  const back=await sel('a[href="#/trial/work/'+made[1].id+'"]',directory)
  assert.match(back.textContent,/已归档 · 移动验收/)
  back.click()
  await sel('[aria-label="预览镜头 02"]')
  for(const owner of made){
    if(owner.scope==='projects'){
      w.location.hash='/'
      await sel('#sea-brief')
      failOpen=owner.trial
      w.location.hash='/trial/'+owner.scope+'/'+owner.id
      const retry=await until(()=>findAction('重新读取'),'read failure and recovery control')
      failOpen=''
      retry.click()
      await sel('[aria-label="预览镜头 02"]')
    }
    await reconcile(owner.scope,owner.id)
    await sel('[aria-label="预览镜头 02"]')
    assert.equal((await api(owner.trial)).ledger.length,owner.charges)
  }
  await oldProject()
  assert.deepEqual(errors,[],'unexpected React/DOM exceptions')
  assert.ok(!calls.some(c=>/\/settings(?:\/|$)/.test(c.path)))
  console.log('PASS',width+'px DOM','fresh context, revisit both cuts, independent legacy project and reduced-motion preference; no third-party browser requests')
}
try{
  await runAll()
}catch(e){
  console.error('FAIL',width,step,w.location.hash,errors,d.body.textContent.slice(-1600))
  throw e
}finally{
  dom.window.close()
}
