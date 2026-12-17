const { execFileSync } = require('node:child_process')
const { lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync } = require('node:fs')
const { dirname, isAbsolute, join, relative, resolve } = require('node:path')

const managedFolders = ['assets', 'projects', 'music', 'tmp', 'workflow-v2']
class PreflightError extends Error {}

function inside(parent, path) {
  const tail = relative(parent, path)
  return !isAbsolute(tail) && tail !== '..' && !tail.startsWith('../')
}

function verifyDataDirectories(setting, cwd, installRoot) {
  if (!setting?.trim()) throw new PreflightError('服务须显式设置外部 STUDIO_DATA_DIR。')
  const swap = ['app', 'app.old', 'app.new', 'incoming', 'recovery'].flatMap(name => {
    const paths = [join(installRoot, name), join(realpathSync(installRoot), name)]
    try { paths.push(realpathSync(paths[0])) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    return paths
  })
  const assertOutside = path => {
    if (swap.some(root => inside(root, path))) throw new PreflightError('业务数据经过发布替换目录。')
  }

  // Check each link target as well as the endpoints. An intermediate link in an old
  // release would disappear even if the full path currently resolved outside it.
  const verify = path => {
    assertOutside(path)
    const parts = path.split('/').filter(Boolean)
    let parent = '/'
    let links = 0
    while (parts.length) {
      const part = parts.shift()
      if (part === '.') continue
      if (part === '..') { parent = dirname(parent); continue }
      const next = join(parent, part)
      assertOutside(next)
      if (!lstatSync(next).isSymbolicLink()) { parent = next; continue }
      if (++links > 40) throw new PreflightError('业务目录的符号链接无法解析。')
      const target = readlinkSync(next)
      if (isAbsolute(target)) parent = '/'
      parts.unshift(...target.split('/').filter(Boolean))
    }
    const stat = statSync(path, { bigint: true })
    if (!stat.isDirectory() || realpathSync(path) !== parent) throw new PreflightError('业务目录不是有效目录。')
    return { path, device: String(stat.dev), inode: String(stat.ino) }
  }

  const data = resolve(cwd, setting)
  const checked = [verify(data)]
  if (inside(realpathSync(data), realpathSync(installRoot)))
    throw new PreflightError('业务目录不能包含发布目录。')
  for (const name of managedFolders) {
    const path = join(data, name)
    try { lstatSync(path) }
    catch (error) { if (error.code === 'ENOENT') continue; throw error }
    checked.push(verify(path))
  }
  return checked
}

function listenerPid(group, port) {
  const readTable = path => {
    try { return readFileSync(path, 'utf8').trim().split('\n').slice(1) }
    catch (error) { if (error.code === 'ENOENT') return []; throw error }
  }
  const listeners = new Set()
  for (const line of [...readTable('/proc/net/tcp'), ...readTable('/proc/net/tcp6')]) {
    const fields = line.trim().split(/\s+/)
    if (fields[3] === '0A' && parseInt(fields[1].split(':').at(-1), 16) === port) listeners.add(`socket:[${fields[9]}]`)
  }
  const owners = []
  for (const pid of readdirSync('/proc').filter(name => /^[0-9]+$/.test(name))) {
    try {
      const member = readFileSync(`/proc/${pid}/cgroup`, 'utf8').split('\n').some(line => {
        const path = line.split(':').at(-1)
        return path === group || path.startsWith(group + '/')
      })
      if (!member) continue
      const fds = `/proc/${pid}/fd`
      if (readdirSync(fds).some(fd => {
        try { return listeners.has(readlinkSync(join(fds, fd))) }
        catch (error) { if (error.code === 'ENOENT') return false; throw error }
      })) owners.push(pid)
    } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error }
  }
  if (owners.length !== 1) throw new PreflightError('无法唯一确认当前工作室的监听进程。')
  return owners[0]
}

