import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

test('an unavailable executable cannot submit, while a started command without a receipt is ambiguous', async t => {
  const root = await mkdtemp(join(tmpdir(), 'studio-cli-start-'))
  t.after(() => rm(root, {recursive:true, force:true}))
  Object.assign(process.env, {
    STUDIO_DATA_DIR:join(root,'data'), STUDIO_OFFLINE:'0', WORKFLOW_STUB:'0',
    XYQ_ACCESS_KEY:'fake-test-credential-1', XYQ_CLI:join(root,'missing'),
  })
  delete process.env.STUDIO_OPERATOR_CONFIG
  const { submitVideo, NotSubmittedError, UncertainSubmitError } = await import('../server/src/xyq.ts')
  const submit = () => submitVideo({model:'fixture', images:[], duration:4, resolution:'720p', ratio:'16:9', prompt:'fixture'})
  await assert.rejects(submit(), NotSubmittedError)
  process.env.XYQ_CLI = join(root,'non-executable')
  await writeFile(process.env.XYQ_CLI, 'fixture', {mode:0o600})
  await assert.rejects(submit(), NotSubmittedError)

  process.env.XYQ_CLI = join(root,'started.cjs')
  await writeFile(process.env.XYQ_CLI, '#!'+process.execPath+'\n'+
    'require("node:fs").writeFileSync(require("node:path").join(__dirname,"entered"),"started");\n'+
    'setInterval(()=>{},1000);\n', {mode:0o700})
  // Exercise the production timeout and SIGKILL path without a 20-minute wait.
  const timer = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => timer(fn, ms === 20*60_000 ? 1500 : ms, ...args))
  await assert.rejects(submit(), error => error instanceof UncertainSubmitError && /超时/.test(error.message))
  assert.equal(await readFile(join(root,'entered'),'utf8'), 'started')
})
