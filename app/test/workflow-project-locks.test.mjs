import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const data = await mkdtemp(join(tmpdir(), 'project-locks-'))
process.env.STUDIO_DATA_DIR = data
const { deleteProject, getProject, saveProject, updateProject } = await import('../server/src/store.ts')
after(() => rm(data, { recursive: true, force: true }))

async function create(id) {
  await mkdir(join(data, 'projects', id), { recursive: true })
  await saveProject({ id, title: id, creditsSpent: 0 })
}

// Inspect the actual queue for its first synchronous enqueue. Keep the store's
// lock map private, and restore the native method before any I/O takes place.
function observeEnqueue(t, id, run) {
  let locks
  const set = Map.prototype.set
  const spy = t.mock.method(Map.prototype, 'set', function (key, value) {
    if (key === id && value instanceof Promise) locks = this
    return set.call(this, key, value)
  })
  try {
    const operation = run()
    assert.ok(locks instanceof Map)
    return { operation, locks }
  } finally { spy.mock.restore() }
}

test('completed project updates, deletes and failed lookups release their lock entries', async t => {
  const ids = Array.from({ length: 64 }, (_, i) => 'lock-count-' + i)
  await Promise.all(ids.map(create))
  const increment = id => updateProject(id, p => { p.creditsSpent++ })
  const { operation, locks } = observeEnqueue(t, ids[0], () => increment(ids[0]))
  const firstTail = locks.get(ids[0])
  const updated = await Promise.all([operation, ...ids.slice(1).map(increment)])
  assert.ok(updated.every(p => p.creditsSpent === 1))
  await Promise.all(ids.slice(0, 32).map(deleteProject))
  await assert.rejects(increment(ids[0]), /项目不存在/)
  t.diagnostic('after 64 distinct project updates, 32 deletes and a failed lookup: ' + locks.size + ' lock entries')
  assert.equal(locks.size, 0)
  assert.equal(await firstTail, undefined, 'queue tails must not retain the saved project object')
})

test('a failed queued write yields to later writes and deletion on the same project', { timeout: 10000 }, async t => {
  const id = 'lock-order', other = 'lock-independent'
  await Promise.all([create(id), create(other)])
  const firstGate = Promise.withResolvers(), secondGate = Promise.withResolvers()
  const firstEntered = Promise.withResolvers(), secondEntered = Promise.withResolvers()
  const entered = []
  const { operation: first, locks } = observeEnqueue(t, id, () => updateProject(id, async p => {
    entered.push('first')
    firstEntered.resolve()
    await firstGate.promise
    p.title = 'first saved'
  }))
  await firstEntered.promise
  const second = assert.rejects(updateProject(id, async p => {
    entered.push('second')
    secondEntered.resolve()
    await secondGate.promise
    p.title = 'uncommitted'
    throw new Error('failed update')
  }), /failed update/)
  const independent = await updateProject(other, p => { p.title = 'independent' })
  firstGate.resolve()
  const firstResult = await first
  await secondEntered.promise
  const hasQueuedTail = locks.has(id)
  const third = updateProject(id, p => {
    entered.push(p.title)
    p.title = 'third saved'
  })
  const deletion = deleteProject(id)
  secondGate.resolve()
  await second
  assert.equal((await third).title, 'third saved')
  await deletion
  assert.equal(independent.title, 'independent')
  assert.equal(firstResult.title, 'first saved')
  assert.ok(hasQueuedTail, 'the first completion must keep the later writer queued')
  assert.deepEqual(entered, ['first', 'second', 'first saved'])
  assert.equal(await getProject(id), undefined)
  assert.equal(locks.size, 0)
})
