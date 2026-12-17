import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import Fastify from 'fastify'
import { build as esbuild } from 'esbuild'
import ffmpegStatic from 'ffmpeg-static'
import ffprobeStatic from 'ffprobe-static'

const ffmpegBin = process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg'
const ffprobeBin = process.env.FFPROBE_PATH || ffprobeStatic.path || 'ffprobe'
const root = mkdtempSync(join(tmpdir(), 'studio-p2-p3-'))
const dataDir = join(root, 'data')
const cli = join(root, 'provider.cjs')
const toneFile = join(root, 'tone-mode')
process.env.STUDIO_DATA_DIR = dataDir
process.env.STUDIO_OFFLINE = '0'
process.env.WORKFLOW_STUB = '0'
process.env.FFMPEG_PATH = ffmpegBin
process.env.FFPROBE_PATH = ffprobeBin
process.env.XYQ_CLI = cli
process.env.XYQ_ACCESS_KEY = 'fake-test-credential-1'
delete process.env.STUDIO_OPERATOR_CONFIG

function ff(args) {
  return execFileSync(ffmpegBin, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-filter_threads', '1', '-filter_complex_threads', '1', ...args])
}
function makeToneClip(out, color, hz, seconds = 5) {
  ff([
    '-f', 'lavfi', '-i', `color=c=${color}:s=128x72:r=24:d=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=48000:duration=${seconds}`,
    '-c:v', 'libx264', '-threads:v', '1', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', out,
  ])
}
function energy(path, hz) {
  const pcm = ff(['-ss', '1', '-i', path, '-t', '0.5', '-vn', '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1'])
  let real = 0, imag = 0
  for (let i = 0; i < pcm.length / 2; i++) {
    const angle = 2 * Math.PI * hz * i / 48000
    const value = pcm.readInt16LE(2 * i)
    real += value * Math.cos(angle)
    imag += value * Math.sin(angle)
  }
  return Math.hypot(real, imag)
}

makeToneClip(join(root, 'A.mp4'), 'lime', 440, 5)
makeToneClip(join(root, 'B.mp4'), 'yellow', 1200, 5)
writeFileSync(toneFile, 'A')
writeFileSync(cli, `#!/usr/bin/env node
const fs = require('node:fs'), p = require('node:path'), argv = process.argv.slice(2);
const mode = fs.readFileSync(p.join(__dirname, 'tone-mode'), 'utf8');
if (argv[0] === 'generate-video') {
  console.log(JSON.stringify({ thread_id: 't-' + mode, run_id: 'r-' + mode }));
} else if (argv[0] === 'query-result') {
  const dest = argv[argv.indexOf('--download-dir') + 1];
  fs.copyFileSync(p.join(__dirname, mode + '.mp4'), p.join(dest, 'out.mp4'));
  console.log(JSON.stringify({ status: 'succeeded', videos: [{ output_path: 'out.mp4' }] }));
} else process.exit(2);
`, { mode: 0o700 })

const { dirs } = await import('../server/src/config.ts')
const { writeJson, readJson } = await import('../server/src/store.ts')
const { containerDir, emptyContainer, getContainer, listLibrary, save } = await import('../server/src/workflowStore.ts')
const { registerTrialOwners } = await import('../server/src/trialOwners.ts')
const { registerTrial } = await import('../server/src/trialRoutes.ts')
const { existingDataRoot, reconcileTrial } = await import('../server/src/trialReconcile.ts')
const { buildQuote } = await import('../server/src/trialQuote.ts')
const { executeTrialShot } = await import('../server/src/trialWorker.ts')
const transOut = join(root, 'transitions.cjs')
await esbuild({
  entryPoints: ['web/src/transitions.ts'],
  bundle: true, outfile: transOut, format: 'cjs', platform: 'node',
  loader: { '.css': 'empty' },
})
const { motionBetween } = await import(transOut)

const api = Fastify()
registerTrialOwners(api)
await registerTrial(api)
await api.ready()

after(async () => {
  await api.close()
  rmSync(root, { recursive: true, force: true })
})

test('RISK-06: motionBetween recognizes Android WebView aliased studio routes', () => {
  assert.equal(motionBetween('/projects', '/p/abstudio1_A_filmproject_demo'), 'open')
  assert.equal(motionBetween('/p/abstudio1_A_filmproject_demo', '/projects'), 'close')
  assert.equal(motionBetween('/', '/p/abstudio1_B_filmwork_demo'), 'open')
  assert.equal(motionBetween('/p/abstudio1_B_filmwork_demo', '/'), 'close')
})

test('RISK-07: updating project group does not bump container version or invalidate live quote', async () => {
  const created = (await api.inject({ method: 'POST', url: '/api/trial/owners/projects', payload: { title: '分组并发测试' } })).json()
  const before = getContainer('projects', created.id)
  const quoted = await api.inject({
    method: 'POST',
    url: `/api/trial/projects/${created.id}/quote`,
    payload: { operation: 'create', prompt: '茶杯特写', seconds: 4 },
  })
  assert.equal(quoted.statusCode, 200, quoted.body)
  const grouped = await api.inject({
    method: 'POST',
    url: `/api/trial/project-group/${created.id}`,
    payload: { group: '春季探店', confirmed: true },
  })
  assert.equal(grouped.statusCode, 200, grouped.body)
  const afterBox = getContainer('projects', created.id)
  assert.equal(afterBox.trialGroup, '春季探店')
  assert.equal(afterBox.version, before.version, 'editing display group must not bump box.version')

  const confirmed = await api.inject({
    method: 'POST',
    url: `/api/trial/projects/${created.id}/confirm`,
    payload: { confirmed: true, quoteId: quoted.json().id, maxCredits: quoted.json().estimatedCredits },
  })
  assert.equal(confirmed.statusCode, 200, confirmed.body)
})

test('RISK-08: listLibrary returns newest assets first regardless of filesystem order', () => {
  const samples = [
    { id: 'asset_zzz_old', createdAt: '2025-01-01T10:00:00.000Z', name: 'old.jpg' },
    { id: 'asset_aaa_mid', createdAt: '2026-06-01T10:00:00.000Z', name: 'mid.jpg' },
    { id: 'asset_mmm_new', createdAt: '2026-11-25T10:00:00.000Z', name: 'new.jpg' },
  ]
  for (const s of samples) {
    const dir = join(dirs.assets, s.id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'asset.json'), JSON.stringify({
      id: s.id, kind: 'image', originalName: s.name, file: `assets/${s.id}/${s.name}`, createdAt: s.createdAt,
    }))
  }
  const listed = listLibrary()
  assert.deepEqual(listed.slice(0, 3).map(x => x.id), ['asset_mmm_new', 'asset_aaa_mid', 'asset_zzz_old'])
})

