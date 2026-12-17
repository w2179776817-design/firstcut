import { createHash, randomUUID } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import type { BillingLine, RecordState } from './trialStore.js'

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,96}$/)
const remoteId = z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]{0,255}$/)
const entry = z.object({ shotId: id, threadId: remoteId, runId: remoteId,
  lineId: z.string().min(1).max(256).regex(/^[^\x00-\x1f\x7f]+$/).refine(s => s === s.trim()),
  credits: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
}).strict()
const form = z.object({ verified: z.literal(true), scope: z.enum(['work','projects']), ownerId: id, versionId: id, quoteId: id, entries: z.array(entry).min(1).max(64) }).strict()
type Bill = z.infer<typeof form>

function assert(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message) }
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const receiptKey = (e: {threadId:string;runId:string}) => JSON.stringify([e.threadId,e.runId])

function safeFile(path: string) {
  assert(realpathSync(path) === path && lstatSync(path).isFile(), '账单记录路径无效')
  return path
}

function fsyncDir(dir: string) {
  const fd = openSync(dir, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function atomic(path: string, data: string) {
  const dir = dirname(path), tmp = join(dir, '.billing-' + randomUUID() + '.tmp')
  try {
    writeFileSync(tmp, data, { flag: 'wx', mode: 0o600, flush: true })
    renameSync(tmp, path)
    fsyncDir(dir)
  } finally { if (existsSync(tmp)) unlinkSync(tmp) }
}

function parseBill(raw: unknown) {
  const parsed = form.safeParse(raw)
  assert(parsed.success, '请先核实供应商账单并标记 verified=true；每条需提供账单行号、镜头、回执和非负整数积分')
  const bill = parsed.data
  assert(bill.scope !== 'work' || bill.ownerId.startsWith('filmwork_'), '普通工作对话没有创作账单')
  const lines = bill.entries.sort((a,b) => a.shotId < b.shotId ? -1 : a.shotId > b.shotId ? 1 : 0)
  assert(new Set(lines.map(e => e.shotId)).size === lines.length && new Set(lines.map(e => e.lineId)).size === lines.length &&
    new Set(lines.map(receiptKey)).size === lines.length, '镜头、供应商订单或外部账单行重复')
  const actual = lines.reduce((n,line) => n + line.credits, 0)
  assert(Number.isSafeInteger(actual), '实扣总额超出可核验范围')
  return {bill,actual,digest:hash(JSON.stringify(bill))}
}

function matchRecord(r: RecordState, b: Bill) {
  assert(r.state.scope === b.scope && r.state.ownerId === b.ownerId, '账单归属与记录不符')
  const versions = r.state.versions.filter(v => v.id === b.versionId || v.quoteId === b.quoteId)
  const v = versions[0], j = Object.hasOwn(r.jobs,b.versionId) ? r.jobs[b.versionId] : undefined
  assert(versions.length === 1 && v.id === b.versionId && v.quoteId === b.quoteId && j, '版本或报价归属不符')
  assert(j.quote.scope === b.scope && j.quote.ownerId === b.ownerId && j.quote.id === b.quoteId &&
    j.quote.operation === v.operation, '确认清单归属不符')
  assert(j.settings.offline === false && ['create','insert','reroll'].includes(v.operation), '仅可对账已确认的真实视频订单')
  assert(['ready','failed','unknown'].includes(v.status), '正在执行的版本不能对账')
  const rows = r.state.ledger.filter(l => l.quoteId === b.quoteId || l.versionId === b.versionId)
  const ledger = rows[0]
  assert(rows.length === 1 && ledger.quoteId === b.quoteId && ledger.versionId === b.versionId &&
    ledger.status !== 'reserved', '缺少唯一的终态账本记录')
  assert(Number.isSafeInteger(j.maxCredits) && j.maxCredits >= 0 && ledger.estimatedCredits === j.quote.estimatedCredits &&
    v.estimatedCredits === j.quote.estimatedCredits && (ledger.approvedMaxCredits === undefined || ledger.approvedMaxCredits === j.maxCredits),
    '已批准预算或报价不一致，请检查原始记录')
  const affected = new Set(j.quote.affectedShotIds)
  assert(affected.size > 0 && affected.size === j.quote.affectedShotIds.length &&
    [...Object.keys(j.receipts),...Object.keys(j.submitted)].every(k => affected.has(k)), '原订单清单与回执不完整或不一致')
  const byShot = new Map(b.entries.map(e => [e.shotId,e]))
  for (const shotId of affected) {
    const shot = v.shots.find(s => s.id === shotId)
    assert(shot && ['ready','failed','unknown'].includes(shot.status), '镜头仍在运行或缺少终态')
    const submitted = Object.hasOwn(j.submitted,shotId) ? j.submitted[shotId] : undefined
    const receipt = Object.hasOwn(j.receipts,shotId) ? j.receipts[shotId] : undefined
    const line = byShot.get(shotId)
    const frozen = j.quote.shots.find(s => s.id === shotId)
    assert(frozen && frozen.localVideoId === shot.localVideoId, '镜头与已确认制作清单不符')
    if (frozen.localVideoId) {
      assert(frozen.providerSeconds === 0 && !receipt && !line && (submitted === undefined || submitted === false),
        '本地视频镜头不应包含供应商订单或扣费行')
      continue
    }
    if (submitted === false) {
      assert(!receipt && !line, '确认未受理的镜头不能有回执或扣费行')
      continue
    }
    assert(submitted === true && receipt?.threadId && receipt.runId, '存在提交状态不明或缺少供应商回执的镜头')
    assert(line && line.threadId === receipt.threadId && line.runId === receipt.runId, '账单行缺失，或与已存镜头回执不匹配')
    byShot.delete(shotId)
  }
  assert(!byShot.size, '账单含其他镜头或版本的订单')
  return {j,v,ledger}
}

/** Hashed claims prevent reusing a statement line or supplier receipt across owners without reading other owners' records. */
function claimLines(dir: string, entries: BillingLine[], digest: string) {
  const paths = entries.flatMap(e => [join(dir,hash('line:' + e.lineId)),join(dir,hash('receipt:' + receiptKey(e)))])
  for (const f of paths) {
    if (existsSync(f)) assert(readFileSync(safeFile(f),'utf8') === digest, '外部账单行或供应商订单已用于另一笔对账')
  }
  // Claims are reserved before publishing totals. After interruption the same batch can finish safely.
  for (const f of paths) if (!existsSync(f)) atomic(f,digest)
}

export function existingDataRoot(value: unknown) {
  assert(typeof value === 'string' && value.length > 1 && isAbsolute(value), '请显式指定现有绝对目录 STUDIO_DATA_DIR')
  const root = resolve(value)
  assert(root !== dirname(root) && lstatSync(root).isDirectory(), '数据目录不存在或含符号链接')
  const real = realpathSync(root)
  assert(real !== dirname(real) && lstatSync(real).isDirectory(), '数据目录不存在或含符号链接')
  return real
}

/** Operational entry point for a stopped single-process studio. Never opens a model, provider or network client. */
export function reconcileTrial(dataDir: string, raw: unknown) {
  const root = existingDataRoot(dataDir)
  const {bill,actual,digest} = parseBill(raw)
  const prefix = join(root,'workflow-v2')
  const file = safeFile(join(prefix,bill.scope,bill.ownerId,'trial','state.json'))
  // All operator invocations share this exclusive lock. The studio process must already be stopped.
  const lock = join(prefix,'.billing-reconcile.lock')
  try { mkdirSync(lock,{mode:0o700}) } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('已有对账操作或遗留锁，请核对停服与进程状态')
    throw e
  }
  try {
    const record = JSON.parse(readFileSync(file,'utf8')) as RecordState
    const {j,v,ledger} = matchRecord(record,bill)
    const overBudget = actual > j.maxCredits
    const replay = Boolean(j.billing)
    if (j.billing) {
      assert(j.billing.digest === digest && ledger.actualCredits === actual && v.actualCredits === actual &&
        ledger.status === 'settled', '已核对记录与本次账单冲突，不可覆盖')
    } else {
      assert(ledger.actualCredits == null && v.actualCredits == null && ledger.status === 'unknown', '已有明确实扣或账本状态冲突，不可覆盖')
    }
    const dir = join(prefix,'.billing-claims')
    if (!existsSync(dir)) mkdirSync(dir,{mode:0o700})
    assert(realpathSync(dir) === dir && lstatSync(dir).isDirectory(), '账单索引路径无效')
    claimLines(dir,bill.entries,digest)
    if (!replay) {
      const at = new Date().toISOString()
      j.billing = { digest, at, entries: bill.entries }
      v.actualCredits = actual
      ledger.actualCredits = actual
      ledger.reconciledAt = at
      ledger.approvedMaxCredits = j.maxCredits
      ledger.overBudget = overBudget
      ledger.status = 'settled'
      record.state.events.push({ at, kind: overBudget ? 'billing_over_budget' : 'billing_reconciled', versionId: v.id,
        detail: '运营已核实供应商逐单账单，实耗 ' + actual + ' 积分。' + (overBudget ? '超过确认上限 ' + j.maxCredits + ' 积分，待核查。' : '') })
      // Quoted inputs, version stage, approval limit and the public directory index remain valid.
      atomic(file,JSON.stringify(record))
    }
    return { versionId: v.id, quoteId: v.quoteId, actualCredits: actual, approvedMaxCredits: j.maxCredits, overBudget, replay }
  } finally { rmdirSync(lock) }
}
