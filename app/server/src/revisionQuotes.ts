import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { dirs } from './config.js'
import { readJson, writeJson } from './store.js'
import type { RevisionPlan } from './revisionTypes.js'

// A preview is private to the server. Confirmations name an issued quote and
// cannot supply a replacement prompt, target list or price.
function fileFor(projectId:string) {
  if (!/^[\w-]+$/.test(projectId)) throw new Error('项目编号无效')
  return join(dirs.tmp, 'revision-quotes-' + projectId + '.json')
}

function pending(file:string):RevisionPlan[] {
  return existsSync(file) ? readJson<RevisionPlan[]>(file) : []
}

export function rememberQuote(plan:RevisionPlan) {
  const file = fileFor(plan.projectId)
  writeJson(file, [...pending(file).slice(-31), plan], 0o600)
}

export function findQuote(projectId:string, id:string) {
  return pending(fileFor(projectId)).find(plan => plan.id === id && plan.projectId === projectId)
}

export function forgetProjectQuotes(projectId:string) {
  rmSync(fileFor(projectId), { force:true })
}
