// QA_JSDOM=/path/to/jsdom node test/trial-panels-dom.mjs
// Runs the actual React components against an in-memory 40-version fixture. No server or media files.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'

const { JSDOM, VirtualConsole } = createRequire(import.meta.url)(process.env.QA_JSDOM || 'jsdom')
const files = await build({
  stdin: { resolveDir: process.cwd(), contents: `
    import React from 'react'
    import {createRoot} from 'react-dom/client'
    import Studio from './web/src/trial/Studio'
    import {Review} from './web/src/trial/Review'
    const root=createRoot(document.getElementById('root'))
    window.mountStudio=()=>root.render(React.createElement(Studio,{scope:'work',id:'synthetic'}))
    window.mountReceipt=props=>root.render(React.createElement(Review,{key:props.quote.id,...props}))
    window.unmount=()=>root.unmount()
  ` },
  jsx:'automatic',bundle:true,write:false,platform:'browser',format:'iife',
  loader:{'.css':'empty'},define:{'process.env.NODE_ENV':'"production"'},
})
const errors=[]
const output=new VirtualConsole()
output.on('jsdomError',error=>errors.push(error.message))
const dom=new JSDOM('<div id="root"></div>',{
  url:'http://127.0.0.1/#/trial/work/synthetic',pretendToBeVisual:true,runScripts:'outside-only',virtualConsole:output,
})
const w=dom.window, d=w.document
w.innerWidth=320
w.matchMedia=()=>({matches:true,addEventListener(){},removeEventListener(){}})
w.scrollBy=()=>{}
const scrolls=[]
w.HTMLElement.prototype.scrollIntoView=function(){scrolls.push(this.id)}
w.HTMLDialogElement.prototype.showModal=function(){this.open=true}
w.HTMLDialogElement.prototype.close=function(){this.open=false}

const versions=Array.from({length:40},(_,i)=>({
  id:'v'+i,status:'ready',operation:'create',prompt:'镜头 '+i,ratio:'16:9',shots:[],
  estimatedCredits:0,actualCredits:0,finalUrl:'/synthetic',quoteId:'q'+i,
}))
const state={scope:'work',ownerId:'synthetic',title:'合成长对话',versions,revision:1,offline:true,
  creditsPerSecond:5,events:[],ledger:[],currentVersionId:'v0'}
