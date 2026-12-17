import { createWriteStream, existsSync, openSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { Transform, Writable } from 'node:stream'
import { finished, pipeline } from 'node:stream/promises'
import { MIMEType } from 'node:util'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { nanoid } from 'nanoid'
import { musicUploadLimits } from '../../shared/uploadLimits.js'
import { dirs } from './config.js'
import { AUDIO_EXT, validateUploadedMusic } from './media.js'
import { syncPath } from './store.js'

const incomplete = () => Object.assign(new Error('音乐上传未完整接收，请重新上传。'), { statusCode: 400 })

export function registerMusicUpload(app: FastifyInstance) {
  // A killed process cannot run finally. Only reclaim its private files; a live uploader may share this disk.
  for (const entry of readdirSync(dirs.music, { withFileTypes: true })) {
    const match = /^\.upload-([1-9]\d{0,9})-[\w-]{21}\.part$/.exec(entry.name)
    if (!match || !entry.isFile()) continue
    const pid = Number(match[1])
    if (pid !== process.pid) {
      try { process.kill(pid, 0); continue }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue }
    }
    try { rmSync(join(dirs.music, entry.name), { force: true }) }
    catch (err) { app.log.warn({ err }, '无法清理上次中断的音乐暂存文件') }
  }
  let uploading = 0
  app.post('/api/music', async (req, reply) => {
    if (uploading >= 2) return reply.code(429).send({ error: '正在处理其他配乐，请稍后重试。' })
    uploading++
    try { return await uploadMusic(req) } finally { uploading-- }
  })
}

async function uploadMusic(req: FastifyRequest) {
  if (!req.isMultipart()) throw Object.assign(new Error('请使用文件上传表单。'), { statusCode: 415 })
  const boundary = new MIMEType(req.headers['content-type']!).params.get('boundary')
  if (!boundary) throw incomplete()
  const closing = Buffer.from('\r\n--' + boundary + '--')
  // @fastify/multipart ends its iterator normally for some missing final delimiters.
  // Observe the delimiter even when it is split across network chunks or followed by an epilogue.
  let tail = Buffer.from('\r\n'), closed = false
  const checkBoundary = (chunk: Buffer) => {
    if (closed) return
    const prefix = Buffer.concat([tail, chunk.subarray(0, closing.length)])
    closed = chunk.includes(closing) || prefix.includes(closing)
    tail = Buffer.from((chunk.length >= closing.length ? chunk : prefix).subarray(1 - closing.length))
  }
  const staged: { path: string; name: string }[] = []
  const published: string[] = []
  let bytes = 0
  const interrupted = new AbortController()
  const checkComplete = () => { if (!closed || req.raw.aborted) interrupted.abort() }
  req.raw.on('data', checkBoundary)
  req.raw.once('end', checkComplete)
  req.raw.once('aborted', checkComplete)
  try {
    for await (const part of req.files({ limits: { fileSize: musicUploadLimits.fileSize, files: musicUploadLimits.files, fields: 0 } })) {
      const budget = new Transform({ transform(chunk, _encoding, callback) {
        bytes += chunk.length
        if (bytes > musicUploadLimits.batchSize) return callback(Object.assign(new Error('每批配乐最多 300 MiB。'), { statusCode: 413 }))
        callback(null, chunk)
      } })
      let output: Writable
      if (AUDIO_EXT.has(extname(part.filename).toLowerCase())) {
        const path = join(dirs.music, `.upload-${process.pid}-${nanoid()}.part`)
        const name = `${nanoid(8)}_${basename(part.filename).replace(/[^\w.\-一-龥]/g, '_')}`
        output = createWriteStream(path, { fd: openSync(path, 'wx', 0o600), flush: true })
        staged.push({ path, name })
      } else {
        output = new Writable({ write(_chunk, _encoding, callback) { callback() } })
      }
      await pipeline(part.file, budget, output, { signal: interrupted.signal })
      if (part.file.truncated) throw Object.assign(new Error('每份配乐最多 300 MiB。'), { statusCode: 413 })
    }
    await finished(req.raw, { cleanup: true })
    if (!req.raw.complete || !closed) throw incomplete()
    for (const item of staged) {
      try { await validateUploadedMusic(item.path) }
      catch (error) {
        // An unavailable decoder is a service error; the user cannot fix it by choosing another track.
        if ((error as NodeJS.ErrnoException).code) throw error
        throw Object.assign(new Error('音乐文件缺少可解码的音轨，或内容已损坏。'), { statusCode: 422 })
      }
    }
    if (req.raw.socket.destroyed) throw incomplete()
    // Synchronous same-directory renames keep partially committed batches out of list/preview handlers.
    for (const item of staged) {
      const final = join(dirs.music, item.name)
      if (existsSync(final)) throw new Error('音乐文件名冲突，请重试。')
      renameSync(item.path, final)
      published.push(item.name)
    }
    if (published.length) syncPath(dirs.music)
    return published
  } catch (error) {
    for (const name of published) rmSync(join(dirs.music, name), { force: true })
    if (interrupted.signal.aborted || req.raw.aborted || /terminated early|premature close|unexpected end of multipart/i.test((error as Error).message)) throw incomplete()
    throw error
  } finally {
    req.raw.off('data', checkBoundary)
    req.raw.off('end', checkComplete)
    req.raw.off('aborted', checkComplete)
    for (const item of staged) rmSync(item.path, { force: true })
  }
}
