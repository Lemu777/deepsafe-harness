/**
 * 人味改写（humanizer）12B GGUF 的目录、文件与 llama-server 管理。
 *
 * 模型来自 https://huggingface.co/jialinyyzz/humanizer （Apache-2.0，base Gemma 4 12B）。
 * 目录固定在 <appDir>/on-device/humanizer/；运行时复用 on-device/runtime/llama-server。
 * 默认不下载任何权重。
 */
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

export const HUMANIZER_CONTEXT = 8192
export const HUMANIZER_API_KEY = 'deepsafe-humanizer'
export const HUMANIZER_REPO = 'jialinyyzz/humanizer'
export const HUMANIZER_BASE = 'https://hf-mirror.com/jialinyyzz/humanizer/resolve/main'

/** 逐字节照抄 prompt_format.json 的 instr（不要翻译、不要改空行）。 */
export const HUMANIZER_INSTR = [
  'Rewrite the text below so it reads like a person wrote it, not a language model.',
  '',
  'Reorganize it as you see fit. Vary sentence length on purpose. Cut hedging,',
  'throat-clearing, and any sentence that only announces what comes next.',
  'Prefer the concrete word over the abstract one. It is fine to sound uneven.',
  '',
  'Every fact, number, unit, date, name and quotation must survive unchanged.',
].join('\n')
export const HUMANIZER_SEP = '\n\n### Rewritten:\n\n'

/** 量化目录（大小 / sha256 / 官方表里的推荐内存）。 */
export const HUMANIZER_QUANTS = {
  iq2_xs: {
    id: 'iq2_xs', label: 'IQ2_XS · QAT', fileName: 'humanizer-12b-IQ2_XS-QAT.gguf',
    bytes: 3893632896, sha256: '383e5ca8f1f48ab5f65013adbc1965fa70d1d1afa6c45d932c34b854e38edbb5',
    minMemoryGiB: 8,
  },
  q3: {
    id: 'q3', label: 'Q3 · QAT', fileName: 'humanizer-12b-Q3-QAT.gguf',
    bytes: 5587794816, sha256: '307bbfdf66fb22bf98aaa93fe7d54a713bf167e646073dc0cf10870b1525eb94',
    minMemoryGiB: 12,
  },
  q4: {
    id: 'q4', label: 'Q4_K_M', fileName: 'humanizer-12b-Q4_K_M.gguf',
    bytes: 7625160864, sha256: '2229574dec5178629575ee4a153dfee7d9e924ab997d0ad9d2ac622b67e44834',
    minMemoryGiB: 14,
  },
  q6: {
    id: 'q6', label: 'Q6_K', fileName: 'humanizer-12b-Q6_K.gguf',
    bytes: 10029799584, sha256: 'c98f03bb9e71456181f99b0e1d3391e07ce1afc357f9db4c33d6d379b8dd9f0d',
    minMemoryGiB: 16,
  },
  q8: {
    id: 'q8', label: 'Q8_0', fileName: 'humanizer-12b-Q8_0.gguf',
    bytes: 12669630368, sha256: '8d7a457b56de6530eaaf0151ccfa7550a4b20dab979737e259da9c63e960e0b0',
    minMemoryGiB: 32,
  },
  bf16: {
    id: 'bf16', label: 'bf16', fileName: 'humanizer-12b-bf16.gguf',
    bytes: 23832049568, sha256: '47d79b44c3e15ea2540f4edb63556f2b7e456067d7dd252a42ff103a26a51be9',
    minMemoryGiB: 48,
  },
}
export const HUMANIZER_QUANT_IDS = ['iq2_xs', 'q3', 'q4', 'q6', 'q8', 'bf16']

/** 按总内存选最大的可用量化（README 的推荐表）；16GB → Q6_K。 */
export function recommendHumanizerQuant(totalMemBytes = os.totalmem()) {
  const gib = totalMemBytes / (1024 ** 3)
  let best = 'iq2_xs'
  for (const id of ['iq2_xs', 'q3', 'q4', 'q6', 'q8', 'bf16']) {
    if (gib >= HUMANIZER_QUANTS[id].minMemoryGiB) best = id
  }
  return best
}

export function buildHumanizerPrompt(draft) {
  return HUMANIZER_INSTR + '\n\n' + String(draft).trim() + HUMANIZER_SEP
}

