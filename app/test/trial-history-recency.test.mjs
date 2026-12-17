import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Fastify from 'fastify'

test('home history ranks yesterday’s B conversation by its latest work, with ordinary Work mixed in', async t => {
  const home = await mkdtemp(join(tmpdir(), 'trial-history-'))
  process.env.STUDIO_DATA_DIR = home
  process.env.STUDIO_OFFLINE = '1'
  const { registerTrial } = await import('../server/src/trialRoutes.ts')
  const { registerTrialOwners } = await import('../server/src/trialOwners.ts')
  const { registerWorkflow } = await import('../server/src/workflow.ts')
  const api = Fastify()
  t.after(async () => {await api.close(); await rm(home, {recursive:true,force:true})})
  await registerWorkflow(api)
  registerTrialOwners(api)
  await registerTrial(api)
  await api.ready()
  t.mock.timers.enable({apis:['Date'],now: new Date('2026-06-01T08:00:00Z')})
  async function json(url, body) {
    const r = await api.inject({url,method:body?'POST':'GET',payload:body})
    assert.equal(r.statusCode,200,r.body)
    return r.json()
  }
  const old = await json('/api/trial/owners/work',{title:'昨天的杯子'})
  t.mock.timers.tick(24*3600*1000)
  const other = await json('/api/workflow/work',{title:'今天的普通对话'})
  t.mock.timers.tick(60000)
  const newest = await json('/api/trial/owners/work',{title:'另一条短片'})
  const endpoint='/api/trial/work/'+old.id
  const updated=Date.parse('2026-06-02T08:02:00Z')
  t.mock.timers.tick(60000)
  await json(endpoint+'/quote',{operation:'create',prompt:'固定机位的杯子特写',seconds:4,ratio:'9:16',assetIds:[],roles:{}})
  assert.equal((await json(endpoint)).ledger.length,0)
  assert.deepEqual((await json('/api/trial/index/work')).items.map(x=>x.id),[old.id,newest.id])
  const history=await json('/api/workflow/work')
  assert.deepEqual(history.map(x=>x.title),[old.title,newest.title,other.title])
  assert.equal(Date.parse(history[0].updatedAt),updated)
  // Browsing history itself must not change order or create a job.
  t.mock.timers.tick(60000)
  await json('/api/trial/work/'+newest.id)
  assert.deepEqual((await json('/api/workflow/work')).map(x=>x.updatedAt),history.map(x=>x.updatedAt))
  assert.equal((await json(endpoint)).ledger.length,0)
  // A normal Work write after that edit must still take precedence.
  await json('/api/workflow/work/'+other.id+'/drafts',{title:'记录',text:'仅存普通对话。',requestId:'history_plain_note'})
  assert.equal((await json('/api/workflow/work'))[0].id,other.id)
  // B owners can also acquire assets/drafts in their workflow container.
  t.mock.timers.tick(60000)
  await json('/api/workflow/work/'+old.id+'/drafts',{title:'说明',text:'更新制作素材说明。',requestId:'history_trial_note'})
  assert.equal(Date.parse((await json('/api/workflow/work'))[0].updatedAt),Date.now())
})
