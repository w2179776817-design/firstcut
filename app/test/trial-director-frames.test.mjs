import assert from 'node:assert/strict'
import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import sharp from 'sharp'

test('导演绘图和视觉审片共用 Terra，并将标注过的真实像素送入同一 Responses 服务', async t => {
  const root = await mkdtemp(join(tmpdir(),'trial-director-pixels-'))
  t.after(() => rm(root,{recursive:true,force:true}))
  // Every HTTP request in this process is intercepted, including requests to an unexpected origin.
  Object.assign(process.env,{STUDIO_OFFLINE:'0',WORKFLOW_STUB:'0',STUDIO_DATA_DIR:join(root,'data'),
    OPENAI_BASE_URL:'https://director.invalid/v1',OPENAI_API_KEY:'fake-test-credential-1'})
  delete process.env.STUDIO_OPERATOR_CONFIG
  const { drawTrialFrame, reviewTrialFrame } = await import('../server/src/trialDirectorFrames.ts')
  const files = []
  for (const [i,color] of ['#e02020','#20e020','#2020e0','#f0e040','#20c0c0'].entries()) {
    const path = join(root,i + '.png')
    await sharp({create:{width:32,height:24,channels:3,background:color}}).png().toFile(path)
    files.push(path)
  }
  const [actor,first,last,source,next] = files
  const draw = {prompt:'穿红衣，右手托杯，从左向右走。',ratio:'9:16',refs:[actor],
    firstAnchor:first,previousFrame:last,originalReference:source,nextFrame:next,out:join(root,'candidate.jpg')}
  const expected = await sharp(source).jpeg().toBuffer()
  const imageCall = {type:'image_generation_call',status:'completed',result:expected.toString('base64')}
  let reply, calls = []
  t.mock.method(globalThis,'fetch',async (url,opts) => {
    assert.equal(url,'https://director.invalid/v1/responses')
    assert.equal(opts.headers.Authorization,'Bearer fake-test-credential-1')
    assert.equal(opts.redirect,'error')
    const body = JSON.parse(opts.body)
    assert.equal(body.model,'gpt-6.2-sol')
    assert.equal(body.store,false)
    calls.push(body)
    return reply
  })
  const pixels = async body => {
    const parts = body.input.at(-1).content
    const inputs = []
    for (const [i,p] of parts.entries()) {
      if (p.type !== 'input_image') continue
      assert.equal(p.detail,'high')
      assert.match(p.image_url,/^data:image\/jpeg;base64,/)
      const jpg = Buffer.from(p.image_url.split(',')[1],'base64')
      const {data,info} = await sharp(jpg).raw().toBuffer({resolveWithObject:true})
      assert.deepEqual([info.width,info.height],[32,24])
      inputs.push({label:parts[i-1].text,color:[...data.subarray(0,3)]})
    }
    return inputs
  }
  reply = Response.json({status:'completed',output:[{type:'reasoning'},imageCall]})
  await drawTrialFrame(draw)
  const req = calls.at(-1)
  assert.deepEqual(req.tools,[{type:'image_generation',size:'864x1536',output_format:'jpeg'}])
  assert.deepEqual(req.tool_choice,{type:'image_generation'})
  assert.equal(req.max_tool_calls,undefined,'must omit max_tool_calls for relay compatibility')
  assert.equal(req.parallel_tool_calls,false)
  assert.ok(!JSON.stringify(req).includes(root))
  const received = await pixels(req)
  for(const [i,label] of [/素材图1/,/原版/,/外观基准/,/上一镜/,/下一镜/].entries())
    assert.match(received[i].label,label)
  // Compare decoded colours independently to the files the operator picked.
  for(const [i,file] of [actor,source,first,last,next].entries()) {
    const rgb = await sharp(file).raw().toBuffer()
    assert.ok(received[i].color.every((channel,j) => Math.abs(channel-rgb[j]) <= 5),file)
  }
  const output = await sharp(draw.out).metadata()
  assert.deepEqual([output.format,output.width,output.height],['jpeg',32,24])

  const inspect = { ...draw, image:draw.out,fixedFirstFrame:false }
  const standard = Object.fromEntries(['subject','faceAndClothing','props','gaze','screenDirection','light','actionMatch']
    .map(k=>[k,{result:k==='subject'?'consistent':'not_applicable',evidence:'杯沿在画面左侧。'}]))
  const cameraNote='保持红外套和右手持杯，由左向右迈入镜头，杯沿掠过门框时切出。'
  function reviewResponse(checks,correction='',shootingNote=cameraNote) {
    return Response.json({status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',
      text:JSON.stringify({checks,summary:'杯沿在左侧，光从右侧照来。',correction,shootingNote})}]}]})
  }
  reply = reviewResponse(standard)
  const beforeInspection = calls.length
  assert.deepEqual(await reviewTrialFrame(inspect),{verdict:'pass',reason:'杯沿在左侧，光从右侧照来。',shootingNote:cameraNote})
  assert.equal(calls.length,beforeInspection+1,'review and camera instruction must share one request')
  const check = calls.at(-1)
  assert.equal(check.text.format.name,'trial_frame_review')
  assert.equal(check.text.format.strict,true)
  assert.ok(check.text.format.schema.required.includes('shootingNote'))
  assert.equal(check.tools,undefined)
  const compared = await pixels(check)
  assert.deepEqual(compared.slice(0,-1),received)
  assert.match(compared.at(-1).label,/本次要审查/)
  assert.ok(compared.at(-1).color.every((value,i)=>Math.abs(value-received[1].color[i])<=5))

  const mismatch = {result:'mismatch',evidence:'角色外套从红色换成了蓝色。'}
  reply = reviewResponse({...standard,faceAndClothing:mismatch},'把外套改回参考图里的红色，保留持杯手势。','')
  assert.deepEqual(await reviewTrialFrame({...inspect, fixedFirstFrame:true}),{
    verdict:'revise',reason:mismatch.evidence,correction:'把外套改回参考图里的红色，保留持杯手势。',
  })
  reply = reviewResponse({...standard,gaze:{result:'obscured',evidence:'右眼被误画进前景的杯柄挡住。'}},'保留既定机位，把杯柄放低一点，露出望向门口的右眼。')
  assert.deepEqual(await reviewTrialFrame(inspect),{verdict:'revise',reason:'右眼被误画进前景的杯柄挡住。',correction:'保留既定机位，把杯柄放低一点，露出望向门口的右眼。'})
  reply = reviewResponse({...standard,faceAndClothing:{result:'uncertain',evidence:'对照图只有背影，无法辨清本镜正脸应是什么样子。'}},'根据想象画一张脸。')
  assert.deepEqual(await reviewTrialFrame(inspect),{verdict:'blocked',reason:'对照图只有背影，无法辨清本镜正脸应是什么样子。'})
  reply = reviewResponse({...standard,faceAndClothing:{result:'not_applicable',evidence:'剧本要求只见背影，肩线与外套配色仍对应。'}})
  assert.equal((await reviewTrialFrame({...inspect,prompt:'只拍人物背影，不露脸。'})).verdict,'pass')
  reply = reviewResponse({...standard,subject:{result:'not_applicable',evidence:'主体不可见。'}})
  assert.equal((await reviewTrialFrame(inspect)).verdict,'blocked')
  reply = reviewResponse(standard,'',' ')
  await assert.rejects(reviewTrialFrame(inspect),/格式无效/)
  reply = reviewResponse(standard)
  await reviewTrialFrame({...inspect,image:source,firstAnchor:source})
  const unique = await pixels(calls.at(-1))
  assert.equal(unique.length,4)
  assert.match(unique.find(p=>p.label.includes('原版')).label,/原版.*外观基准.*本次要审查/)

  // A supporting actor returns several shots later. Compare the same numbered sheet at draw and inspection.
  const earlier = { ...draw,firstAnchor:actor,previousFrame:undefined,originalReference:undefined,nextFrame:undefined,
    castFrames:[{shot:1,path:actor},{shot:2,path:first},{shot:17,path:last},{shot:32,path:first},
      {shot:17,path:join(root,'duplicated-number')},{shot:33,path:join(root,'out-of-range')}] }
  reply = Response.json({status:'completed',output:[imageCall]})
  await drawTrialFrame(earlier)
  const layout = b=>b.input.at(-1).content
  const castDraw = layout(calls.at(-1))
  assert.equal(castDraw.filter(p=>p.type==='input_image').length,2)
  assert.match(castDraw[1].text,/素材图1.*外观基准.*第1镜/)
  assert.match(castDraw.at(-2).text,/2\/32、17/)
  const sheetUrl = castDraw.at(-1).image_url
  const sheet = Buffer.from(sheetUrl.split(',')[1],'base64')
  const {data,info} = await sharp(sheet).raw().toBuffer({resolveWithObject:true})
  assert.deepEqual([info.width,info.height],[896,448])
  const tilePixel = x => data.subarray((208*info.width+x)*3,(208*info.width+x)*3+3)
  assert.ok(tilePixel(224)[1]>200 && tilePixel(672)[2]>200,'both returned actors must have actual pixels in the right cell')
  reply = reviewResponse(standard)
  await reviewTrialFrame({...earlier,image:draw.out,fixedFirstFrame:false})
  assert.equal(layout(calls.at(-1)).at(-1).image_url,sheetUrl)
  assert.match(calls.at(-1).input[0].content,/有意换人或换装/)
  const library = []
  for(let i=0;i<16;i++) {
    const path=join(root,'older-'+i+'.png')
    await copyFile(files[i % files.length],path)
    library.push({shot:32-i,path})
  }
  reply = reviewResponse(standard)
  await reviewTrialFrame({...earlier,image:draw.out,fixedFirstFrame:false,
    castFrames:[...library,{shot:1,path:join(root,'seventeenth-distinct-image')}]})
  assert.match(layout(calls.at(-1)).at(-2).text,/32、31、30、29、28、27、26、25、24、23、22、21、20、19、18、17。/)

  const before = calls.length
  for (const body of [
    {status:'completed',output:[]},
    {status:'incomplete',output:[imageCall]},
    {status:'completed',output:[{...imageCall,status:'failed'}]},
    {status:'completed',output:[imageCall,imageCall]},
    {status:'completed',output:[{...imageCall,result:'ZmFrZQ=='}]},
  ]) {
    reply = Response.json(body)
    await assert.rejects(drawTrialFrame(draw),/未返回|没有返回|无法读取/)
  }
  reply = new Response('fixture rejection',{status:400})
  await assert.rejects(drawTrialFrame(draw))
  assert.equal(calls.length,before+6,'technical failures may not resubmit to any paid provider')
  reply = reviewResponse({subject:standard.subject})
  await assert.rejects(reviewTrialFrame(inspect),/格式无效/)
  const beforeOffline = calls.length
  process.env.STUDIO_OFFLINE = '1'
  await drawTrialFrame(draw)
  assert.equal((await reviewTrialFrame(inspect)).verdict,'offline')
  assert.equal(calls.length,beforeOffline)
})