w.fetch=async path=>{
  const routes={
    '/api/trial/work/synthetic':state,
    '/api/workflow/work/synthetic':{assets:[]},
    '/api/trial/work/synthetic/brief':{revision:0,answers:{}},
  }
  assert.ok(Object.hasOwn(routes,path),'unexpected request '+path)
  return new Response(JSON.stringify(routes[path]),{headers:{'content-type':'application/json'}})
}
async function until(fn) {
  for(let i=0;i<150;i++){if(fn())return;await delay(15)}
  assert.fail('DOM did not reach the expected state')
}
const button=name=>[...d.querySelectorAll('button')].find(el=>el.textContent===name)
const count=()=>d.querySelectorAll('.trial-message').length
const shot=(id,frames)=>({id,seconds:frames/24,timelineFrames:frames,prompt:id,assetIds:[],roles:{}})
try {
  w.eval(files.outputFiles[0].text)
  w.mountStudio()
  await until(()=>count()===8)
  assert(d.getElementById('trial-v-v39'))
  assert(!d.getElementById('trial-v-v0'))
  button('定位已采用版本').click()
  await until(()=>count()===9)
  assert.equal(d.activeElement.id,'trial-v-v0')
  button('查看更早版本').click()
  await until(()=>count()===17)
  assert(d.getElementById('trial-v-v24'))
  assert(!d.getElementById('trial-v-v23'))
  assert.deepEqual(scrolls,['trial-v-v0'])
  assert.equal(d.querySelectorAll('video,canvas').length,0)
  console.log('PASS 40 versions, 8 recent mounted, one adopted jump, stable paging and zero hidden media players')

  const a=shot('a',48), b=shot('b',72), inserted=shot('new',24)
  const receiptState={...state,versions:[{id:'base',shots:[a,b]}]}
  for (const [op,shots,labels] of [
    ['insert',[a,inserted,b],['新镜 02 · 插入','原镜 02 → 新镜 03','起点 2 秒 → 3 秒','终点 5 秒 → 6 秒']],
    ['delete',[b],['原镜 01 · 移除','起点 2 秒 → 0 秒']],
    ['trim',[shot('a',24),b],['起点 2 秒 → 1 秒','终点 5 秒 → 4 秒']],
    ['reorder',[b,a],['起点 2 秒 → 0 秒','起点 0 秒 → 3 秒']],
    ['reroll',[a,b],['保留原时间线和原配音位置']],
  ]) {
    const quote={id:'q-'+op,operation:op,versionId:'base',shotId:'a',shots,prompt:'核对 '+op,ratio:'16:9',
      assetIds:[],affectedShotIds:[op==='insert'?inserted.id:a.id],estimatedCredits:0,locks:[],
      expiresAt:new Date(Date.now()+60000).toISOString()}
    w.mountReceipt({state:receiptState,quote,assets:[],busy:false,error:'',onConfirm(){},onClose(){}})
    await until(()=>d.body.textContent.includes(quote.prompt))
    for(const label of labels)assert(d.body.textContent.includes(label),op+' '+label)
    if (op==='insert' || op==='reroll') {
      assert(button('先画分镜参考图再拍'),op+' generated-shot edit offers optional storyboard drawing')
      assert(button('确认直接修改 · 0 积分'),op+' generated-shot edit also allows direct confirm without deadlock')
    } else {
      assert.equal(button('确认本次修改 · 0 积分')?.disabled,false,op+' confirm names its cost')
    }
  }
  assert.deepEqual(errors,[])
  console.log('PASS 24fps insert/delete/trim/reorder timing changes and original audio placement on a reroll')

  // No rendering or provider calls: drive the real composer and simulate only its HTTP responses.
  const fresh={...state,offline:false,revision:1,versions:[],currentVersionId:undefined,quote:undefined}
  const quote={id:'review-a',scope:'work',ownerId:'synthetic',revision:1,operation:'create',prompt:'开场推近咖啡杯',
    ratio:'9:16',seconds:4,assetIds:[],roles:{},shots:[{...shot('cup',96),providerSeconds:4}],affectedShotIds:['cup'],
    estimatedCredits:24,locks:[],expiresAt:new Date(Date.now()+600000).toISOString(),directorMessage:'从咖啡杯的热气切入。'}
  const calls=[]
  let planFails=true
  w.fetch=async(path,options={})=>{
    const body=options.body && JSON.parse(options.body)
    const json=(value,status=200)=>new Response(JSON.stringify(value),{status,headers:{'content-type':'application/json'}})
    if (path==='/api/brand-memory') return json({})
    if (path==='/api/workflow/work/synthetic') return json({assets:[]})
    if (path==='/api/trial/work/synthetic') return json(fresh)
    calls.push({path,body})
    if (path.endsWith('/plan')) return planFails ? json({error:'导演暂未完成分镜。'},503) :
      json({mode:'model',seconds:4,shots:quote.shots,directorMessage:quote.directorMessage})
    if (path.endsWith('/quote')) {
      assert.equal(body.directorReview,true); assert.equal(body.directorMessage,quote.directorMessage)
      fresh.quote={...quote,directorReview:{status:'pending',images:[]}}; return json(fresh.quote)
    }
    if (path.endsWith('/references')) {
      assert.deepEqual(body,{quoteId:quote.id})
      fresh.quote={...quote,directorReview:{status:'drawing',images:[]}}; return json(fresh.quote)
    }
    if (path.endsWith('/references/stop')) {
      assert.deepEqual(body,{quoteId:quote.id})
      fresh.quote={...quote,directorReview:{status:'paused',images:[]}}; return json(fresh.quote)
    }
    if (path.endsWith('/confirm')) {
      assert.equal(body.approvedReferenceQuoteId,quote.id)
      fresh.versions=[{...quote,status:'queued',quoteId:quote.id,createdAt:new Date().toISOString()}]
      fresh.quote=undefined; fresh.revision++; return json(fresh)
    }
    if (path.endsWith('/refresh')) {
      assert.equal(body.versionId,'reviewed-cut')
      fresh.versions[0].cutReview={status:'checking',total:2,checked:0,findings:[]}
      fresh.revision++; return json(fresh)
    }
    throw Error('unexpected route '+path)
  }
  w.mountStudio()
  await until(()=>d.querySelector('#trial-prompt'))
  function type(text) {
    const input=d.querySelector('#trial-prompt')
    Object.getOwnPropertyDescriptor(w.HTMLTextAreaElement.prototype,'value').set.call(input,text)
    input.dispatchEvent(new w.Event('input',{bubbles:true}))
  }
  type(quote.prompt)
  const send=()=>d.querySelector('button[aria-label="发送"]')
  await until(()=>!send().disabled); send().click()
  await until(()=>d.body.textContent.includes('导演暂未完成分镜。') && d.querySelector('#trial-prompt').value===quote.prompt)
  assert(!calls.some(c=>c.path.endsWith('/quote')))
  planFails=false; send().click()
  await until(()=>button('先画分镜参考图再拍') && button('直接开拍 · 24 积分'))
  assert.equal(calls.filter(c=>c.path.endsWith('/references')).length,0,'sending brief must NOT auto-burn drawing fees before user clicks')
  button('先画分镜参考图再拍').click()
  await until(()=>d.body.textContent.includes('导演正在准备参考图'))
  assert.equal(calls.filter(c=>c.path.endsWith('/references')).length,1)
  assert.equal(calls.filter(c=>c.path.endsWith('/confirm')).length,0)
  button('停止后续绘图和审图').click()
  await until(()=>button('继续准备与审图') && !button('继续准备与审图').disabled)
  button('继续准备与审图').click()
  await until(()=>d.body.textContent.includes('导演正在准备参考图'))
  assert.equal(calls.filter(c=>c.path.endsWith('/references')).length,2, 'only the explicit resume may restart drawing')
  const checks=[{shotId:'cup',verdict:'pass',reason:'杯子的颜色和开场要求一致。',redrawn:false}]
  fresh.quote={...quote,directorReview:{status:'ready',checks,images:[{shotId:'cup',url:'/sample-reference.jpg'}]}}
  fresh.revision++
  const approval=()=>button('确认参考图并开拍 · 24 积分')
  const picture=()=>d.querySelector('.director-card img')
  await until(()=>approval() && picture()); assert(approval().disabled)
  picture().dispatchEvent(new w.Event('load'))
  await until(()=>!approval().disabled)
  const quoteCalls=()=>calls.filter(c=>c.path.endsWith('/quote'))
  const beforeAdjust=quoteCalls().length
  button('调整').click(); await until(()=>button('按调整重新估价'))
  assert(approval().disabled)
  button('按调整重新估价').click(); await until(()=>!button('取消调整') && !approval().disabled)
  assert.equal(quoteCalls().length,beforeAdjust,'an unchanged adjustment must not start a new quote or draw')
  type('改成傍晚'); await until(()=>!!button('按当前需求更新方案'))
  assert(!approval())
  type(''); await until(()=>approval() && !approval().disabled)
  w.mountReceipt({state:fresh,quote:{...quote,id:'older'},assets:[],busy:false,error:'',onConfirm(){},onClose(){}})
  await until(()=>!d.querySelector('#trial-prompt'))
  w.mountStudio(); await until(()=>approval() && picture()); assert(approval().disabled)
  assert.equal(calls.filter(c=>c.path.endsWith('/references')).length,2)
  picture().dispatchEvent(new w.Event('load')); await until(()=>!approval().disabled)
  approval().click(); await until(()=>d.getElementById('trial-v-'+quote.id))

  w.mountReceipt({state:fresh,quote:{...quote,id:'temporary'},assets:[],busy:false,error:'',onConfirm(){},onClose(){}})
  await until(()=>!d.querySelector('#trial-prompt'))
  fresh.versions=[]
  fresh.quote={...quote,expiresAt:new Date(Date.now()-60000).toISOString(),directorReview:{status:'ready',images:[{shotId:'cup',url:'/sample-reference.jpg'}]}}
  w.mountStudio(); await until(()=>button('重新估价'))
  button('重新估价').click(); await until(()=>button('先画分镜参考图再拍'))
  assert.equal(quoteCalls().at(-1).body.directorMessage,quote.directorMessage)
  assert.deepEqual(quoteCalls().at(-1).body.shots,[{prompt:'cup',seconds:4,assetIds:[]}])

  w.mountReceipt({state:fresh,quote:{...quote,id:'temporary-edit'},assets:[],busy:false,error:'',onConfirm(){},onClose(){}})
  await until(()=>!d.querySelector('#trial-prompt'))
  fresh.versions=[{...versions[0],id:'base',shots:[a,b]}]
  fresh.quote={...quote,id:'expired-insert',operation:'insert',versionId:'base',shotId:'a',at:2,
    seconds:6,shots:[a,inserted,b],affectedShotIds:['new'],expiresAt:new Date(Date.now()-60000).toISOString(),
    directorReview:{status:'ready',images:[{shotId:'new',url:'/sample-reference.jpg'}]}}
  w.mountStudio(); await until(()=>button('重新估价'))
  button('重新估价').click(); await until(()=>button('先画分镜参考图再拍'))
  const editQuote=quoteCalls().at(-1).body
  assert.deepEqual([editQuote.operation,editQuote.versionId,editQuote.shotId,editQuote.at,editQuote.seconds],['insert','base','a',2,1])

  w.mountReceipt({state:fresh,quote:{...quote,id:'local-only',estimatedCredits:0,
    shots:[{...shot('cup',96),localVideoId:'raw'}]},assets:[],busy:false,error:'',onConfirm(){},onClose(){}})
  await until(()=>!d.querySelector('#trial-prompt') && button('开始制作 · 0 积分'))
  assert.equal(button('开始制作 · 0 积分').disabled,false)
  assert(!button('先画分镜参考图再拍'))
  const draws=()=>calls.filter(c=>c.path.endsWith('/references')).length
  const priorDraws=draws()
  fresh.quote=quote; fresh.versions=[]
  w.mountStudio(); await until(()=>button('先画分镜参考图再拍'))
  assert.equal(draws(),priorDraws,'opening an old quote must not start a billable redraw')
  assert(!approval() && !!button('直接开拍 · 24 积分'))
  button('先画分镜参考图再拍').click(); await until(()=>d.body.textContent.includes('导演正在准备参考图'))
  assert.equal(draws(),priorDraws+1)

  const images=[{shotId:'cup',url:'/cup.jpg?v=1'},{shotId:'saucer',url:'/saucer.jpg?v=1'}]
  const twoShots={...quote,id:'review-two',shots:[quote.shots[0],shot('saucer',48)],affectedShotIds:['cup','saucer']}
  function showCheck(directorReview,offline=false) {
    w.mountReceipt({state:{...fresh,offline},quote:{...twoShots,directorReview},assets:[],busy:false,error:'',
      onConfirm(){},onClose(){},onAdjust:async()=>true,onReferences(){},onRequote(){}})
  }
  const reviewing={shotId:'saucer',stage:'reviewing'}
  showCheck({status:'drawing',images,progress:reviewing})
  await until(()=>d.body.textContent.includes('导演正在比对第 2 镜的画面')); assert(!approval())
  const issue='第一镜的红杯在第二镜变成了白杯。'
  showCheck({status:'drawing',images,progress:{...reviewing,stage:'redrawing',reason:issue}})
  await until(()=>d.body.textContent.includes('导演正在重画第 2 镜') && d.body.textContent.includes(issue))
  showCheck({status:'blocked',images,checks:[...checks,{shotId:'saucer',verdict:'blocked',reason:issue,redrawn:true}]})
  await until(()=>button('调整分镜') && d.body.textContent.includes('第 2 镜重画后仍有提醒'))
  assert(d.body.textContent.includes(issue))
  assert(button('跳过参考图直接开拍'),'blocked state must provide an escape hatch to avoid deadlock')
  assert(!approval() && !button('继续准备与审图') && !button('重新估价'))
  showCheck({status:'failed',images,error:'审图服务暂时不可用。'})
  await until(()=>d.body.textContent.includes('审图服务暂时不可用。') && button('继续准备与审图'))
  showCheck({status:'ready',images,checks})
  await until(()=>button('请导演审阅已有参考图')); assert(!approval())
  const offlineChecks=images.map(i=>({shotId:i.shotId,verdict:'offline',reason:'',redrawn:false}))
  showCheck({status:'ready',images,checks:offlineChecks},true)
  await until(()=>d.body.textContent.includes('没有进行真实的画面比对') && approval())
  showCheck({status:'ready',images,checks:offlineChecks})
  await until(()=>button('请导演审阅已有参考图')); assert(!approval())
  const allChecks=[...checks,{shotId:'saucer',verdict:'pass',reason:'重画后仍是同一只红杯。',redrawn:true}]
  showCheck({status:'ready',images,checks:allChecks})
  await until(()=>approval() && d.querySelectorAll('.director-card img').length===2)
  for(const img of d.querySelectorAll('.director-card img')) img.dispatchEvent(new w.Event('load'))
  await until(()=>!approval().disabled)
  const revised=[images[0],{...images[1],url:'/saucer.jpg?v=2'}]
  showCheck({status:'ready',images:revised,checks:allChecks})
  await until(()=>approval().disabled && d.querySelector('img[src="/saucer.jpg?v=2"]'))
  d.querySelector('img[src="/saucer.jpg?v=2"]').dispatchEvent(new w.Event('load'))
  await until(()=>!approval().disabled)
  assert(d.body.textContent.includes('重画后通过') && d.body.textContent.includes(allChecks[1].reason))

  fresh.quote={...quote,directorReview:{status:'ready',images:[images[0]]}}
  const beforeLegacy=draws()
  w.mountStudio(); await until(()=>button('请导演审阅已有参考图'))
  assert.equal(draws(),beforeLegacy)
  button('请导演审阅已有参考图').click(); await until(()=>draws()===beforeLegacy+1)
  await until(()=>d.body.textContent.includes('导演正在准备参考图'))
  showCheck({status:'pending',images:[]})
  await until(()=>!d.querySelector('#trial-prompt'))
  fresh.quote=undefined
  fresh.versions=[{...versions[0],id:'reviewed-cut',cutReview:{status:'unavailable',retryable:true,checked:0,total:2,findings:[],note:'审查服务暂未响应。'}}]
  w.mountStudio(); await until(()=>button('重试切点检查') && d.body.textContent.includes('审查服务暂未响应。'))
  const beforeVideo=calls.filter(c=>c.path.endsWith('/confirm')).length
  button('重试切点检查').click(); await until(()=>d.body.textContent.includes('导演正在查看相邻镜头切换前后的画面'))
  fresh.versions[0].cutReview={status:'attention',checked:2,total:2,findings:[{from:2,to:3,note:'切回正面时杯子忽然换手，建议调整第三镜开头。'}]}
  fresh.revision++
  await until(()=>d.body.textContent.includes('第 2 镜 → 第 3 镜') && d.body.textContent.includes('建议调整第三镜开头') && button('拿第 2 镜末帧重拍第 3 镜'))
  assert.equal(calls.filter(c=>c.path.endsWith('/confirm')).length,beforeVideo)
  assert(!button('重试切点检查'))
  assert.deepEqual(errors,[])
  console.log('PASS director inspection, bounded correction and reasons, blocked and offline gates, old cached quotes, revised image load and film cut review without re-filming')
  console.log('PASS reopening old quotes requires an explicit reference request for AI footage and allows local-only footage to proceed directly')
  console.log('PASS director failure retains brief, stop and resume missing images, actual image load before filming, draft edit invalidation, and unchanged visual inputs on repricing')
} finally {
  w.unmount?.()
  await delay(45)
  dom.window.close()
}
