import { randomBytes } from 'node:crypto'
import { extname } from 'node:path'
import { dirs } from './config.js'
import { brandProductionDefaults } from './brandMemory.js'
import { AUDIO_EXT } from './media.js'
import { getTemplate, guessTemplate, TEMPLATES } from './templates.js'
import { CAPTION_STYLES, COLOR_GRADES, EXPORT_QUALITIES, TRANSITIONS } from './types.js'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { assetThumb, attach, inspectMedia, sendMedia, withUpload } from './workflowMedia.js'
import { createReadStream } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { isOffline, ModelServiceError, requireOperatorModel, structuredReply } from './operatorModel.js'
import { composeReply } from './workAssistant.js'
import { reserveProduction, startProduction } from './projectProduction.js'
import { indexItems, readRecord } from './trialStore.js'
import { containerDir, directFile, emptyContainer, fail, getContainer, key, libraryFile, libraryItem, listContainers, listLibrary, locked, mediaDir, newId, now, once, processEpoch,
  publicAsset, save, selectedAssets, selectedDrafts, selection, stringField, view, type Container, type Preview, type ProductionOptions, type Scope } from './workflowStore.js'

type Payload = Record<string, unknown>
function bodyOf(req: FastifyRequest, allowed: string[]): Payload {
  const b = req.body ?? {}
  if (typeof b !== 'object' || Array.isArray(b) || Object.keys(b).some(k => !allowed.includes(k))) fail(400, '请求含有无法识别的字段')
  return b as Payload
}
const paramsOf = (r: FastifyRequest) => r.params as Record<string, string>
const confirm = (value: unknown) => { if (value !== true) fail(400, '请明确确认所选内容和目标') }
const requireFiles = (ids: string[]) => { if (!ids.length) fail(400, '请先勾选素材') }
const optionalTitle = (s: unknown, fallback: string) => s === undefined ? fallback : stringField(s, 100, '标题')
function addDraft(box: Container, title: string, text: string) {
  if (box.drafts.length >= 256) fail(409, '草稿已满')
  const draft = { id: newId('draft'), title, text, updatedAt: now() }
  box.drafts.push(draft)
  return draft
}

async function replyInScope(box: Container, text: string, ids: string[], modelText = text) {
  if (box.messages.length >= 1000) fail(409, '本对话已满')
  const assets = selectedAssets(box, ids)
  const history = box.messages.slice(-12).map(m => ({
    role: m.role,
    text: m.draftExcerpt ? (m.text.slice(0, 900) + '\n当时给出的草稿节选：' + m.draftExcerpt).slice(0, 3000) : m.text.slice(0, 3000),
  }))
  const answer = await composeReply({ scope: box.scope, text: modelText, history, assets }).catch((err: unknown) => {
    if (err instanceof ModelServiceError) throw err
    // Unexpected SDK/transport errors can contain request details even with a 4xx status.
    return fail(502, '工作助手暂未返回完整答复')
  })
  const time = now()
  const draft = answer.draft ? addDraft(box, stringField(answer.draft.title, 100, '草稿标题'), stringField(answer.draft.text, 24000, '草稿')) : undefined
  box.messages.push({ id: newId('msg'), role: 'user', text, assetIds: ids, createdAt: time },
    { id: newId('msg'), role: 'assistant', text: stringField(answer.text, 32000, '助手答复'), assetIds: [], createdAt: time,
      draftId: draft?.id, draftExcerpt: draft ? (draft.title + '\n' + draft.text).slice(0, 2000) : undefined })
  if (box.scope === 'work' && box.messages.length === 2 && box.title === '新对话') box.title = text.slice(0, 30)
}

