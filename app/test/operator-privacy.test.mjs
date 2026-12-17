import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { publicProject } from '../server/src/publicProject.ts'

test('legacy records retain editable scripts and local outputs, with private job state left on disk', () => {
  const privateValue = 'https://provider.invalid/private?signature=synthetic-operator-secret'
  const at = '2026-11-18T12:34:56.789Z'
  const prompt = '镜头朝向 https://user.invalid/board 上的示意图'
  const input = {
    id:'legacy_1', title:'旧项目', stage:'review_shots', createdAt:at, updatedAt:at, creditsSpent:12,
    brief:{prompt,assetIds:[], unknownOperatorField:privateValue},
    activity:privateValue, error:privateValue, config:{baseUrl:privateValue},
    log:[{at,text:'镜头2 生成完成'}, {at,text:'镜头2 生成完成 ' + privateValue}, {at:privateValue,text:privateValue}],
    final:'projects/legacy_1/final.mp4',
    storyboard:{title:'分镜', shots:[{
      id:'s1',index:0,status:'failed',description:prompt,prompt,caption:prompt,
      job:{threadId:privateValue,runId:'private-run-id',link:privateValue}, operator:privateValue,
      error:'提交结果不确定：' + privateValue,keyframeError:privateValue,keyframeStatus:privateValue,
      keyframe:privateValue,output:'projects/legacy_1/shots/s1/shot.mp4',
    }], montages:[{id:'m1',status:privateValue,output:'projects/legacy_1/../else/output.mp4',error:privateValue}]},
    revision:{
      id:'r1',status:'failed',request:prompt,previousIds:[privateValue],error:privateValue,
      changes:[{kind:'shot_caption',shotId:'s1',caption:prompt,operator:privateValue}],
    },
    revisionWork:{plan:{operator:privateValue}},
  }
  const original = structuredClone(input)
  const view = publicProject(input)
  const shot = view.storyboard.shots[0]
  assert.equal(view.id,input.id)
  assert.equal(view.brief.prompt,prompt)
  assert.deepEqual([shot.id,shot.status,shot.description,shot.prompt,shot.caption],['s1','failed',prompt,prompt,prompt])
  assert.deepEqual([view.revision.id,view.revision.status,view.revision.changes[0].caption],['r1','failed',prompt])
  assert.equal(view.final,input.final)
  assert.equal(shot.output,input.storyboard.shots[0].output)
  assert.equal(shot.job,undefined)
  assert.equal(shot.keyframe,undefined)
  assert.equal(shot.keyframeStatus,undefined)
  assert.equal(view.storyboard.montages[0].status,'failed')
  assert.equal(view.storyboard.montages[0].output,undefined)
  assert.match(shot.error,/先确认/)
  assert.equal(view.log[0].text,'镜头2 生成完成')
  assert.equal(view.log[0].at,at)
  assert.equal(view.log[1].text,'项目进度已更新。')
  assert.ok(view.error && view.revision.error && shot.keyframeError && view.storyboard.montages[0].error)
  const json = JSON.stringify(view)
  assert.ok(!json.includes(privateValue) && !json.includes('private-run-id'))
  assert.deepEqual(input,original)
})

