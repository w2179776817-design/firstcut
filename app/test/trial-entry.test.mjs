import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'
import { androidHandoff, readTrialRoute } from '../web/src/trial/route.ts'

test('Android returns each arm to the authenticated workspace using a shell-approved navigation link', () => {
  const android='Mozilla/5.0 (Linux; Android 15; Pixel Build/TEST; wv) AppleWebKit/537.36 Version/4.0 Chrome/132 Mobile Safari/537.36'
  for(const [scope,id] of [['projects','filmproject_00a'],['work','filmwork_00b']]) {
    const handoff=androidHandoff(scope,id,android)
    assert.match(handoff,/^#\/p\/[A-Za-z0-9_-]{1,128}$/)
    assert.deepEqual(readTrialRoute(handoff.slice(1)),{scope,id})
    assert.deepEqual(readTrialRoute('/trial/'+scope+'/'+id),{scope,id})
    assert.equal(androidHandoff(scope,id,'Safari'),undefined)
  }
  assert.equal(readTrialRoute('/p/old_project'),undefined)
  assert.equal(androidHandoff('work','invalid/slash',android),undefined)
})

test('empty A/B owners, explicit project groups, and legacy summaries use separate persisted records',async()=>{
  const root=await mkdtemp(join(tmpdir(),'trial-entry-'))
  process.env.STUDIO_DATA_DIR=root
  process.env.STUDIO_OFFLINE='1'
  delete process.env.STUDIO_OPERATOR_CONFIG
  const {registerTrialOwners}=await import('../server/src/trialOwners.ts')
  const {getContainer,listContainers}=await import('../server/src/workflowStore.ts')
  const app=Fastify()
  registerTrialOwners(app)
  const post=(path,body={})=>app.inject({method:'POST',url:'/api/trial/'+path,payload:body})
  try {
    const a=(await post('owners/projects',{title:'A 项目'})).json()
    const b=(await post('owners/work',{title:'B 对话'})).json()
    const next=(await post('owners/work')).json()
    assert.match(a.id,/^filmproject_/);assert.match(b.id,/^filmwork_/);assert.notEqual(next.id,b.id)
    assert.deepEqual(getContainer('work',next.id).assets,[])
    assert.deepEqual(getContainer('work',next.id).messages,[])
    assert.throws(()=>getContainer('projects',b.id))
    assert.equal((await post('project-group/'+a.id,{confirmed:false,group:'广告'})).statusCode,400)
    assert.equal((await post('project-group/'+a.id,{confirmed:true,group:'广告'})).statusCode,200)
    assert.equal(listContainers('projects').find(p=>p.id===a.id).trialGroup,'广告')
    assert.equal(getContainer('work',b.id).trialGroup,undefined)
    assert.equal((await post('owners/work',{title:'空白对话',assetIds:['unselected']})).statusCode,400)
  } finally {await app.close();await rm(root,{recursive:true,force:true})}
})