function registerScope(api: FastifyInstance, scope: Scope) {
  const path = '/' + scope
  api.get(path, async () => {
    const items = listContainers(scope)
    if (scope !== 'work' || !items.some(item => item.id.startsWith('filmwork_'))) return items
    // B creations and ordinary Work live in the same home history. Their activity is
    // written to separate records; don't bump a container version just to sort it.
    const activity = new Map(indexItems('work').map(item => [item.id, item.updatedAt]))
    for (const item of items) {
      const trialTime = activity.get(item.id)
      if (trialTime && Date.parse(trialTime) > Date.parse(item.updatedAt)) item.updatedAt = trialTime
    }
    return items.sort((a,b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  })
  api.post(path, async req => {
    const b = bodyOf(req, ['title'])
    const title = optionalTitle(b.title, scope === 'work' ? '新对话' : '新项目')
    const box = emptyContainer(scope, newId(scope === 'work' ? 'work' : 'project'), title)
    save(box)
    return view(box)
  })
  api.get(path + '/:id', async req => view(getContainer(scope, paramsOf(req).id)))
  api.get(path + '/:id/assets/:assetId/file', async (req, reply) => {
    const { id, assetId } = paramsOf(req)
    return sendMedia(req, reply, selectedAssets(getContainer(scope, id), [key(assetId)])[0])
  })
  api.get(path + '/:id/assets/:assetId/thumb', async (req, reply) => {
    const { id, assetId } = paramsOf(req)
    const box = getContainer(scope, id)
    const file = await assetThumb(box, selectedAssets(box, [key(assetId)])[0])
    // Derived from an immutable asset, so a private browser cache may keep it.
    return reply.header('cache-control', 'private, max-age=604800').header('x-content-type-options', 'nosniff').type('image/webp').send(createReadStream(file))
  })
  api.post(path + '/:id/assets', async req => {
    const id = paramsOf(req).id
    getContainer(scope, id)
    return withUpload(req, files => locked(scope, id, box => attach(box, files, true, added => {
      save(box)
      return { assets: added.map(a => publicAsset(box, a)) }
    })))
  })
  api.delete(path + '/:id/assets/:assetId', async req => {
    const { id, assetId } = paramsOf(req)
    const targetId = key(assetId)
    return locked(scope, id, async box => {
      const idx = box.assets.findIndex(a => a.id === targetId)
      if (idx < 0) fail(404, '找不到该素材')
      const activeRunStages = new Set(['starting', 'created', 'analyzing', 'storyboarding', 'generating', 'assembling'])
      if (box.runs.some(r => activeRunStages.has(r.status) && r.assetIds.includes(targetId))) {
        fail(409, '该素材正在当前制作批次中使用，请等待完成后再删除')
      }
      if (scope === 'projects' || box.id.startsWith('filmwork_')) {
        const rec = readRecord(box)
        const activeTrial = rec.state.versions.some(v => (v.status === 'queued' || v.status === 'working') && v.shots.some(s => s.assetIds.includes(targetId)))
        const liveQuote = rec.state.quote && Date.parse(rec.state.quote.expiresAt) > Date.now() && rec.state.quote.assetIds.includes(targetId)
        if (activeTrial || liveQuote) fail(409, '该素材正在当前制作或待确认方案中使用，请先完成或取消后再删除')
      }
      box.assets.splice(idx, 1)
      await Promise.all([
        unlink(join(mediaDir(box.scope, box.id), targetId)).catch(() => undefined),
        unlink(join(containerDir(box.scope, box.id), 'thumbs', targetId + '.webp')).catch(() => undefined),
      ])
      save(box)
      return view(box)
    })
  })
  api.post(path + '/:id/import-library', async req => {
    const b = bodyOf(req, ['confirmed', 'assetIds', 'requestId'])
    confirm(b.confirmed)
    const ids = selection(b.assetIds, 64)
    requireFiles(ids)
    return locked(scope, paramsOf(req).id, async box => {
      if (!once(box, 'import-library', b.requestId, ids)) return view(box)
      const files = []
      for (const id of ids) {
        const item = libraryItem(id)
        const file = await inspectMedia(libraryFile(item), item.originalName)
        if (item.kind !== file.kind) fail(415, '库素材格式与记录不一致')
        files.push(file)
      }
      return attach(box, files, false, () => { save(box); return view(box) })
    })
  })
  api.post(path + '/:id/pick-library', async req => {
    getContainer(scope, paramsOf(req).id)
    const b = bodyOf(req, ['prompt', 'templateId', 'ratio', 'max'])
    const prompt = typeof b.prompt === 'string' ? b.prompt.trim().slice(0, 4000) : ''
    const templateId = typeof b.templateId === 'string' ? b.templateId : 'auto'
    const ratio = typeof b.ratio === 'string' ? b.ratio : '9:16'
    const limit = Math.min(24, Math.max(1, Number(b.max) || 8))
    const items = listLibrary()
    if (!items.length) return { ids: [], reason: '素材库里还没有文件，请先上传图片或视频。' }
    const tpl = templateId !== 'auto' && TEMPLATES.some(t => t.id === templateId) ? getTemplate(templateId) : guessTemplate(prompt)
    const prefer = new Set(tpl.beats.flatMap(beat => beat.prefer))
    const portrait = ratio === '9:16' || ratio === '3:4'
    const rawParts = prompt.split(/[\s，,。.！!？?、；;：:「」『』“”"()（）]+/).filter(w => w.length >= 2)
    const cjkGrams: string[] = []
    for (const part of rawParts) {
      for (const run of part.match(/[\u4e00-\u9fff]{3,}/g) ?? []) {
        for (let i = 0; i <= run.length - 2; i++) cjkGrams.push(run.slice(i, i + 2))
      }
    }
    const tokens = [...new Set([...rawParts, ...cjkGrams])]
    if (!isOffline()) {
      try {
        const pickSchema = z.object({ ids: z.array(z.string()).max(24), reason: z.string().max(160) })
        const catalog = items.slice(0, 80).map(a => ({ id: a.id, name: a.name, kind: a.kind, category: a.category, description: a.description, quality: a.quality, hero: a.hero, duration: a.duration }))
        const chosen = await structuredReply({
          name: 'library_auto_pick', schema: pickSchema, maxTokens: 900,
          input: [
            { role: 'developer', content: '从给定的素材库目录中，按用户的视频需求与成片风格挑选最合适的素材 ID（不超过 limit 个，优先覆盖开场、主体、细节等不同镜头角色，高画质优先）。只输出目录中真实存在的 ID，并给出一句简短中文原因。不会启动生成。' },
            { role: 'user', content: JSON.stringify({ prompt: prompt || tpl.name, template: tpl.name, ratio, limit, catalog }) },
          ],
        })
        const valid = [...new Set(chosen.ids)].filter(id => items.some(a => a.id === id)).slice(0, limit)
        if (valid.length) return { ids: valid, reason: chosen.reason || '已按你的需求和「' + tpl.name + '」挑出 ' + valid.length + ' 份素材。' }
      } catch { /* Fall back to local deterministic scoring when model is unconfigured or unavailable. */ }
    }
    const scored = items.map(a => {
      const hay = [a.name, a.category ?? '', a.description ?? ''].join(' ').toLowerCase()
      let score = (a.hero ? 6 : 0) + (a.quality ?? 3)
      for (const token of tokens) if (hay.includes(token.toLowerCase())) score += 12
      if (a.category && prefer.has(a.category)) score += 7
      if (a.width && a.height && ((portrait && a.height >= a.width) || (!portrait && a.width >= a.height))) score += 2
      return { item: a, score }
    }).sort((x, y) => y.score - x.score || y.item.createdAt.localeCompare(x.item.createdAt))
    // Pick diverse categories first when category tags exist, then fill by score.
    const picked: typeof items = []
    const seenCategories = new Set<string>()
    for (const { item } of scored) {
      if (picked.length >= limit) break
      if (item.category && !seenCategories.has(item.category)) { seenCategories.add(item.category); picked.push(item) }
    }
    for (const { item } of scored) {
      if (picked.length >= limit) break
      if (!picked.some(p => p.id === item.id)) picked.push(item)
    }
    return {
      ids: picked.map(p => p.id),
      reason: '已按' + (prompt ? '你的描述与' : '') + '「' + tpl.name + '」节奏挑出 ' + picked.length + ' 份素材，可增减后复制选用。',
    }
  })
  api.post(path + '/:id/messages', async req => {
    const b = bodyOf(req, ['text', 'assetIds', 'requestId'])
    const text = stringField(b.text, 8000, '消息')
    const ids = selection(b.assetIds ?? [])
    return locked(scope, paramsOf(req).id, async box => {
      if (once(box, 'message', b.requestId, [text, ids])) {
        await replyInScope(box, text, ids)
        save(box)
      }
      return view(box)
    })
  })
  api.post(path + '/:id/drafts', async req => {
    const b = bodyOf(req, ['title', 'text', 'requestId'])
    const title = optionalTitle(b.title, '制作草稿')
    const text = stringField(b.text, 24000, '草稿')
    return locked(scope, paramsOf(req).id, box => {
      if (once(box, 'draft', b.requestId, [title, text])) {
        addDraft(box, title, text)
        save(box)
      }
      return view(box)
    })
  })
  api.patch(path + '/:id/drafts/:draftId', async req => {
    const b = bodyOf(req, ['title', 'text', 'version'])
    const text = stringField(b.text, 24000, '草稿')
    const { id, draftId } = paramsOf(req)
    return locked(scope, id, box => {
      const [draft] = selectedDrafts(box, [key(draftId)])
      if (b.version !== box.version) fail(409, '草稿或项目已更新，请重新打开后修改')
      draft.title = optionalTitle(b.title, draft.title)
      draft.text = text
      draft.updatedAt = now()
      save(box)
      return view(box)
    })
  })
}

function registerTransfers(api: FastifyInstance) {
  api.get('/library', async () => listLibrary())
  api.get('/library/:id/file', async (req, reply) => {
    const a = libraryItem(paramsOf(req).id)
    return sendMedia(req, reply, await inspectMedia(libraryFile(a), a.originalName))
  })
  api.post('/work/:id/library-suggestions', async req => {
    const b = bodyOf(req, ['text', 'assetIds', 'confirmed', 'requestId'])
    confirm(b.confirmed)
    const ids = selection(b.assetIds)
    requireFiles(ids)
    const text = b.text === undefined ? '请为选中的库素材建议整理方式。' : stringField(b.text, 8000, '消息')
    return locked('work', paramsOf(req).id, async box => {
      if (once(box, 'library-suggestions', b.requestId, [ids, text])) {
        const labels = ids.map(id => {
          const a = libraryItem(id)
          return { name: a.originalName.slice(0, 180), kind: a.kind }
        })
        const message = text + '\n本次选择的素材库条目（仅名称和类型）：' + JSON.stringify(labels)
        await replyInScope(box, message, [])
        save(box)
      }
      return view(box)
    })
  })
  api.post('/work/:id/transfer', async req => {
    const b = bodyOf(req, ['projectId', 'assetIds', 'draftIds', 'confirmed', 'requestId', 'sourceVersion'])
    confirm(b.confirmed)
    const origin = key(paramsOf(req).id)
    const target = key(b.projectId)
    const ids = selection(b.assetIds)
    const draftIds = selection(b.draftIds)
    if (!ids.length && !draftIds.length) fail(400, '请勾选要提交的素材或草稿')
    return locked('projects', target, async box => {
      if (!once(box, 'transfer', b.requestId, [origin, target, ids, draftIds, b.sourceVersion])) return view(box)
      const source = getContainer('work', origin)
      if (b.sourceVersion !== undefined && source.version !== b.sourceVersion) fail(409, '对话已更新，请重新审阅移交内容')
      const drafts = selectedDrafts(source, draftIds)
      const files = selectedAssets(source, ids)
      for (const d of drafts) addDraft(box, d.title, d.text)
      return attach(box, files, false, () => { save(box); return view(box) })
    })
  })
}

function optionalText(value: unknown, max: number, label: string) {
  return value === undefined || value === null || value === '' ? undefined : stringField(value, max, label)
}

const postOptions = z.object({
  brandDirection: z.string().max(800).optional(),
  colorGrade: z.enum(COLOR_GRADES).optional(),
  transition: z.enum(TRANSITIONS).optional(),
  exportQuality: z.enum(EXPORT_QUALITIES).optional(),
  captionStyle: z.enum(CAPTION_STYLES).optional(),
  safeZone: z.boolean().optional(),
})

function productionOptions(b: Payload): ProductionOptions {
  const templateId = b.templateId ?? 'auto'
  if (typeof templateId !== 'string' || (templateId !== 'auto' && !TEMPLATES.some(t => t.id === templateId))) fail(400, '模板不存在')
  const captions = b.captions ?? true
  if (typeof captions !== 'boolean') fail(400, '字幕选项无效')
  const bgmId = optionalText(b.bgmId, 240, '配乐')
  if (bgmId) {
    if (bgmId.includes('\\') || /[\u0000-\u001f]/.test(bgmId) || !AUDIO_EXT.has(extname(bgmId).toLowerCase())) fail(400, '配乐文件名无效')
    directFile(dirs.music, bgmId)
  }
  const post = postOptions.safeParse(b)
  if (!post.success) fail(400, '后期选项无效')
  return { ...post.data, templateId, captions, brand: optionalText(b.brand, 20, '品牌'), endLine: optionalText(b.endLine, 40, '结束语'), bgmId }
}

function registerProduction(api: FastifyInstance) {
  api.post('/projects/:id/preview', async req => {
    const b = bodyOf(req, [
      'prompt', 'assetIds', 'draftId', 'ratio', 'duration', 'templateId', 'captions', 'brand', 'endLine', 'bgmId',
      'colorGrade', 'transition', 'exportQuality', 'captionStyle', 'safeZone',
    ])
    const ids = selection(b.assetIds)
    requireFiles(ids)
    const ratio = b.ratio ?? '9:16', duration = b.duration ?? 0
    if (typeof ratio !== 'string' || !['9:16', '16:9', '1:1', '3:4', '4:3'].includes(ratio)) fail(400, '画幅无效')
    if (typeof duration !== 'number' || !Number.isInteger(duration) || duration < 0 || duration > 120) fail(400, '时长范围为 0–120 秒')
    const draftId = b.draftId === undefined ? undefined : key(b.draftId)
    return locked('projects', paramsOf(req).id, box => {
      selectedAssets(box, ids)
      const draft = draftId && selectedDrafts(box, [draftId])[0]
      const prompt = stringField(b.prompt ?? (draft && draft.text), 12000, '制作提示')
      const preview: Preview = { ...productionOptions({ ...brandProductionDefaults(), ...b }), token: randomBytes(32).toString('base64url'), version: box.version, prompt, assetIds: ids,
        draftId, ratio, duration, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() }
      box.preview = preview
      save(box, false)
      return { ...preview, projectId: box.id, assets: ids.map(id => publicAsset(box, box.assets.find(a => a.id === id)!)) }
    })
  })
  api.post('/projects/:id/start', async req => {
    const b = bodyOf(req, ['confirmed', 'token'])
    confirm(b.confirmed)
    const token = key(b.token), id = paramsOf(req).id
    const reserved = await locked('projects', id, box => {
      if (box.runs.some(run => run.token === token)) return { complete: view(box) }
      const p = box.preview
      if (!p || p.token !== token || p.version !== box.version || Date.parse(p.expiresAt) <= Date.now()) fail(409, '确认内容已变更或过期，请重新预览')
      // A valid replay returns above. An unavailable operator service must leave this preview reusable.
      requireOperatorModel()
      const assets = selectedAssets(box, p.assetIds)
      const options = productionOptions(p)
      const run = { ...options, id: newId('run'), createdAt: now(), workerEpoch: processEpoch, token, status: 'starting', prompt: p.prompt, assetIds: [...p.assetIds], ratio: p.ratio, duration: p.duration }
      box.runs.push(run)
      delete box.preview
      // Flush the claim and its directory entry before any billable invocation.
      reserveProduction(id, run.id, run.bgmId, () => save(box, true, true))
      return { run, assets, options }
    })
    if ('complete' in reserved) return reserved.complete
    const { run, assets, options } = reserved
    let result: { status: string; productionProjectId?: string; detail?: string }
    try {
      result = await startProduction({ ...options, projectId: id, runId: run.id, prompt: run.prompt, ratio: run.ratio, duration: run.duration, assets })
    } catch (err) {
      result = { status: 'failed', detail: err instanceof ModelServiceError ? err.message : '启动未完成，请核对制作记录；此确认不会自动重试。' }
    }
    return locked('projects', id, box => {
      const row = box.runs.find(r => r.id === run.id)!
      row.status = result.status
      row.productionProjectId = result.productionProjectId
      row.detail = result.detail
      save(box)
      return view(box)
    })
  })
}

export async function registerWorkflow(app: FastifyInstance) {
  await app.register(async api => {
    api.addHook('onRequest', async (_req, reply) => { reply.header('cache-control', 'private, no-store') })
    api.setErrorHandler((err: Error & {statusCode?: number}, req, reply) => {
      if (err instanceof ModelServiceError) return reply.code(err.statusCode).send({ error: err.message })
      const code = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500
      if (code >= 500) req.log.warn({ route: req.routeOptions.url, code }, 'workflow request failed')
      reply.code(code).send({ error: code >= 500 ? '工作流请求未完成，请稍后查看记录' : err.message })
    })
    registerScope(api, 'work')
    registerScope(api, 'projects')
    registerTransfers(api)
    registerProduction(api)
  }, { prefix: '/api/workflow' })
}