test('synthetic operator CLI sees only authorized environment and never returns provider diagnostics', async t => {
  const scratch = await mkdtemp(join(tmpdir(),'studio-operator-privacy-'))
  t.after(() => rm(scratch,{recursive:true,force:true}))
  const privateValue = 'https://provider.invalid/auth?signature=QA-privacy-fixture'
  const vars = {
    HOME:scratch, STUDIO_DATA_DIR:join(scratch,'data'), STUDIO_OFFLINE:'0', WORKFLOW_STUB:'0',
    XYQ_CLI:join(scratch,'mock.cjs'), XYQ_ACCESS_KEY:'fake-test-credential-1',
    STUDIO_PASSWORD:'fake-test-credential-2', OPENAI_API_KEY:'fake-test-credential-3', IMAGE_API_KEY:'fake-test-credential-4',
    PRIVATE_OTHER_SETTING:'fixture_secret', STUDIO_OPERATOR_CONFIG:join(scratch,'operator.json'),
  }
  const saved = Object.fromEntries(Object.keys(vars).map(name => [name,process.env[name]]))
  Object.assign(process.env,vars)
  t.after(() => {
    for (const [name,value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })
  await writeFile(vars.STUDIO_OPERATOR_CONFIG, '{}', {mode:0o600})
  const { status, submitVideo, query, NotSubmittedError, RejectedError, UncertainSubmitError } = await import('../server/src/xyq.ts')
  const denied = ['STUDIO_PASSWORD','OPENAI_API_KEY','IMAGE_API_KEY','PRIVATE_OTHER_SETTING','STUDIO_OPERATOR_CONFIG',
    'STUDIO_DATA_DIR','WORKFLOW_QA_PROVIDER_JOURNAL','NODE_OPTIONS']
  const lines = [
    '#!/usr/bin/env node', 'const [cmd,...args]=process.argv.slice(2)',
    'const secret='+JSON.stringify(privateValue)+';if (cmd==="status") console.log(JSON.stringify({logged_in:!!process.env.PATH && process.env.XYQ_ACCESS_KEY==="fake-test-credential-1" && !'+JSON.stringify(denied)+'.some(key=>key in process.env)}))',
    'if (cmd==="generate-video") {',
    '  const get=flag=>args.includes(flag)?args[args.indexOf(flag)+1]:null',
    '  const p=get("--prompt")',
    '  const defaults=get("--model")==="fixture" && get("--duration")==="4" && get("--resolution")==="720p" && get("--ratio")==="16:9"',
    '  const argsForMode=[get("--task-type"),get("--generate-type"),...args.flatMap((value,i)=>value==="--image"?[args[i+1]]:[])]',
    '  const modes={ok:[null,null],reference:["reference",null,"reference 1.jpg","reference 2.jpg"],first:[null,"1","first frame.jpg"]}',
    '  if(defaults && JSON.stringify(modes[p])===JSON.stringify(argsForMode)) console.log(JSON.stringify({thread_id:"thread-1",run_id:"run-1",web_thread_link:secret}))',
    '  else if(p==="upload") console.error("参考素材上传失败 "+secret)',
    '  else if(p==="reject") console.error("请求返回失败: ret=3 "+secret)',
    '  else console.error(secret)',
    '}',
    'if(cmd==="query-result"){',
    '  const run=args[args.indexOf("--run-id")+1]',
    '  if(run==="raw") console.log(secret)',
    '  else if(run==="late") console.log(JSON.stringify({thread_id:"thread-1",run_id:"earlier",status:"succeeded",videos:[{output_path:"wrong-run.mp4"}]}))',
    '  else console.log(JSON.stringify({status:secret,error_message:secret,videos:[{output_path:secret},{output_path:"/unrelated/out.mp4"}]}))',
    '}',
  ]
  await writeFile(vars.XYQ_CLI,lines.join('\n')+'\n',{mode:0o700})
  assert.equal((await status()).loggedIn,true)
  const submit = (prompt,images=[],firstFrame=false) => submitVideo({model:'fixture',images,firstFrame,duration:4,resolution:'720p',ratio:'16:9',prompt})
  const receipt = {threadId:'thread-1',runId:'run-1'}
  assert.deepEqual(await submit('ok'),receipt)
  assert.deepEqual(await submit('reference',['reference 1.jpg','reference 2.jpg']),receipt)
  assert.deepEqual(await submit('first',['first frame.jpg'],true),receipt)
  for (const [prompt,type] of [['upload',NotSubmittedError],['reject',RejectedError],['unknown',UncertainSubmitError]]) {
    await assert.rejects(submit(prompt),error => error instanceof type && !error.message.includes(privateValue))
  }
  for (const run of ['raw','json','late']) {
    const result = await query('thread-1',run,scratch)
    assert.equal(result.status,'unknown')
    assert.ok(result.error)
    assert.deepEqual(result.videos,[])
    assert.ok(!JSON.stringify(result).includes(privateValue))
  }
})
