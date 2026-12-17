import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ensureCoverage } from '../server/src/coverage.ts'
import { getTemplate } from '../server/src/templates.ts'

for (const count of [1, 2]) {
  test(`adding ${count} omitted video(s) keeps montages anchored to their original shots`, () => {
    const shots = ['opening', 'ending'].map((id, index) => ({ id, index, kind: 'ai_reference' }))
    const montages = [
      ['intro', -1], ['early', 0], ['after-ending', 1], ['also-after-ending', 1], ['unmatched', 2],
    ].map(([id, afterShot]) => ({ id, afterShot, assetIds: [id], style: 'flash' }))
    const sb = { shots, montages }
    const videos = Array.from({ length: count }, (_, i) => ({ id: 'video-' + i, kind: 'video', duration: 2 }))
    const assets = [...videos, { id: 'extra-image', kind: 'image' }]
    const tpl = getTemplate('tvc')

    assert.deepEqual(ensureCoverage(sb, assets, tpl), assets.map(a => a.id))
    assert.deepEqual(shots.map(s => s.source?.assetId ?? s.id), ['opening', ...videos.map(v => v.id), 'ending'])
    assert.deepEqual(shots.map(s => s.index), shots.map((_, i) => i))
    assert.deepEqual(montages.slice(0, 4).map(m => m.afterShot), [-1, 0, count + 1, count + 1])
    assert.ok(montages[4].afterShot >= shots.length, 'an unmatched historical anchor still falls through to the end')
    assert.equal(montages[5].afterShot, count, 'the newly created montage stays before the ending')
    const snapshot = structuredClone(sb)
    assert.deepEqual(ensureCoverage(sb, assets, tpl), [])
    assert.deepEqual(sb, snapshot)
  })
}
