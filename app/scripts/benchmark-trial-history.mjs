// From app/: node --import tsx scripts/benchmark-trial-history.mjs
// An independent HTTP client event loop measures delays visible outside the studio process.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'

const updates = 60
const writePeriodMs = 25
const readPeriodMs = 8
const receipt = { threadId: 'fixture-thread', runId: 'fixture-run' }
const orders = [[0, 1, 64, 256], [256, 64, 1, 0]]
const ms = n => Number(n.toFixed(2))

function percentile(samples, fraction) {
  if (!samples.length) return 0
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.ceil(sorted.length * fraction) - 1]
}

async function readTraffic() {
  const times = []
  const pending = new Set()
  async function read() {
    const start = performance.now()
    const response = await fetch(workerData.url)
    assert.equal(response.status, 200)
    const result = await response.json()
    assert.equal(result.ownerId, workerData.owner)
    return performance.now() - start
  }

  for (let i = 0; i < 8; i++) await read()
  const clock = setInterval(() => {
    const request = read().then(elapsed => times.push(elapsed))
    pending.add(request)
    request.then(() => pending.delete(request))
  }, readPeriodMs)
  parentPort.postMessage('started')
  await once(parentPort, 'message')
  clearInterval(clock)
  await Promise.all(pending)
  parentPort.postMessage(times)
}

async function benchmark() {
  const root = mkdtempSync(join(tmpdir(), 'studio-history-benchmark-'))
  process.env.STUDIO_DATA_DIR = root
  process.env.STUDIO_OFFLINE = '1'
  delete process.env.STUDIO_OPERATOR_CONFIG
  const { default: Fastify } = await import('fastify')
  const { registerTrial } = await import('../server/src/trialRoutes.ts')
  const { emptyContainer, save } = await import('../server/src/workflowStore.ts')
  const { buildQuote } = await import('../server/src/trialQuote.ts')
  const { event, folder, persist, readRecord, settings, transaction, videoUrl } = await import('../server/src/trialStore.ts')
  const api = Fastify()

  function seed(id, count, active) {
    const box = emptyContainer('projects', id, '本地存储测量')
    save(box)
    const record = readRecord(box)
    const frozen = settings()
    assert.equal(frozen.offline, true)
    const prompt = '镜头沿桌边缓慢推近，保留茶杯原有纹理、自然的阴影和前景层次。'
    for (let n = 0; n < count; n++) {
      const versionId = 'version_' + String(n).padStart(3, '0')
      const quote = buildQuote(record, box, {
        prompt, seconds: 8, shots: Array.from({length: 4}, () => ({prompt, seconds: 2})),
      })
      const shots = quote.shots.map(shot => ({
        ...shot, status: 'ready',
        url: videoUrl('projects', id, versionId, shot.id),
        posterUrl: videoUrl('projects', id, versionId, shot.id, true),
      }))
      record.state.versions.push({
        id: versionId, createdAt: box.createdAt, operation: quote.operation, ratio: quote.ratio,
        prompt, status: 'ready', shots, quoteId: quote.id, estimatedCredits: quote.estimatedCredits, actualCredits: 0,
      })
      record.jobs[versionId] = { quote, settings: frozen, maxCredits: quote.estimatedCredits, receipts: {}, submitted: {} }
      record.state.ledger.push({
        versionId, quoteId: quote.id, estimatedCredits: quote.estimatedCredits,
        actualCredits: 0, status: 'settled', at: box.createdAt,
      })
      event(record, 'ready', '候选版已就绪，可比较或采纳。', versionId)
    }
    const last = record.state.versions.at(-1)
    if (active) {
      last.status = 'working'
      last.shots[0].status = 'retrieving'
    }
    persist(record)
    return { id, version: last.id, shot: last.shots[0].id }
  }

  try {
    // Start before seeding so startup recovery cannot schedule a synthetic unfinished job.
    await registerTrial(api)
    const base = await api.listen({host: '127.0.0.1', port: 0})
    const reader = seed('bench_reader', 1, false)
    for (const [index, order] of orders.entries()) {
      const round = index + 1
      for (const versions of order) {
        const owner = seed('bench_' + round + '_' + versions, Math.max(1, versions), true)
        const worker = new Worker(new URL(import.meta.url), {
          workerData: { url: base + '/api/trial/projects/' + reader.id, owner: reader.id },
        })
        try {
          assert.deepEqual(await once(worker, 'message'), ['started'])
          const loop = monitorEventLoopDelay({resolution: 1})
          const writeTimes = []
          const sizes = []
          loop.enable()
          const start = performance.now()
          for (let n = 0; n < updates; n++) {
            await sleep(Math.max(1, start + n * writePeriodMs - performance.now()))
            if (!versions) continue  // An equally long, read-only control.
            const begin = performance.now()
            // Exercise the same stage/receipt/event mutation as the worker, without a provider or media job.
            await transaction('projects', owner.id, record => {
              const version = record.state.versions.find(v => v.id === owner.version)
              const shot = version.shots.find(s => s.id === owner.shot)
              shot.status = 'generating'
              record.jobs[version.id].receipts[shot.id] = receipt
              record.jobs[version.id].submitted[shot.id] = true
              event(record, 'generating', '镜头状态已更新', version.id, shot.id)
              persist(record)
            })
            writeTimes.push(performance.now() - begin)
            // persist replaces both complete files. Count their published payload bytes.
            const dir = folder('projects', owner.id)
            sizes.push(statSync(join(dir, 'state.json')).size + statSync(join(dir, 'index.json')).size)
          }
          await sleep(3)
          loop.disable()
          const report = once(worker, 'message')
          worker.postMessage('stop')
          const [reads] = await report
          assert.ok(reads.length > 0)
          if (versions) {
            const dir = folder('projects', owner.id)
            const saved = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
            const summary = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8'))
            assert.deepEqual(saved.jobs[owner.version].receipts[owner.shot], receipt)
            assert.equal(saved.jobs[owner.version].submitted[owner.shot], true)
            assert.equal(saved.state.events.length, versions + updates)
            assert.equal(summary.updatedAt, saved.updatedAt)
          }
          console.log(JSON.stringify({
            round, versions, updates: writeTimes.length, reads: reads.length,
            publishedBytesPerUpdateMedian: percentile(sizes, 0.5),
            updateP95Ms: ms(percentile(writeTimes, 0.95)),
            loopP99Ms: ms(loop.percentile(99) / 1e6), loopMaxMs: ms(loop.max / 1e6),
            otherOwnerGetP95Ms: ms(percentile(reads, 0.95)),
          }))
        } finally {
          await worker.terminate()
        }
      }
    }
  } finally {
    await api.close()
    rmSync(root, {recursive: true, force: true})
  }
}

if (isMainThread) await benchmark()
else await readTraffic()