test('BUG-15: existingDataRoot canonicalizes macOS tmpdir while still rejecting symlinked data root', () => {
  const real = existingDataRoot(dataDir)
  assert.ok(existsSync(real))
  const linkDir = join(root, 'symlink-data-root')
  symlinkSync(dataDir, linkDir)
  assert.throws(() => existingDataRoot(linkDir), /符号链接/)

  const billRoot = mkdtempSync(join(tmpdir(), 'studio-reconcile-macos-'))
  try {
    const statePath = join(billRoot, 'workflow-v2', 'work', 'filmwork_mac', 'trial', 'state.json')
    mkdirSync(dirname(statePath), { recursive: true })
    const shot = { id: 's1', status: 'ready' }
    writeFileSync(statePath, JSON.stringify({
      state: {
        scope: 'work', ownerId: 'filmwork_mac', revision: 1,
        versions: [{ id: 'v1', quoteId: 'q1', status: 'unknown', operation: 'create', estimatedCredits: 24, actualCredits: null, shots: [shot] }],
        ledger: [{ quoteId: 'q1', versionId: 'v1', estimatedCredits: 24, approvedMaxCredits: 24, actualCredits: null, status: 'unknown', at: 't' }],
        events: [],
      },
      jobs: {
        v1: {
          quote: { id: 'q1', scope: 'work', ownerId: 'filmwork_mac', operation: 'create', affectedShotIds: ['s1'], estimatedCredits: 24, shots: [shot] },
          maxCredits: 24, settings: { offline: false }, receipts: { s1: { threadId: 't1', runId: 'r1' } }, submitted: { s1: true },
        },
      },
    }))
    const res = reconcileTrial(billRoot, {
      verified: true, scope: 'work', ownerId: 'filmwork_mac', versionId: 'v1', quoteId: 'q1',
      entries: [{ shotId: 's1', threadId: 't1', runId: 'r1', lineId: 'inv-mac-1', credits: 24 }],
    })
    assert.equal(res.actualCredits, 24)
  } finally {
    rmSync(billRoot, { recursive: true, force: true })
  }
})

