import { createHash } from 'node:crypto'
import { lstat, open, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'

type Receipt = {threadId:string;runId:string}
type Download = () => Promise<string>
type Check = (path:string) => Promise<void>
const limit = 256 * 1024 * 1024
function cacheFile(out:string,receipt:Receipt) {
  const digest=createHash('sha256').update(JSON.stringify([receipt.threadId,receipt.runId])).digest('hex')
  return join(out,'.provider-source-'+digest+'.mp4')
}
async function checkFile(file:string,check:Check) {
  const s=await lstat(file)
  if (!s.isFile() || s.size===0 || s.size>limit) throw new Error('供应商原片不完整')
  await check(file)
}

/**
 * One immutable source per accepted receipt, inside its own shot directory.
 * Only download() may query the original receipt; neither acquisition path may submit.
 * A failed download or validation never overwrites the previous checkpoint.
 */
export async function retainTrialOutput(out:string,receipt:Receipt,download:Download,check:Check) {
  const dest=cacheFile(out,receipt)
  let existing
  try { existing=await lstat(dest) }
  catch (e) { if ((e as NodeJS.ErrnoException).code!=='ENOENT') throw e }
  if (existing) {
    if (!existing.isFile()) throw new Error('已取回的原片记录无效')
    try { await checkFile(dest,check); return dest }
    catch { /* An incomplete original may be replaced only by a verified download of the same receipt. */ }
  }
  const incoming=await download()
  await checkFile(incoming,check)
  const file=await open(incoming,'r')
  try { await file.sync() } finally { await file.close() }
  // download() materializes inside this shot's private render folder, on the same volume.
  await rename(incoming,dest)
  if (process.platform!=='win32') {
    const dir=await open(out,'r')
    try { await dir.sync() } finally { await dir.close() }
  }
  return dest
}

export async function releaseTrialOutput(out:string,receipt:Receipt) {
  // Publication already succeeded; a cleanup error must not turn a completed shot into a failed one.
  try { await unlink(cacheFile(out,receipt)) }
  catch (e) { if ((e as NodeJS.ErrnoException).code!=='ENOENT') console.warn('已发布镜头的临时原片稍后可清理。') }
}