const writeProbe = `
const fs = require('node:fs')
const { join } = require('node:path')
const { uid, gid, groups, paths } = JSON.parse(fs.readFileSync(0, 'utf8'))
process.setgroups(groups)
process.setgid(gid)
process.setuid(uid)
for (const {path, device, inode} of paths) {
  const stat = fs.statSync(path, { bigint: true })
  if (!stat.isDirectory() || String(stat.dev) !== device || String(stat.ino) !== inode) process.exit(1)
  fs.rmdirSync(fs.mkdtempSync(join(path, '.studio-deploy-check-')))
}
`

function checkLiveData() {
  const group = execFileSync('systemctl', ['show', 'video-studio', '--property=ControlGroup', '--value'], {
    encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  if (!group.startsWith('/') || group === '/') throw new PreflightError('无法确认工作室的 systemd 服务。')
  const pid = listenerPid(group, 8787)
  const proc = `/proc/${pid}`
  const identity = () => readFileSync(`${proc}/stat`, 'utf8').split(') ').at(-1).split(' ')[19]
  const started = identity()
  // /proc contains the effective startup environment, including values from EnvironmentFile.
  const entry = 'STUDIO_DATA_DIR='
  const settings = readFileSync(`${proc}/environ`, 'utf8').split('\0').filter(value => value.startsWith(entry))
  if (settings.length !== 1) throw new PreflightError('服务须显式设置外部 STUDIO_DATA_DIR。')
  const cwd = readlinkSync(`${proc}/cwd`)
  if (!isAbsolute(cwd) || cwd.endsWith(' (deleted)') || readlinkSync(`${proc}/root`) !== '/' ||
      readlinkSync(`${proc}/ns/user`) !== readlinkSync('/proc/self/ns/user'))
    throw new PreflightError('无法在当前部署布局核实服务目录或用户身份。')
  const paths = verifyDataDirectories(settings[0].slice(entry.length), cwd, '/opt/video-studio')
  const status = readFileSync(`${proc}/status`, 'utf8').split('\n')
  const numbers = key => {
    const values = status.find(line => line.startsWith(key + ':'))?.slice(key.length + 1).trim()
    if (values === undefined || !/^(?:\d+(?:\s+\d+)*)?$/.test(values)) throw new PreflightError('无法核实服务进程的用户身份。')
    return values ? values.split(/\s+/).map(Number) : []
  }
  const [, uid, , fsUid] = numbers('Uid')
  const [, gid, , fsGid] = numbers('Gid')
  if (uid === undefined || gid === undefined || uid !== fsUid || gid !== fsGid) throw new PreflightError('无法核实服务进程的用户身份。')
  const groups = numbers('Groups')
  const args = ['-e', writeProbe]
  const mount = `${proc}/ns/mnt`
  const sharedMounts = readlinkSync(mount) === readlinkSync('/proc/self/ns/mnt')
  try {
    execFileSync(sharedMounts ? process.execPath : 'nsenter', sharedMounts ? args : [`--mount=${mount}`, '--', process.execPath, ...args], {
      cwd: '/', env: { PATH: process.env.PATH }, input: JSON.stringify({ uid, gid, groups, paths }), timeout: 5000,
      stdio: ['pipe', 'ignore', 'pipe'],
    })
  } catch { throw new PreflightError('实际服务用户无法通过业务目录写入检查。') }
  if (!started || identity() !== started) throw new PreflightError('检查期间工作室进程已变更，请重试。')
  return { fingerprint: `${paths[0].device}:${paths[0].inode}`, path: realpathSync(paths[0].path) }
}

if (require.main === module || process.argv[1] === '-') {
  try {
    const live = checkLiveData()
    if (process.argv[2] === '--fingerprint') console.log(live.fingerprint)
    else if (process.argv[2] === '--path') console.log(live.path)
    else console.log('工作室业务目录已通过发布检查。')
  } catch (error) {
    // Unexpected OS errors can contain private filesystem paths. Keep deploy output limited.
    console.error(`业务目录检查失败。${error instanceof PreflightError ? error.message : '请检查工作室进程及数据目录。'}`)
    process.exitCode = 1
  }
}

module.exports = { verifyDataDirectories }
