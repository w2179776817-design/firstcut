#!/usr/bin/env node
// Read-only usage summary for deciding how the creation entrances should converge.
// Prints counts and dates only: no titles, prompts, messages, file names or IDs leave this script.
// Usage: STUDIO_DATA_DIR=/absolute/path/to/data node scripts/usage-summary.cjs
const { existsSync, readdirSync, readFileSync } = require('node:fs')
const { join, resolve } = require('node:path')

const root = process.env.STUDIO_DATA_DIR
if (!root) { console.error('请设置 STUDIO_DATA_DIR（工作室数据目录的绝对路径）。'); process.exit(1) }
const data = resolve(root)

const json = path => { try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return undefined } }
const folders = dir => existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name) : []
const day = value => { const t = Date.parse(value); return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : undefined }
function span(dates) {
  const days = dates.map(day).filter(Boolean).sort()
  return days.length ? days[0] + ' → ' + days.at(-1) : '—'
}
const recent = (dates, n) => dates.filter(d => Date.now() - Date.parse(d) <= n * 86400000).length

// Text conversations ("Work") and video creations from either entrance share the workflow-v2 store.
function containers(scope) {
  return folders(join(data, 'workflow-v2', scope)).map(id => ({ id, box: json(join(data, 'workflow-v2', scope, id, 'container.json')),
    trial: json(join(data, 'workflow-v2', scope, id, 'trial', 'state.json')) })).filter(x => x.box)
}
function films(list, prefix) {
  const owners = list.filter(x => x.id.startsWith(prefix))
  const versions = owners.flatMap(x => x.trial?.state?.versions ?? [])
  const used = owners.filter(x => (x.trial?.state?.versions?.length ?? 0) > 0)
  return {
    '创建次数': owners.length,
    '至少出过一版': used.length,
    '只建未用': owners.filter(x => !(x.trial?.state?.versions?.length) && !x.box.assets?.length).length,
    '版本总数': versions.length,
    '其中首次制作 / 修改': versions.filter(v => v.operation === 'create').length + ' / ' + versions.filter(v => v.operation !== 'create').length,
    '已采用版本的作品': owners.filter(x => x.trial?.state?.currentVersionId).length,
    '近 30 天出版本': recent(versions.map(v => v.createdAt), 30),
    '使用时间段': span(versions.map(v => v.createdAt)),
  }
}

const work = containers('work'), projects = containers('projects')
const chats = work.filter(x => !x.id.startsWith('filmwork_'))
const plain = projects.filter(x => !x.id.startsWith('filmproject_'))
const runs = plain.flatMap(x => x.box.runs ?? [])
const legacy = folders(join(data, 'projects')).map(id => json(join(data, 'projects', id, 'project.json'))).filter(p => p && !p.productionScope)

const summary = {
  '首页输入 → Work 文字对话': {
    '对话数': chats.length,
    '有过消息': chats.filter(x => x.box.messages?.length).length,
    '只建未用': chats.filter(x => !x.box.messages?.length && !x.box.assets?.length && !x.box.drafts?.length).length,
    '消息总数': chats.reduce((n, x) => n + (x.box.messages?.length ?? 0), 0),
    '写过草稿的对话': chats.filter(x => x.box.drafts?.length).length,
    '近 30 天有消息': recent(chats.flatMap(x => (x.box.messages ?? []).map(m => m.createdAt)), 30),
    '使用时间段': span(chats.flatMap(x => (x.box.messages ?? []).map(m => m.createdAt))),
  },
  'B · 对话创作（视频）': films(work, 'filmwork_'),
  'A · 项目创作（视频）': films(projects, 'filmproject_'),
  '原工作区项目（项目对话 + 精修流程）': {
    '项目数': plain.length,
    '开始过制作': plain.filter(x => x.box.runs?.length).length,
    '制作批次总数': runs.length,
    '近 30 天制作': recent(runs.map(r => r.createdAt), 30),
    '使用时间段': span(runs.map(r => r.createdAt)),
  },
  '最早的旧版项目（v1）': { '项目数': legacy.length, '已完成': legacy.filter(p => p.stage === 'done').length, '时间段': span(legacy.map(p => p.createdAt)) },
  '素材库': { '素材数': folders(join(data, 'assets')).filter(id => existsSync(join(data, 'assets', id, 'asset.json'))).length },
  '音乐库': { '音轨数': existsSync(join(data, 'music')) ? readdirSync(join(data, 'music')).filter(f => /\.(mp3|wav|m4a|aac)$/i.test(f)).length : 0 },
}
for (const [section, rows] of Object.entries(summary)) {
  console.log('\n' + section)
  for (const [label, value] of Object.entries(rows)) console.log('  ' + label.padEnd(14, '　') + value)
}
