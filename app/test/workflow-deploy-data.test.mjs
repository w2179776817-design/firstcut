import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import checker from '../scripts/check-deploy-data.cjs'

function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'studio-deploy-data-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const install = join(root, 'studio')
  const live = join(install, 'app')
  const external = join(root, 'business')
  for (const path of [external, join(live, 'data'), join(install, 'app.old', 'data'), join(install, 'app.new', 'data'),
    join(install, 'recovery'), join(install, 'incoming')])
    mkdirSync(path, { recursive: true })
  return { root, install, live, external, verify: value => checker.verifyDataDirectories(value, live, install) }
}

test('release preflight accepts absolute and relative data outside all release directories', t => {
  const { root, external, verify } = fixture(t)
  assert.equal(verify(external)[0].path, external)
  assert.equal(verify('../../business')[0].path, external)
  const alias = join(root, 'safe-alias')
  symlinkSync(external, alias)
  assert.equal(verify(alias)[0].inode, verify(external)[0].inode)
})

test('release preflight refuses default data and every direct or normalized swap path', t => {
  const { install, root, verify } = fixture(t)
  for (const setting of [undefined, '']) assert.throws(() => verify(setting), /显式设置外部 STUDIO_DATA_DIR/)
  for (const setting of ['data', join(install, 'app.old', 'data'), '../app.new/data', '../outside/../app/data',
    join(install, 'recovery'), join(install, 'incoming')])
    assert.throws(() => verify(setting), /发布替换目录/)
  for (const setting of [root, install]) assert.throws(() => verify(setting), /不能包含发布目录/)
})

test('release preflight refuses direct or intermediate release symlinks and linked storage subfolders', t => {
  const { root, install, live, external, verify } = fixture(t)
  const direct = join(root, 'data-in-live')
  symlinkSync(join(live, 'data'), direct)
  assert.throws(() => verify(direct), /发布替换目录/)
  const viaRelease = join(root, 'via-release')
  symlinkSync(external, join(live, 'external'))
  symlinkSync('studio/app/external', viaRelease)
  assert.throws(() => verify(viaRelease), /发布替换目录/)
  symlinkSync(join(install, 'app.old', 'data'), join(external, 'projects'))
  assert.throws(() => verify(external), /发布替换目录/)
})

test('release preflight refuses an unavailable directory or regular file instead of creating it', t => {
  const { root, verify } = fixture(t)
  assert.throws(() => verify(join(root, 'missing')), { code: 'ENOENT' })
  const file = join(root, 'file')
  writeFileSync(file, 'fixture')
  assert.throws(() => verify(file), /不是有效目录/)
})

test('a candidate checks the confirmed physical directory before initializing storage', t => {
  const { root, live, external } = fixture(t)
  const src = join(live, 'server', 'src')
  mkdirSync(src, { recursive: true })
  const config = join(src, 'config.ts')
  copyFileSync(new URL('../server/src/config.ts', import.meta.url), config)
  symlinkSync(fileURLToPath(new URL('../node_modules/', import.meta.url)), join(live, 'node_modules'), 'dir')
  writeFileSync(join(live, 'package.json'), '{"type":"module"}')
  const { dev, ino } = statSync(external, { bigint: true })
  writeFileSync(join(live, '.deploy-data-identity'), String(dev) + ':' + String(ino) + '\n')
  const alias = join(root, 'confirmed-storage')
  symlinkSync(external, alias)
  const changed = join(root, 'different-storage')
  mkdirSync(changed)

  const start = data => spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module',
    '-e', 'await import(process.argv[1])', pathToFileURL(config).href],
  { cwd:live, env:{ HOME:root, STUDIO_DATA_DIR:data, TSX_DISABLE_CACHE:'1' }, encoding:'utf8', timeout:5000 })

  const refused = start(changed)
  assert.equal(refused.status, 1, refused.stderr)
  assert.match(refused.stderr, /实际业务目录与发布前核验的目录不一致/)
  assert.equal(existsSync(join(changed, 'projects')), false)
  const accepted = start(alias)
  assert.equal(accepted.status, 0, accepted.stderr)
  assert.ok(existsSync(join(external, 'projects')))
})