export function buildHumanizerServerArgs(options) {
  const args = [
    '-m', options.modelPath,
    '--host', '127.0.0.1',
    '--port', String(options.port),
    '--jinja',
    '-c', String(options.contextSize ?? HUMANIZER_CONTEXT),
    '--parallel', '1',
    '--api-key', HUMANIZER_API_KEY,
  ]
  if (options.platform === 'darwin') {
    args.push('--n-gpu-layers', 'all', '--flash-attn', 'on')
    if (options.threads !== undefined) args.push('--threads', String(options.threads))
  }
  return args
}

async function readJson(file) {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')) } catch { return null }
}

async function writeJsonAtomic(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  const temp = file + '.tmp-' + process.pid
  await fsp.writeFile(temp, JSON.stringify(value, null, 2) + '\n')
  await fsp.rename(temp, file)
}

function processAlive(pid) {
  try { process.kill(pid, 0); return true } catch { return false }
}

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

/**
 * 把长文切成适合 8192 上下文的小块。代码围栏原样保留，不改写。
 * @returns {{humanize: boolean, text: string}[]}
 */
export function splitHumanizerChunks(text, maxChars = 1800) {
  const parts = String(text).split(/(```[\s\S]*?```)/g)
  const chunks = []
  const pushProse = (raw) => {
    const para = raw.trim()
    if (para === '') return
    if (para.length <= maxChars) { chunks.push({ humanize: true, text: para }); return }
    // Split long prose near sentence ends (Chinese or Latin punctuation).
    const sentences = para.split(/(?<=[。！？!?\.])\s*/)
    let buf = ''
    for (const sentence of sentences) {
      if (sentence === '') continue
      if (buf !== '' && (buf.length + sentence.length) > maxChars) {
        chunks.push({ humanize: true, text: buf.trim() })
        buf = ''
      }
      if (sentence.length > maxChars) {
        for (let i = 0; i < sentence.length; i += maxChars) {
          chunks.push({ humanize: true, text: sentence.slice(i, i + maxChars) })
        }
      } else buf += sentence
    }
    if (buf.trim() !== '') chunks.push({ humanize: true, text: buf.trim() })
  }
  for (const part of parts) {
    if (part === '') continue
    if (part.startsWith('```')) { chunks.push({ humanize: false, text: part }); continue }
    let group = ''
    for (const para of part.split(/\n{2,}/)) {
      const piece = para.trim()
      if (piece === '') continue
      if (group !== '' && (group.length + piece.length + 2) > maxChars) { pushProse(group); group = '' }
      group = group === '' ? piece : group + '\n\n' + piece
    }
    if (group !== '') pushProse(group)
  }
  return chunks
}

export class HumanizerError extends Error {}

export class HumanizerManager {
  constructor(options = {}) {
    this.appDir = path.resolve(options.appDir ?? process.cwd())
    this.root = options.root ? path.resolve(options.root) : path.join(this.appDir, 'on-device', 'humanizer')
    this.modelsDir = path.join(this.root, 'models')
    this.logsDir = path.join(this.root, 'logs')
    this.tmpDir = path.join(this.root, 'tmp')
    this.statePath = path.join(this.root, 'state.json')
    this.runPath = path.join(this.root, 'run.json')
    this.logPath = path.join(this.logsDir, 'llama-server.log')
    this.binaryPath = options.binaryPath ?? path.join(this.appDir, 'on-device', 'runtime', process.platform === 'win32' ? 'llama-server.exe' : 'llama-server')
    this.platform = options.platform ?? process.platform
    this.env = options.env ?? process.env
    this.totalMemBytes = options.totalMemBytes ?? os.totalmem()
    this.cpuCount = options.cpuCount ?? os.availableParallelism()
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.spawnImpl = options.spawnImpl ?? spawn
    this.killImpl = options.killImpl ?? ((pid, signal) => process.kill(pid, signal))
    this.now = options.now ?? (() => new Date().toISOString())
    this.startServerImpl = options.startServerImpl
    this.stopServerImpl = options.stopServerImpl
    this._busy = false
  }

  async ensureDirs() {
    await Promise.all([
      fsp.mkdir(this.modelsDir, { recursive: true }),
      fsp.mkdir(this.logsDir, { recursive: true }),
      fsp.mkdir(this.tmpDir, { recursive: true }),
    ])
  }

