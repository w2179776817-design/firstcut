import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { createServer } from 'vite'

test('development server serves the UI and denies a private app-level fixture', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url))
  const fixture = await mkdtemp(join(root, 'qa-vite-private-'))
  const file = join(fixture, 'settings.json')
  const marker = 'private-development-fixture'
  let vite
  try {
    await writeFile(file, JSON.stringify({ synthetic: marker }))
    vite = await createServer({
      configFile: join(root, 'web', 'vite.config.ts'),
      envDir: false,
      logLevel: 'silent',
      cacheDir: join(fixture, 'vite-cache'),
      optimizeDeps: { noDiscovery: true, include: [] },
      server: { host: '127.0.0.1', port: 0, watch: null, hmr: false },
    })
    await vite.listen()
    const origin = 'http://127.0.0.1:' + vite.httpServer.address().port
    for (const [path, expected] of [['/', '/src/main.tsx'], ['/src/main.tsx', 'createRoot'], ['/@vite/client', 'createHotContext'],
      ['/@fs/' + join(root, 'shared', 'trialTiming.ts'), 'TRIAL_FPS']]) {
      const response = await fetch(origin + path)
      assert.equal(response.status, 200, path)
      assert.ok((await response.text()).includes(expected), path)
    }
    const response = await fetch(origin + '/@fs/' + file)
    assert.equal(response.status, 403)
    assert.ok(!(await response.text()).includes(marker))
  } finally {
    await vite?.close()
    await rm(fixture, { recursive: true, force: true })
  }
})
