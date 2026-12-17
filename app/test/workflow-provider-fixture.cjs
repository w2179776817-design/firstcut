// Preloaded only in the disposable API test server. A request is either handled
// here, from synthetic data, or rejected before starting any outbound transport.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { syncBuiltinESMExports } = require('node:module')
const { setTimeout: delay } = require('node:timers/promises')

function deny(target) {
  fs.appendFileSync(process.env.WORKFLOW_QA_EGRESS, String(target) + ' blocked\n')
  throw Error('Offline API test attempted an unexpected outbound request')
}

async function waitForFixtureRelease(path) {
  for (let i = 0; path && fs.existsSync(path); i++) {
    assert.ok(i < 400, 'fixture gate was not released')
    await delay(20)
  }
}

function replyForDirector(body) {
  assert.equal(body.model, 'gpt-6.2-sol')
  assert.equal(body.store, false)
  assert.equal(body.text.format.name, 'director_result')
  const schema = body.text.format.schema.properties
  const input = body.input.flatMap(message => Array.isArray(message.content) ? message.content : [])
  const text = input.filter(part => part.type === 'input_text').map(part => part.text).join('\n')
  const ids = [...new Set(text.match(/a_[\da-f-]{36}/g) || [])]
  if (schema.items) {
    return {items:ids.map(id => ({id, category:'产品', description:'合成黄图', quality:4, hero:true, hasPerson:false}))}
  }
  if (schema.concepts) {
    return {concepts:['tandian','tvc'].map(templateId => ({
      templateId,title:'合成方向 '+templateId,logline:'离线拍摄方案',beats:['开场','产品','结尾'],
    }))}
  }
  assert.ok(schema.shots && ids.length, 'storyboard should receive a selected fixture reference')
  const count = text.includes('合成方向 tvc') ? 2 : 1
  const shots = Array.from({length:count}, (_, i) => ({
    kind:'ai_reference', duration:4, description:'合成镜头 '+(i+1), prompt:'展示选择的产品', caption:'',
    refAssetIds:[ids[0]], frameAssetId:null, sourceAssetId:null, sourceStart:null, sourceEnd:null,
  }))
  return {title:'离线分镜', shots, montages:[], endCard:{slogan:'片尾',subline:''}}
}

globalThis.fetch = async (input, init) => {
  const url = String(input?.url || input)
  if (url === 'data:,') return new Response('')
  const method = init?.method || input?.method || 'GET'
  const headers = new Headers(init?.headers || input?.headers)
  if (method !== 'POST') return deny(url)
  if (url === 'https://api.openai.com/v1/responses') {
    assert.equal(headers.get('authorization'), 'Bearer ' + process.env.OPENAI_API_KEY)
    const body = init?.body ? JSON.parse(init.body) : await input.json()
    const value = replyForDirector(body)
    fs.appendFileSync(process.env.WORKFLOW_QA_DIRECTOR_LOG, Object.keys(value)[0]+'\n')
    if (value.items) await waitForFixtureRelease(process.env.WORKFLOW_QA_ANALYSIS_HOLD)
    if (value.shots) await waitForFixtureRelease(process.env.WORKFLOW_QA_STORYBOARD_HOLD)
    return Response.json({id:'resp_fixture',object:'response',status:'completed',output:[
      {type:'message',role:'assistant',content:[{type:'output_text',text:JSON.stringify(value)}]},
    ]})
  }
  if (url === 'https://fixture.invalid/v1/images/edits') {
    assert.equal(headers.get('authorization'), 'Bearer fake-test-credential-1')
    assert.equal(headers.get('openai-organization'), null)
    assert.equal(headers.get('openai-project'), null)
    fs.appendFileSync(process.env.WORKFLOW_QA_IMAGE_LOG,'edit\n')
    await waitForFixtureRelease(process.env.WORKFLOW_QA_IMAGE_HOLD)
    return Response.json({data:[{b64_json:fs.readFileSync(process.env.WORKFLOW_QA_KEYFRAME).toString('base64')}]})
  }
  return deny(url)
}
for (const transport of ['node:http','node:https']) {
  const http = require(transport)
  http.get = deny
  http.request = deny
}
syncBuiltinESMExports()