test('BUG-11 & RISK-09: readable shot stage logs + full-shot reroll defaults to new shot audio while partial/opt-in preserves parent audio', async () => {
  const created = (await api.inject({ method: 'POST', url: '/api/trial/owners/projects', payload: { title: '重做声音与日志测试' } })).json()
  const baseUrl = `/api/trial/projects/${created.id}`
  writeFileSync(toneFile, 'A')
  const q1 = (await api.inject({ method: 'POST', url: baseUrl + '/quote', payload: { operation: 'create', prompt: '厨房炒菜', seconds: 4 } })).json()
  await api.inject({ method: 'POST', url: baseUrl + '/confirm', payload: { confirmed: true, quoteId: q1.id, maxCredits: q1.estimatedCredits } })
  let state
  for (let i = 0; i < 120; i++) {
    state = (await api.inject({ url: baseUrl })).json()
    if (state.versions[0]?.status === 'ready') break
    await delay(50)
  }
  assert.equal(state.versions[0].status, 'ready', JSON.stringify(state.versions[0]))
  // BUG-11: readable phase logs, zero raw '镜头状态已更新' spam
  const details = state.events.map(e => e.detail)
  assert.ok(details.some(d => d.includes('镜头 01 正在提交生成')), 'missing submitting log: ' + JSON.stringify(details))
  assert.ok(details.some(d => d.includes('镜头 01 正在生成画面')), 'missing generating log: ' + JSON.stringify(details))
  assert.ok(details.some(d => d.includes('镜头 01 已取回素材')), 'missing retrieving log: ' + JSON.stringify(details))
  assert.ok(!details.includes('镜头状态已更新'), 'must not repeat generic message')

  // RISK-09 quote defaults
  const v1 = state.versions[0]
  const shotId = v1.shots[0].id
  const box = getContainer('projects', created.id)
  const rec = { state }
  const fullQuote = buildQuote(rec, box, { operation: 'reroll', versionId: v1.id, shotId, prompt: '户外夜景' })
  assert.equal(fullQuote.keepOriginalAudio, false)
  const optInQuote = buildQuote(rec, box, { operation: 'reroll', versionId: v1.id, shotId, prompt: '户外夜景', keepOriginalAudio: true })
  assert.equal(optInQuote.keepOriginalAudio, true)
  const rangedQuote = buildQuote(rec, box, { operation: 'reroll', versionId: v1.id, shotId, prompt: '只换中段', range: { start: 1, end: 2.5 } })
  assert.equal(rangedQuote.keepOriginalAudio, true)

  // Execute full-shot reroll with keepOriginalAudio: false -> new 1200 Hz audio must win over parent 440 Hz
  writeFileSync(toneFile, 'B')
  const q2 = (await api.inject({ method: 'POST', url: baseUrl + '/quote', payload: { operation: 'reroll', versionId: v1.id, shotId, prompt: '户外夜景' } })).json()
  assert.equal(q2.keepOriginalAudio, false)
  await api.inject({ method: 'POST', url: baseUrl + '/confirm', payload: { confirmed: true, quoteId: q2.id, maxCredits: q2.estimatedCredits } })
  for (let i = 0; i < 120; i++) {
    state = (await api.inject({ url: baseUrl })).json()
    if (state.versions[1]?.status === 'ready') break
    await delay(50)
  }
  const v2 = state.versions[1]
  assert.equal(v2.status, 'ready', JSON.stringify(v2))
  const v2File = join(root, 'v2-final.mp4')
  const download = await api.inject({ url: v2.finalUrl })
  assert.equal(download.statusCode, 200)
  writeFileSync(v2File, download.rawPayload)
  assert.ok(energy(v2File, 1200) > 100 * energy(v2File, 440), 'full-shot reroll should carry new 1200 Hz audio')

  // Execute explicit keepOriginalAudio: true -> parent 440 Hz audio must be preserved
  const ownerRoot = containerDir('projects', created.id)
  const clipA = join(ownerRoot, 'trial', 'versions', v1.id, 'shots', shotId, 'clip.mp4')
  const rawA = join(ownerRoot, 'trial', 'versions', v1.id, 'shots', shotId, 'source.mp4')
  const keptDir = join(ownerRoot, 'trial', 'versions', 'v_keep', 'shots', shotId)
  await executeTrialShot({
    scope: 'projects', ownerId: created.id, versionId: 'v_keep', operation: 'reroll',
    shot: { ...v1.shots[0], handleFrames: 6, providerSeconds: 5 },
    media: [], ratio: v1.ratio, outDir: keptDir, keepOriginalAudio: true,
    source: { path: clipA, rawPath: rawA, seconds: v1.shots[0].seconds, sourceStartFrame: 6, sourceFrames: 120 },
    onStage: async () => {},
  })
  assert.ok(energy(join(keptDir, 'clip.mp4'), 440) > 100 * energy(join(keptDir, 'clip.mp4'), 1200), 'opt-in keepOriginalAudio preserves parent 440 Hz audio')
})

test('RISK-11: writeJson writes atomically with unique temp files and leaves zero temp residue', () => {
  const dir = join(root, 'atomic-json')
  mkdirSync(dir, { recursive: true })
  const target = join(dir, 'sample.json')
  writeJson(target, { ok: true, n: 1 }, 0o600, true)
  assert.deepEqual(readJson(target), { ok: true, n: 1 })
  assert.deepEqual(readdirSync(dir), ['sample.json'])
})
