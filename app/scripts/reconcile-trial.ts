import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { existingDataRoot, reconcileTrial } from '../server/src/trialReconcile.js'

try {
  const root = existingDataRoot(process.env.STUDIO_DATA_DIR)
  const [flag,path,...extra] = process.argv.slice(2)
  if (flag !== '--service-stopped' || !path || !isAbsolute(path) || extra.length)
    throw new Error('请先停服，再运行 reconcile-trial.ts --service-stopped /绝对路径/已核实账单.json')
  const file = resolve(path), stat = lstatSync(file)
  if (!stat.isFile() || stat.size < 2 || stat.size > 256 * 1024) throw new Error('账单必须是 256 KiB 以内的普通 JSON 文件')
  const realFile = realpathSync(file)
  if (!lstatSync(realFile).isFile()) throw new Error('账单必须是 256 KiB 以内的普通 JSON 文件')
  const result = reconcileTrial(root, JSON.parse(readFileSync(realFile,'utf8')))
  process.stdout.write(JSON.stringify(result) + '\n')
} catch (e) {
  const msg = e instanceof SyntaxError ? '账单或本地记录不是有效 JSON' : e instanceof Error ? e.message : '对账未完成'
  process.stderr.write(msg + '\n')
  process.exitCode = 1
}
