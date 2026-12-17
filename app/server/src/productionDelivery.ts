import { lstatSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { DATA_DIR, dataPath } from './config.js'
import { coverageReport } from './coverage.js'
import { projectAssets } from './projectAssets.js'
import type { Asset, MontageBlock, Project, Shot } from './types.js'

export function usableProjectVideo(p: Project, output?: string) {
  if (typeof output !== 'string' || !output.startsWith(`projects/${p.id}/`) || !/\.mp4$/i.test(output) ||
    output.split('/').some(part => !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(part))) return
  try {
    const path = join(realpathSync(DATA_DIR), output)
    const stat = lstatSync(path)
    if (stat.isFile() && stat.size > 0 && realpathSync(path) === path) return path
  } catch { /* A missing part is repairable work, not a playable output. */ }
}

export function publishedProductionFinal(p: Project) {
  const selected = p.productionScope?.assetIds
  if (!Array.isArray(selected) || !usableProjectVideo(p, p.final)) return false
  const coverage = p.coverage
  if (coverage) {
    if (coverage.total !== selected.length || coverage.covered !== selected.length || !Array.isArray(coverage.items)) return false
    const covered = new Set(coverage.items.filter(it => typeof it.at === 'number' && Number.isFinite(it.at) && it.at >= 0).map(it => it.assetId))
    if (covered.size !== selected.length || !selected.every(id => covered.has(id))) return false
  } else if (selected.length) return false
  if (p.verifiedFinal === p.final) return true
  // New renders retain an explicit publication marker. Older files only have
  // the coverage record and the original rendered part statuses as evidence.
  const parts = [...(p.storyboard?.shots ?? []), ...(p.storyboard?.montages ?? [])]
  return parts.length > 0 && parts.every(part => part.status === 'done' && Boolean(part.output))
}

export function publicProductionStage(p: Project, published?: boolean) {
  if (p.productionScope && p.stage === 'done' && !(published ?? publishedProductionFinal(p))) return 'review_shots'
  return p.stage
}

export function isLocalShot(s: Shot) {
  return s.kind === 'local_motion' || s.kind === 'source_video'
}

export function inspectProductionDelivery(p: Project, replacing = new Set<string>()) {
  const shots: Shot[] = p.storyboard?.shots ?? []
  const montages: MontageBlock[] = p.storyboard?.montages ?? []
  const missingShots = shots.filter(s => !replacing.has(s.id) && (s.status !== 'done' || !usableProjectVideo(p, s.output)))
  const missingMontages = montages.filter(m => m.status !== 'done' || !usableProjectVideo(p, m.output))
  const published = publishedProductionFinal(p)
  let assets: Asset[]
  try {
    assets = projectAssets(p)
    if (new Set(assets.map(a => a.id)).size !== assets.length || assets.some(a => !lstatSync(dataPath(a.file)).size))
      throw new Error('选定素材无效')
  } catch {
    return {missingShots, missingMontages, published, ready:false, canRepairLocal:false,
      problem:'本批确认的素材文件缺失或无法读取，请先恢复原素材。'}
  }
  const coverage = p.storyboard && coverageReport(p.storyboard, assets)
  const uncovered = Boolean(coverage && coverage.covered !== coverage.total)
  const canRepairLocal = uncovered || missingShots.some(isLocalShot) || missingMontages.length > 0
  if (uncovered || missingShots.length || missingMontages.length || !shots.length && !montages.length) {
    const problem = uncovered ? '有已确认素材尚未安排出场，请先补做本地素材。'
      : canRepairLocal ? '有本地镜头或穿插素材尚未就绪，请先补做。'
        : '所有镜头和穿插素材就绪后才能合成。'
    return {assets, missingShots, missingMontages, uncovered, published, ready:false, canRepairLocal, problem}
  }
  const problem = p.stage === 'done' && !published ? '以前的成片未通过完整覆盖检查，请重新合成。' : undefined
  return {assets, missingShots, missingMontages, uncovered, published, ready:true, canRepairLocal:false, problem}
}