  async readState() {
    const saved = await readJson(this.statePath)
    return {
      version: 1,
      enabled: saved?.enabled === true,
      quantId: typeof saved?.quantId === 'string' && HUMANIZER_QUANTS[saved.quantId] !== undefined ? saved.quantId : null,
    }
  }

  async saveState(state) {
    await this.ensureDirs()
    await writeJsonAtomic(this.statePath, state)
    return state
  }

  quantPath(id) {
    return path.join(this.modelsDir, HUMANIZER_QUANTS[id].fileName)
  }

  quantInstalled(id) {
    try { return fs.statSync(this.quantPath(id)).size === HUMANIZER_QUANTS[id].bytes } catch { return false }
  }

  selectedQuantId(state) {
    return state.quantId ?? recommendHumanizerQuant(this.totalMemBytes)
  }

  async status() {
    await this.ensureDirs()
    const state = await this.readState()
    const recommended = recommendHumanizerQuant(this.totalMemBytes)
    const selected = this.selectedQuantId(state)
    const run = await readJson(this.runPath)
    let running = false
    if (run !== null && Number.isInteger(run.pid) && Number.isInteger(run.port)
      && processAlive(run.pid)) {
      running = await this.isHealthy(run).catch(() => false)
    }
    const quants = HUMANIZER_QUANT_IDS.map((id) => {
      const q = HUMANIZER_QUANTS[id]
      return {
        id, label: q.label, fileName: q.fileName, bytes: q.bytes, sha256: q.sha256,
        minMemoryGiB: q.minMemoryGiB, installed: this.quantInstalled(id),
        selected: id === selected, recommended: id === recommended,
      }
    })
    return {
      id: 'humanizer',
      title: '人味改写（Humanizer 12B）',
      description: '把最终文本类成果（论文、文章、报告、邮件等）经 humanizer 改写后提交；独立于端云协作，可同时开启。',
      enabled: state.enabled,
      quantId: selected,
      recommendedQuant: recommended,
      installed: this.quantInstalled(selected),
      running,
      port: running ? run.port : null,
      contextSize: HUMANIZER_CONTEXT,
      maxParallel: 1,
      quants,
      totalMemGiB: Math.round((this.totalMemBytes / (1024 ** 3)) * 10) / 10,
    }
  }

  async downloadToFile(url, dest) {
    let response
    try { response = await this.fetchImpl(url, { redirect: 'follow' }) } catch (err) {
      throw new HumanizerError('下载失败：' + String(err?.message ?? err))
    }
    if (!response.ok || !response.body) throw new HumanizerError('下载失败：HTTP ' + response.status)
    const out = fs.createWriteStream(dest)
    try {
      await new Promise((resolve, reject) => {
        out.on('error', reject)
        out.on('finish', resolve)
        ;(async () => {
          try { for await (const chunk of response.body) out.write(Buffer.from(chunk)); out.end() }
          catch (err) { out.destroy(err) }
        })()
      })
    } catch (err) {
      out.destroy()
      throw new HumanizerError('下载中断：' + String(err?.message ?? err))
    }
  }

