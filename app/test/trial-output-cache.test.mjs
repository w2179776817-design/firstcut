import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { retainTrialOutput, releaseTrialOutput } from '../server/src/trialOutputCache.ts'

test('retained output belongs only to its exact accepted receipt, and only a valid replacement can replace it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'trial-paid-source-'))
  t.after(() => rm(dir, { recursive:true, force:true }))
  const first = { threadId:'thread-1', runId:'run-1' }
  const second = { threadId:'thread-1', runId:'run-2' }
  const get = content => async () => {
    const candidate = join(dir,'query-result.mp4')
    await writeFile(candidate,content)
    return candidate
  }
  const check = expected => async file => { assert.equal(await readFile(file,'utf8'),expected) }
  const source = await retainTrialOutput(dir,first,get('clip-one'),check('clip-one'))
  const other = await retainTrialOutput(dir,second,get('clip-two'),check('clip-two'))
  assert.notEqual(source,other)
  await writeFile(source,'truncated')
  await assert.rejects(retainTrialOutput(dir,first,get('invalid'),check('clip-one')))
  assert.equal(await readFile(source,'utf8'),'truncated')
  assert.equal(await retainTrialOutput(dir,first,get('clip-one'),check('clip-one')),source)
  await releaseTrialOutput(dir,first)
  await assert.rejects(readFile(source),{code:'ENOENT'})
  assert.equal(await readFile(other,'utf8'),'clip-two')
})
