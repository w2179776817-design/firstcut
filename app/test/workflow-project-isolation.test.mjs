import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import Fastify from 'fastify'

test('damaged project records remain isolated from listings, sibling runs and confirmation replays', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-damaged-record-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  process.env.STUDIO_DATA_DIR = root
  process.env.STUDIO_OFFLINE = '1'
  const { getProject, listProjects } = await import('../server/src/store.ts')
  const { emptyContainer, save } = await import('../server/src/workflowStore.ts')
  const { productionIdFor } = await import('../server/src/projectProduction.ts')
  const { registerWorkflow } = await import('../server/src/workflow.ts')
  const api = Fastify()
  t.after(() => api.close())
  await registerWorkflow(api)

  const box = emptyContainer('projects', 'owner', '两个批次')
  const record = id => join(root, 'projects', id, 'project.json')
  for (const id of ['broken', 'healthy']) {
    const productionProjectId = productionIdFor(box.id, id)
    box.runs.push({
      id, productionProjectId, token: 'fake-test-credential-1' + id, status: 'starting',
      createdAt: box.createdAt, prompt: '已确认', assetIds: [], ratio: '9:16', duration: 4,
    })
    await mkdir(join(root, 'projects', productionProjectId))
    await writeFile(record(productionProjectId), id === 'broken' ? '{"' : JSON.stringify({
      id: productionProjectId, createdAt: box.createdAt, updatedAt: box.updatedAt, stage: 'concepts',
      productionScope: { projectId: box.id, runId: id, assetIds: [], offline: true },
    }))
  }
  save(box)
  const [broken, healthy] = box.runs
  const brokenBox = emptyContainer('projects', 'broken-box', '损坏项目')
  save(brokenBox)
  await writeFile(join(root,'workflow-v2','projects',brokenBox.id,'container.json'), '{')
  await mkdir(join(root, 'projects', 'legacy'))
  await writeFile(record('legacy'), JSON.stringify({ id:'legacy', title:'旧项目', stage:'created', createdAt:box.createdAt }))

  const unreadable = []
  const listed = await listProjects(id => unreadable.push(id))
  assert.deepEqual(listed.map(p => p.id).sort(), ['legacy', healthy.productionProjectId].sort())
  assert.deepEqual(unreadable, [broken.productionProjectId])
  await assert.rejects(getProject(broken.productionProjectId), /记录损坏/)
  const url = '/api/workflow/projects'
  const index = await api.inject({ url })
  assert.equal(index.statusCode, 200)
  assert.deepEqual(index.json().map(b => b.id).sort(), ['legacy', box.id].sort())
  for (const run of box.runs) {
    const replay = await api.inject({ method:'POST', url:url+'/'+box.id+'/start', payload:{confirmed:true,token:run.token} })
    assert.equal(replay.statusCode, 200)
    const [lost, kept] = replay.json().runs
    assert.equal(lost.status, 'interrupted')
    assert.equal(lost.productionProjectId, undefined)
    assert.equal(kept.status, 'concepts')
    assert.equal(kept.productionProjectId, healthy.productionProjectId)
  }
  assert.equal(await readFile(record(broken.productionProjectId),'utf8'),'{"')
  assert.deepEqual((await readdir(join(root,'projects'))).sort(), ['legacy', broken.productionProjectId, healthy.productionProjectId].sort())
  // A readable batch whose claim belongs to another owner must still fail closed.
  const path = record(healthy.productionProjectId)
  const wrong = JSON.parse(await readFile(path,'utf8'))
  wrong.productionScope.projectId = 'another-owner'
  await writeFile(path, JSON.stringify(wrong))
  assert.equal((await api.inject({url:url+'/'+box.id})).statusCode, 409)
})