  async downloadQuant(id = null) {
    await this.ensureDirs()
    const state = await this.readState()
    const quantId = id ?? this.selectedQuantId(state)
    const spec = HUMANIZER_QUANTS[quantId]
    if (spec === undefined) throw new HumanizerError('未知的人味改写量化：' + id)
    const dest = this.quantPath(quantId)
    if (this.quantInstalled(quantId)) return dest
    const tmp = path.join(this.tmpDir, `${spec.fileName}.${process.pid}`)
    try {
      await this.downloadToFile(`${HUMANIZER_BASE}/${spec.fileName}`, tmp)
      const digest = await sha256File(tmp)
      if (digest !== spec.sha256) throw new HumanizerError('人味改写模型校验失败（sha256 不匹配）')
      await fsp.rename(tmp, dest)
      state.quantId = quantId
      await this.saveState(state)
      return dest
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {})
    }
  }

  async setQuant(id) {
    if (HUMANIZER_QUANTS[id] === undefined) throw new HumanizerError('未知的人味改写量化：' + id)
    const state = await this.readState()
    if (!this.quantInstalled(id)) throw new HumanizerError('该量化尚未下载：' + id)
    if (state.quantId === id) return state
    await this.stop()
    state.quantId = id
    await this.saveState(state)
    return state
  }

  async enable() {
    const state = await this.readState()
    const id = this.selectedQuantId(state)
    if (!this.quantInstalled(id)) {
      throw new HumanizerError('人味改写模型尚未下载：请到 Settings → DeepSafe Harness → 人味改写 中点“点击下载”')
    }
    state.enabled = true
    state.quantId = id
    await this.saveState(state)
    return state
  }

  async disable() {
    const state = await this.readState()
    state.enabled = false
    await this.saveState(state)
    await this.stop()
    return state
  }

  async isHealthy(run, timeoutMs = 800) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await this.fetchImpl(`http://127.0.0.1:${run.port}/health`, { signal: controller.signal })
      return res.ok === true
    } catch { return false } finally { clearTimeout(timer) }
  }

  async start() {
    if (this.startServerImpl) return this.startServerImpl()
    const state = await this.readState()
    const id = this.selectedQuantId(state)
    if (!this.quantInstalled(id)) throw new HumanizerError('人味改写模型尚未下载')
    const existing = await readJson(this.runPath)
    if (existing !== null && Number.isInteger(existing.pid) && processAlive(existing.pid) && await this.isHealthy(existing)) return existing
    if (existing !== null) await this.stop()
    await this.ensureDirs()
    const port = await pickFreePort()
    const threads = Math.max(2, Math.min(8, Math.floor(this.cpuCount / 2)))
    const logFd = fs.openSync(this.logPath, 'a')
    let child
    try {
      child = this.spawnImpl(this.binaryPath, buildHumanizerServerArgs({
        modelPath: this.quantPath(id), port, platform: this.platform, threads,
      }), { cwd: path.dirname(this.binaryPath), detached: true, stdio: ['ignore', logFd, logFd], env: { ...this.env } })
    } finally { fs.closeSync(logFd) }
    child.once('error', () => {})
    child.unref()
    const run = { pid: child.pid, port, baseURL: `http://127.0.0.1:${port}`, quantId: id, contextSize: HUMANIZER_CONTEXT, startedAt: this.now() }
    const deadline = Date.now() + 180000
    while (Date.now() < deadline) {
      if (await this.isHealthy(run, 1000)) {
        await writeJsonAtomic(this.runPath, run)
        return run
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    try { this.killImpl(child.pid, 'SIGKILL') } catch {}
    throw new HumanizerError('人味改写服务启动超时（180 秒）')
  }

  async stop() {
    if (this.stopServerImpl) { await this.stopServerImpl(); await fsp.rm(this.runPath, { force: true }).catch(() => {}); return }
    const run = await readJson(this.runPath)
    if (run !== null && Number.isInteger(run.pid) && processAlive(run.pid)) {
      try { this.killImpl(run.pid, 'SIGTERM') } catch {}
      const deadline = Date.now() + 4000
      while (Date.now() < deadline && processAlive(run.pid)) await new Promise((r) => setTimeout(r, 100))
      if (processAlive(run.pid)) { try { this.killImpl(run.pid, 'SIGKILL') } catch {} }
    }
    await fsp.rm(this.runPath, { force: true }).catch(() => {})
  }

  async completion(prompt) {
    const run = await this.start()
    const response = await this.fetchImpl(`http://127.0.0.1:${run.port}/completion`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + HUMANIZER_API_KEY },
      body: JSON.stringify({
        prompt,
        temperature: 1.0, top_p: 0.95, top_k: 0, min_p: 0, repeat_penalty: 1.0,
        n_predict: 2048, cache_prompt: false,
      }),
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) throw new HumanizerError('人味改写请求失败：' + (payload?.error?.message || ('HTTP ' + response.status)))
    const content = payload?.content
    if (typeof content !== 'string' || content.trim() === '') throw new HumanizerError('人味改写没有返回内容')
    return content.trim()
  }

  /** 把一个文本按段落 / 代码围栏切块后逐块改写。 */
  async humanize(text) {
    const state = await this.readState()
    if (state.enabled !== true) throw new HumanizerError('人味改写未开启：请先在模型菜单开启「人味改写」')
    const chunks = splitHumanizerChunks(String(text))
    const out = []
    for (const chunk of chunks) {
      if (!chunk.humanize) { out.push(chunk.text); continue }
      out.push(await this.completion(buildHumanizerPrompt(chunk.text)))
    }
    return out.join('\n\n')
  }
}
