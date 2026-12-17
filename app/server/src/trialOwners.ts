import { rm } from 'node:fs/promises'
import type { FastifyInstance } from 'fastify'
import { hasReferenceWork } from './trialReferences.js'
import { z } from 'zod'
import { initializeTrial, readRecord, validateOwner } from './trialStore.js'
import { containerDir, emptyContainer, fail, key, locked, newId, save } from './workflowStore.js'

const ACTIVE_RUN_STAGES = new Set(['starting', 'created', 'analyzing', 'storyboarding', 'generating', 'assembling'])

export function registerTrialOwners(app: FastifyInstance) {
  app.post('/api/trial/owners/:scope', async (req, reply) => {
    const scope = z.enum(['work', 'projects']).safeParse((req.params as {scope:string}).scope)
    const input = z.object({title:z.string().trim().max(80).optional()}).strict().safeParse(req.body ?? {})
    if (!scope.success || !input.success) return reply.code(400).send({error:'请检查创作入口和名称。'})
    const work = scope.data === 'work'
    const box = emptyContainer(scope.data, newId(work ? 'filmwork' : 'filmproject'),
      input.data.title || (work ? '新的创作对话' : '未命名作品'))
    save(box)
    initializeTrial(box)
    return {scope:box.scope,id:box.id,title:box.title}
  })
  app.post('/api/trial/project-group/:id', async (req, reply) => {
    const id = (req.params as {id:string}).id
    const input = z.object({group:z.string().trim().max(40),confirmed:z.literal(true)}).strict().safeParse(req.body)
    if (!input.success) return reply.code(400).send({error:'请确认要保存的项目分组。'})
    return locked('projects', id, box => {
      box.trialGroup = input.data.group || undefined
      box.updatedAt = new Date().toISOString()
      save(box, false)
      return {id:box.id,group:box.trialGroup ?? ''}
    })
  })
  app.delete('/api/trial/owners/:scope/:id', async (req, reply) => {
    const scope = z.enum(['work', 'projects']).safeParse((req.params as {scope:string}).scope)
    const body = z.object({confirmed:z.literal(true)}).strict().safeParse(req.body ?? {})
    if (!scope.success || !body.success) return reply.code(400).send({error:'请先确认要删除这件作品。'})
    const id = key((req.params as {id:string}).id)
    validateOwner(scope.data, id)
    await locked(scope.data, id, async box => {
      if (box.legacyProjectId) fail(409, '历史项目请进入「查看原有分镜与成片」页面执行删除。')
      if (box.runs.some(r => ACTIVE_RUN_STAGES.has(r.status))) fail(409, '该作品仍有进行中的制作批次，请等待完成后再删除。')
      const rec = readRecord(box)
      if (hasReferenceWork(scope.data,id) || rec.state.quote?.directorReview?.status === 'drawing') fail(409, '该作品正在绘制参考图，请等绘图完成后再删除。')
      if (rec.state.versions.some(v => v.status === 'queued' || v.status === 'working' || v.status === 'unknown')) {
        fail(409, '该作品仍有进行中或待核实的制作任务，请等待完成后再删除。')
      }
      await rm(containerDir(scope.data, id), { recursive: true, force: true })
    })
    return {deleted:true,scope:scope.data,id}
  })
}
