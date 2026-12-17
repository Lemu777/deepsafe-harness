/**
 * 端云协作模型（9B GGUF）与 llama.cpp 运行时管理。
 *
 * 所有落盘文件都限定在 `<appDir>/on-device/`：
 *   models/ondevice-9b.gguf   合并后的权重
 *   runtime/                  llama-server 及其共享库
 *   tmp/                      下载与解压暂存（结束即清空）
 *   logs/llama-server.log     服务日志
 *   licenses/NOTICE.txt       来源与许可（CC BY-NC-ND 4.0，保留 MiraAgent 署名）
 *   state.json / run.json / dsh-mode.patch.yml
 */
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import zlib from 'node:zlib'

export const ONDEVICE_ID = 'deepsafe-ondevice-9b'
export const ONDEVICE_PROVIDER = 'deepsafe-ondevice'
export const ONDEVICE_API_KEY_ENV = 'DEEPSAFE_ONDEVICE_API_KEY'
export const ONDEVICE_API_KEY = 'deepsafe-local'
export const ONDEVICE_CONTEXT = 32768
export const ONDEVICE_LLAMA_RELEASE = 'b13415'
export const ONDEVICE_MODEL_MD5 = '073dc87eee876a1e158f7d5e8200b323'
export const ONDEVICE_MODEL_BYTES = 5681007168
export const ONDEVICE_MODEL_PARTS = [
  { name: 'Mira-9B-q4_k_m.gguf.part-00', md5: '209a58df2169da1340c67c64e13160f4' },
  { name: 'Mira-9B-q4_k_m.gguf.part-01', md5: '1deaf0f78f3747ff0845893d45c815ed' },
  { name: 'Mira-9B-q4_k_m.gguf.part-02', md5: '67cd4dd885d8253ab1e7eb22e42b11ae' },
]
const MODEL_BASE = 'https://github.com/Lemu777/MiraAgent/releases/download/v1.0.0'
const RUNTIME_BASE = `https://github.com/ggml-org/llama.cpp/releases/download/${ONDEVICE_LLAMA_RELEASE}`

export const ONDEVICE_RUNTIME_ASSETS = {
  'linux-x64': { file: 'llama-b13415-bin-ubuntu-x64.tar.gz', archive: 'tar.gz', binary: 'llama-server' },
  'linux-arm64': { file: 'llama-b13415-bin-ubuntu-arm64.tar.gz', archive: 'tar.gz', binary: 'llama-server' },
  'darwin-arm64': { file: 'llama-b13415-bin-macos-arm64.tar.gz', archive: 'tar.gz', binary: 'llama-server' },
  'win32-x64': { file: 'llama-b13415-bin-win-cpu-x64.zip', archive: 'zip', binary: 'llama-server.exe' },
  'win32-arm64': { file: 'llama-b13415-bin-win-cpu-arm64.zip', archive: 'zip', binary: 'llama-server.exe' },
}

const NOTICE = `DeepSafe 端云协作模型来源与许可
================================

模型权重来自 https://github.com/Lemu777/MiraAgent （发布版本 v1.0.0，9B q4_k_m 分卷合并）。
原始项目名称：MiraAgent。许可：Creative Commons Attribution-NonCommercial-NoDerivatives 4.0
International (CC BY-NC-ND 4.0)。

允许下载、运行与非商业使用；禁止商业使用、禁止分发修改后的权重、不得移除本署名与许可说明。
DeepSafe 仅进行分卷下载合并与本地运行，未修改模型权重。

运行时：llama.cpp（https://github.com/ggml-org/llama.cpp，MIT License），发布版本 ${ONDEVICE_LLAMA_RELEASE}。
`

export class OnDeviceError extends Error {}

function md5File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('md5')
    const stream = fs.createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

function safeRelPath(name) {
  const normalized = String(name).replace(/\\/g, '/').replace(/^\.\//, '')
  if (normalized === '' || normalized.includes('\0')) return null
  if (normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized)) return null
  const parts = normalized.split('/').filter((part) => part !== '' && part !== '.')
  if (parts.length === 0 || parts.some((part) => part === '..')) return null
  return parts.join('/')
}

export function extractTarGz(buffer) {
  const tar = zlib.gunzipSync(buffer)
  const files = []
  const links = []
  let offset = 0
  let longName = null
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((b) => b === 0)) break
    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
    const size = parseInt(header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim() || '0', 8)
    const type = String.fromCharCode(header[156] || 48)
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
    const dataStart = offset + 512
    const data = tar.subarray(dataStart, dataStart + size)
    offset = dataStart + Math.ceil(size / 512) * 512
    if (type === 'L') {
      longName = data.toString('utf8').replace(/\0+$/, '')
      continue
    }
    if (type === 'x' || type === 'g') {
      const text = data.toString('utf8')
      const match = /(?:^|\n)\d+ path=([^\n]+)\n/.exec(text)
      if (match) longName = match[1]
      continue
    }
    const name = longName ?? (prefix ? `${prefix}/${rawName}` : rawName)
    longName = null
    const rel = safeRelPath(name)
    if (rel === null) continue
    if (type === '1' || type === '2') {
      const rawTarget = header.subarray(157, 257).toString('utf8').replace(/\0.*$/, '')
      const target = rawTarget.replace(/\\/g, '/')
      if (target !== '' && !target.startsWith('/') && !/^[a-zA-Z]:\//.test(target)) {
        // 只在压缩包内部解析链接；不创建真实符号链接，避免路径穿越
        const resolved = safeRelPath(type === '1' ? target : path.posix.join(path.posix.dirname(rel), target))
        if (resolved !== null) links.push({ name: rel, target: resolved })
      }
      continue
    }
    if (type === '5') files.push({ name: rel, directory: true, data: Buffer.alloc(0) })
    else if (type === '0' || type === '\0') files.push({ name: rel, directory: false, data: Buffer.from(data) })
  }
  // macOS 官方包里 dylib 大量使用包内相对符号链接；解析为同名普通文件副本，保证动态库加载完整
  const fileMap = new Map(files.filter((entry) => !entry.directory).map((entry) => [entry.name, entry]))
  const linkMap = new Map(links.map((link) => [link.name, link.target]))
  for (const link of links) {
    let current = link.target
    let targetEntry = null
    for (let depth = 0; depth < 16; depth += 1) {
      const direct = fileMap.get(current)
      if (direct !== undefined) {
        targetEntry = direct
        break
      }
      const next = linkMap.get(current)
      if (next === undefined || next === current) break
      current = next
    }
    if (targetEntry !== null && !fileMap.has(link.name)) {
      const copy = { name: link.name, directory: false, data: targetEntry.data }
      files.push(copy)
      fileMap.set(copy.name, copy)
    }
  }
  return files
}

export function extractZip(buffer) {
  let eocd = -1
  const min = Math.max(0, buffer.length - 65557)
  for (let i = buffer.length - 22; i >= min; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new OnDeviceError('运行时压缩包已损坏（找不到 ZIP 目录）')
  const count = buffer.readUInt16LE(eocd + 10)
  let pointer = buffer.readUInt32LE(eocd + 16)
  const files = []
  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(pointer) !== 0x02014b50) throw new OnDeviceError('运行时压缩包目录损坏')
    const method = buffer.readUInt16LE(pointer + 10)
    const compSize = buffer.readUInt32LE(pointer + 20)
    const nameLen = buffer.readUInt16LE(pointer + 28)
    const extraLen = buffer.readUInt16LE(pointer + 30)
    const commentLen = buffer.readUInt16LE(pointer + 32)
    const localOffset = buffer.readUInt32LE(pointer + 42)
    const name = buffer.subarray(pointer + 46, pointer + 46 + nameLen).toString('utf8')
    pointer += 46 + nameLen + extraLen + commentLen
    const rel = safeRelPath(name)
    if (rel === null) continue
    if (name.endsWith('/')) {
      files.push({ name: rel, directory: true, data: Buffer.alloc(0) })
      continue
    }
    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new OnDeviceError('运行时压缩包条目损坏')
    const localName = buffer.readUInt16LE(localOffset + 26)
    const localExtra = buffer.readUInt16LE(localOffset + 28)
    const start = localOffset + 30 + localName + localExtra
    const raw = buffer.subarray(start, start + compSize)
    let data
    if (method === 0) data = Buffer.from(raw)
    else if (method === 8) data = zlib.inflateRawSync(raw)
    else throw new OnDeviceError(`运行时压缩包使用了不支持的压缩方式：${method}`)
    files.push({ name: rel, directory: false, data })
  }
  return files
}

async function pickFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'))
  } catch {
    return null
  }
}

async function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}`
  await fsp.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await fsp.rename(tmp, file)
}

export function buildOnDeviceOverlay(port, options = {}) {
  const consultProvider = options.consultProvider ? `              provider: ${JSON.stringify(options.consultProvider)}\n` : ''
  const consultModel = options.consultModel ? `              model: ${JSON.stringify(options.consultModel)}\n` : ''
  const consultConfig = consultProvider || consultModel
    ? `            config:\n${consultProvider}${consultModel}`
    : ''
  return `# 由 DeepSafe 控制台自动生成：端云协作 overlay（勿手工修改）
- insert:
    - id: deepsafe-ondevice-provider
      name: '@deepseek-ai/dsh-llm-pi-ai/provider'
      config:
        provider: ${ONDEVICE_PROVIDER}
        displayName: DeepSafe 端云协作
        apiKeyEnv: ${ONDEVICE_API_KEY_ENV}
        api: openai-completions
        baseURL: http://127.0.0.1:${port}/v1
        models:
          - id: ${ONDEVICE_ID}
            name: DeepSafe 端云协作 9B
            contextWindow: ${ONDEVICE_CONTEXT}
            maxTokens: 4096
    - id: preset-ondevice
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: ondevice
        name: 端云协作
        description: 云端模型只做任务编排；具体干活由本地 9B 子智能体执行，遇到难题自动咨询云端宿主模型
        order: 0
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: |-
                你是 DeepSafe 端云协作的编排者（云端模型）。你负责理解目标、拆解任务、派发本地 9B 子智能体、审阅并整合结果。
                默认把具体工作通过 subagent 工具交给本地子智能体完成；子智能体遇到复杂、不确定或连续失败时会调用 consult_cloud 向你求助（宿主云端模型）。
                安全边界：本地子智能体被锁在 workspace-write 项目隔离区内，不能提权、切换沙箱/SSH 模式或访问隔离区外的内容。凡是超出隔离范围的操作（改动项目外文件、系统/全局配置、安装软件、切换执行模式等），由你（宿主云端模型）使用自己的工具完成，或者明确决定是否批准；不要要求子智能体绕过限制。
                如果子智能体明确报告无法完成，由你重新拆解、缩小任务范围或直接接手处理，不要假装完成。
          - id: time-context
            name: '@deepseek-ai/dsh-time-context'
          - id: tool-subagent-control
            name: '@deepseek-ai/dsh-tool-subagent-control'
            config:
              interrupt: false
          - id: tool-subagent
            name: '@deepseek-ai/dsh-tool-subagent'
            config:
              provider: spawn
              toolName: subagent
              modelSelection: false
              modelDiscovery: false
              agentPreset: ondevice-worker
              maxDepth: 1
              agentOptions:
                provider: ${ONDEVICE_PROVIDER}
                model: ${ONDEVICE_ID}
          - id: tool-ask-user
            name: '@deepseek-ai/dsh-tool-ask-user'
          - id: tool-todo
            name: '@deepseek-ai/dsh-tool-todo'
            config:
              allowParallelInProgress: true
          # 宿主云端模型直接处理“超出隔离范围”的操作（如确有必要）。
          - id: host-tool-bash
            name: '@deepseek-ai/dsh-tool-bash'
            disabled: !!js process.platform === 'win32'
          - id: host-tool-pwsh
            name: '@deepseek-ai/dsh-tool-pwsh'
            disabled: !!js process.platform !== 'win32'
          - id: host-tool-fs
            name: '@deepseek-ai/dsh-tool-fs'
          - id: host-tool-fs-search
            name: '@deepseek-ai/dsh-tool-fs-search'
            config:
              sampleOverCapGlobResults: false
          - id: host-tool-jobs
            name: '@deepseek-ai/dsh-tool-jobs'
    - id: preset-ondevice-worker
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: ondevice-worker
        name: 端云协作子智能体
        description: 使用本地 9B 模型执行具体任务，遇到难题可咨询云端宿主模型
        order: 1
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: |-
                你是 DeepSafe 端云协作的本地子智能体（本地 9B 模型），负责实际完成分配的工作。
                只在当前项目目录内工作，修改前先读文件，完成后给出简明结果。
                安全边界（必须遵守）：你运行在 workspace-write 隔离区内，不能提权（sandbox_permissions）、不能切换沙箱/SSH 模式、不能访问当前项目目录之外的路径。
                凡需要超出隔离范围的操作（项目外文件、系统或全局配置、安装软件、切换执行模式等），不要尝试绕过；直接调用 consult_cloud 向宿主云端模型说明需求，由宿主模型完成或明确批准。
                当任务过于复杂、信息不足、不确定该如何选择，或连续尝试失败时，也主动调用 consult_cloud 向云端宿主模型咨询，再根据建议继续；不要反复试错或编造结果。
          - id: time-context
            name: '@deepseek-ai/dsh-time-context'
          - id: tool-bash
            name: '@deepseek-ai/dsh-tool-bash'
            disabled: !!js process.platform === 'win32'
          - id: tool-pwsh
            name: '@deepseek-ai/dsh-tool-pwsh'
            disabled: !!js process.platform !== 'win32'
          - id: tool-fs
            name: '@deepseek-ai/dsh-tool-fs'
          - id: tool-fs-search
            name: '@deepseek-ai/dsh-tool-fs-search'
            config:
              sampleOverCapGlobResults: false
          - id: tool-jobs
            name: '@deepseek-ai/dsh-tool-jobs'
          - id: tool-ask-user
            name: '@deepseek-ai/dsh-tool-ask-user'
          - id: tool-todo
            name: '@deepseek-ai/dsh-tool-todo'
            config:
              allowParallelInProgress: true
          - id: consult-cloud
            name: deepsafe-harness/consult
${consultConfig}- id: agent-preset-registry
  disabled: false
  config:
    default: ondevice
`
}

export class OnDeviceManager {
  constructor(options = {}) {
    const appDir = path.resolve(options.appDir ?? process.cwd())
    this.appDir = appDir
    this.root = options.root ? path.resolve(options.root) : path.join(appDir, 'on-device')
    this.modelsDir = path.join(this.root, 'models')
    this.runtimeDir = path.join(this.root, 'runtime')
    this.logsDir = path.join(this.root, 'logs')
    this.tmpDir = path.join(this.root, 'tmp')
    this.licensesDir = path.join(this.root, 'licenses')
    this.modelPath = path.join(this.modelsDir, 'ondevice-9b.gguf')
    this.statePath = path.join(this.root, 'state.json')
    this.runPath = path.join(this.root, 'run.json')
    this.overlayPath = path.join(this.root, 'dsh-mode.patch.yml')
    this.logPath = path.join(this.logsDir, 'llama-server.log')
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.spawnImpl = options.spawnImpl ?? spawn
    this.killImpl = options.killImpl ?? ((pid, signal) => process.kill(pid, signal))
    this.platform = options.platform ?? process.platform
    this.arch = options.arch ?? process.arch
    this.env = options.env ?? process.env
    this.now = options.now ?? (() => new Date().toISOString())
    this.modelBaseUrl = options.modelBaseUrl ?? MODEL_BASE
    this.runtimeBaseUrl = options.runtimeBaseUrl ?? RUNTIME_BASE
    this.modelParts = options.modelParts ?? ONDEVICE_MODEL_PARTS
    this.modelMd5 = options.modelMd5 ?? ONDEVICE_MODEL_MD5
    this.runtimeAsset = options.runtimeAsset ?? ONDEVICE_RUNTIME_ASSETS[`${this.platform}-${this.arch}`] ?? null
    this.startServerImpl = options.startServerImpl
    this.stopServerImpl = options.stopServerImpl
    this._busy = false
  }

  isInsideRoot(target) {
    const resolved = path.resolve(target)
    return resolved === this.root || resolved.startsWith(this.root + path.sep)
  }

  async ensureDirs() {
    await Promise.all([
      fsp.mkdir(this.modelsDir, { recursive: true }),
      fsp.mkdir(this.runtimeDir, { recursive: true }),
      fsp.mkdir(this.logsDir, { recursive: true }),
      fsp.mkdir(this.tmpDir, { recursive: true }),
      fsp.mkdir(this.licensesDir, { recursive: true }),
    ])
  }

  async readState() {
    const saved = await readJson(this.statePath)
    return {
      version: 1,
      mode: saved?.mode === true,
      model: { installed: saved?.model?.installed === true, md5: saved?.model?.md5 ?? null, bytes: saved?.model?.bytes ?? 0 },
      runtime: {
        installed: saved?.runtime?.installed === true,
        version: saved?.runtime?.version ?? ONDEVICE_LLAMA_RELEASE,
        asset: saved?.runtime?.asset ?? null,
      },
      updatedAt: saved?.updatedAt ?? null,
    }
  }

  async saveState(state) {
    await this.ensureDirs()
    state.updatedAt = this.now()
    await writeJsonAtomic(this.statePath, state)
    return state
  }

  findSystemRuntime() {
    if (this.platform !== 'darwin' || this.arch !== 'x64') return null
    const explicit = this.env.DEEPSAFE_LLAMA_SERVER
    const candidates = explicit
      ? [explicit]
      : ['/opt/homebrew/bin/llama-server', '/usr/local/bin/llama-server', '/usr/bin/llama-server']
    for (const candidate of candidates) {
      try {
        fs.accessSync(candidate, fs.constants.X_OK)
        if (fs.statSync(candidate).isFile()) return candidate
      } catch {}
    }
    return null
  }

  binaryPath() {
    const name = this.runtimeAsset?.binary ?? (this.platform === 'win32' ? 'llama-server.exe' : 'llama-server')
    const bundled = path.join(this.runtimeDir, name)
    if (this.platform === 'darwin' && this.arch === 'x64' && !fs.existsSync(bundled)) {
      const system = this.findSystemRuntime()
      if (system !== null) return system
    }
    return bundled
  }

  runtimeSupported() {
    return this.runtimeAsset !== null || this.findSystemRuntime() !== null
  }

  async filesReady() {
    let modelOk = false
    let runtimeOk = false
    try {
      const stat = await fsp.stat(this.modelPath)
      modelOk = stat.isFile() && stat.size > 0
    } catch {}
    try {
      const stat = await fsp.stat(this.binaryPath())
      runtimeOk = stat.isFile()
    } catch {}
    return { modelOk, runtimeOk }
  }

  async readRun() {
    const run = await readJson(this.runPath)
    if (run === null || !Number.isInteger(run.pid) || !Number.isInteger(run.port)) return null
    return run
  }

  async isHealthy(run, timeoutMs = 800) {
    if (run === null) return false
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const res = await this.fetchImpl(`http://127.0.0.1:${run.port}/health`, { signal: controller.signal })
      return res.ok === true
    } catch {
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  async status() {
    await this.ensureDirs()
    const state = await this.readState()
    const { modelOk, runtimeOk } = await this.filesReady()
    const run = await this.readRun()
    const running = run !== null && processAlive(run.pid) && await this.isHealthy(run)
    let modelBytes = 0
    try {
      modelBytes = (await fsp.stat(this.modelPath)).size
    } catch {}
    return {
      id: 'ondevice',
      title: '端云协作（9B）',
      description: '本地运行的 9B 模型与云端协作：开启端云协作后云端模型只负责编排，具体工作交给本地子智能体，遇到难题可自动咨询云端宿主模型。',
      mode: state.mode === true,
      ready: modelOk && runtimeOk,
      modelInstalled: modelOk,
      modelBytes,
      modelExpectedBytes: ONDEVICE_MODEL_BYTES,
      modelPath: this.modelPath,
      runtimeInstalled: runtimeOk,
      runtimeManaged: runtimeOk && this.runtimeAsset !== null,
      runtimeSupported: this.runtimeSupported(),
      runtimeVersion: state.runtime.version,
      runtimePath: this.platform === 'darwin' && this.arch === 'x64' && this.runtimeAsset === null
        ? (this.findSystemRuntime() ?? this.runtimeDir)
        : this.runtimeDir,
      running,
      port: running ? run.port : null,
      baseURL: running ? `http://127.0.0.1:${run.port}/v1` : null,
      busy: this._busy,
      updatedAt: state.updatedAt,
      license: 'CC BY-NC-ND 4.0',
      source: 'https://github.com/Lemu777/MiraAgent',
      note: '权重约 5.7 GB，下载后只保存在应用数据目录 on-device/ 下；模型不可商用，保留 MiraAgent 署名。',
    }
  }

  async downloadModel() {
    if (!this.modelParts || this.modelParts.length === 0) throw new OnDeviceError('端云协作模型分卷配置为空')
    await this.ensureDirs()
    const tempParts = []
    const combinedTmp = path.join(this.tmpDir, `ondevice-9b.gguf.part-${process.pid}`)
    try {
      for (let i = 0; i < this.modelParts.length; i += 1) {
        const part = this.modelParts[i]
        const url = `${this.modelBaseUrl}/${part.name}`
        const dest = path.join(this.tmpDir, `${part.name}.${process.pid}`)
        tempParts.push(dest)
        await this.downloadToFile(url, dest)
        const digest = await md5File(dest)
        if (digest !== part.md5) {
          throw new OnDeviceError(`端云协作模型分卷 ${i + 1}/${this.modelParts.length} 校验失败（MD5 不匹配）`)
        }
      }
      const hash = crypto.createHash('md5')
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(combinedTmp)
        out.on('error', reject)
        out.on('finish', resolve)
        const writeNext = (index) => {
          if (index >= tempParts.length) {
            out.end()
            return
          }
          const input = fs.createReadStream(tempParts[index])
          input.on('error', reject)
          input.on('data', (chunk) => hash.update(chunk))
          input.on('end', () => writeNext(index + 1))
          input.pipe(out, { end: false })
        }
        writeNext(0)
      })
      const finalMd5 = hash.digest('hex')
      if (finalMd5 !== this.modelMd5) throw new OnDeviceError('端云协作模型合并后校验失败（MD5 不匹配）')
      await fsp.rename(combinedTmp, this.modelPath)
      // 合并完成并落盘后立即删除分卷及历史残留分卷，只保留最终权重文件
      await this.removeModelParts(tempParts)
      tempParts.length = 0
      await fsp.writeFile(path.join(this.licensesDir, 'NOTICE.txt'), NOTICE, 'utf8')
      const state = await this.readState()
      state.model = { installed: true, md5: finalMd5, bytes: (await fsp.stat(this.modelPath)).size }
      await this.saveState(state)
    } catch (err) {
      await fsp.rm(combinedTmp, { force: true }).catch(() => {})
      await fsp.rm(this.modelPath, { force: true }).catch(() => {})
      const state = await this.readState()
      state.model = { installed: false, md5: null, bytes: 0 }
      await this.saveState(state).catch(() => {})
      throw err
    } finally {
      await this.removeModelParts(tempParts)
    }
  }

  async removeModelParts(files = []) {
    const targets = new Set(files)
    for (const dir of [this.tmpDir, this.modelsDir]) {
      let entries = []
      try {
        entries = await fsp.readdir(dir)
      } catch {
        continue
      }
      for (const name of entries) {
        const isPart = (this.modelParts ?? []).some((part) => name === part.name || name.startsWith(`${part.name}.`))
        if (isPart || name.startsWith('ondevice-9b.gguf.part-')) targets.add(path.join(dir, name))
      }
    }
    await Promise.all([...targets].map((file) => fsp.rm(file, { force: true }).catch(() => {})))
  }

  async downloadToFile(url, dest) {
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      throw new OnDeviceError(`无效的下载地址：${url}`)
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new OnDeviceError('下载地址只允许 http/https')
    }
    let res
    try {
      res = await this.fetchImpl(url, { redirect: 'follow' })
    } catch (err) {
      throw new OnDeviceError(`下载失败：${err?.message ?? err}`)
    }
    if (!res.ok || !res.body) throw new OnDeviceError(`下载失败：HTTP ${res.status}（${parsed.hostname}）`)
    const out = fs.createWriteStream(dest)
    try {
      await new Promise((resolve, reject) => {
        out.on('error', reject)
        out.on('finish', resolve)
        ;(async () => {
          try {
            for await (const chunk of res.body) out.write(Buffer.from(chunk))
            out.end()
          } catch (err) {
            out.destroy(err)
          }
        })()
      })
    } catch (err) {
      out.destroy()
      throw new OnDeviceError(`下载中断：${err?.message ?? err}`)
    }
  }

  async downloadRuntime() {
    const asset = this.runtimeAsset
    if (asset === null) {
      if (this.platform === 'darwin' && this.arch === 'x64') {
        const system = this.findSystemRuntime()
        if (system !== null) {
          const state = await this.readState()
          state.runtime = { installed: true, version: 'system', asset: system }
          await this.saveState(state)
          return
        }
        throw new OnDeviceError('macOS Intel 暂无官方 llama.cpp 运行时包；请先安装 llama.cpp（如 brew install llama.cpp），或通过 DEEPSAFE_LLAMA_SERVER 指定 llama-server 路径')
      }
      throw new OnDeviceError(`当前平台（${this.platform}-${this.arch}）暂无可用的 llama.cpp 运行时`)
    }
    await this.ensureDirs()
    const archivePath = path.join(this.tmpDir, `${asset.file}.${process.pid}`)
    const extractDir = path.join(this.tmpDir, `extract-${process.pid}`)
    try {
      const res = await this.fetchImpl(`${this.runtimeBaseUrl}/${asset.file}`, { redirect: 'follow' })
      if (!res.ok || !res.body) throw new OnDeviceError(`运行时下载失败：HTTP ${res.status}`)
      const chunks = []
      for await (const chunk of res.body) chunks.push(Buffer.from(chunk))
      await fsp.writeFile(archivePath, Buffer.concat(chunks))
      const files = asset.archive === 'zip'
        ? extractZip(await fsp.readFile(archivePath))
        : extractTarGz(await fsp.readFile(archivePath))
      await fsp.mkdir(extractDir, { recursive: true })
      for (const entry of files) {
        const target = path.join(extractDir, entry.name)
        if (!target.startsWith(extractDir + path.sep)) continue
        if (entry.directory) {
          await fsp.mkdir(target, { recursive: true })
        } else {
          await fsp.mkdir(path.dirname(target), { recursive: true })
          await fsp.writeFile(target, entry.data)
        }
      }
      const binary = files.find((entry) => !entry.directory && path.basename(entry.name) === asset.binary)
      if (binary === undefined) throw new OnDeviceError(`运行时压缩包中找不到 ${asset.binary}`)
      const binDir = path.dirname(path.join(extractDir, binary.name))
      const isLibrary = (name) => /\.(so(\.\d+)*|dylib|dll)$/i.test(name) || name === asset.binary
      const staged = path.join(this.tmpDir, `runtime-${process.pid}`)
      await fsp.rm(staged, { recursive: true, force: true })
      await fsp.mkdir(staged, { recursive: true })
      for (const name of await fsp.readdir(binDir)) {
        const source = path.join(binDir, name)
        const stat = await fsp.stat(source)
        if (stat.isFile() && isLibrary(name)) {
          await fsp.copyFile(source, path.join(staged, name))
        }
      }
      const stagedBinary = path.join(staged, asset.binary)
      if (!fs.existsSync(stagedBinary)) throw new OnDeviceError(`运行时缺少 ${asset.binary}`)
      if (this.platform !== 'win32') await fsp.chmod(stagedBinary, 0o755)
      await fsp.rm(this.runtimeDir, { recursive: true, force: true })
      await fsp.mkdir(this.runtimeDir, { recursive: true })
      for (const name of await fsp.readdir(staged)) {
        await fsp.rename(path.join(staged, name), path.join(this.runtimeDir, name))
      }
      const state = await this.readState()
      state.runtime = { installed: true, version: ONDEVICE_LLAMA_RELEASE, asset: asset.file }
      await this.saveState(state)
    } finally {
      await fsp.rm(archivePath, { force: true }).catch(() => {})
      await fsp.rm(extractDir, { recursive: true, force: true }).catch(() => {})
      await fsp.rm(path.join(this.tmpDir, `runtime-${process.pid}`), { recursive: true, force: true }).catch(() => {})
    }
  }

  async download() {
    if (this._busy) throw new OnDeviceError('端云协作模型正在下载或处理中，请稍候')
    this._busy = true
    try {
      await this.ensureDirs()
      const state = await this.readState()
      const { modelOk, runtimeOk } = await this.filesReady()
      if (!runtimeOk || !state.runtime.installed) await this.downloadRuntime()
      if (!modelOk || !state.model.installed) await this.downloadModel()
      await this.ensureDirs()
      return '本地模型与运行时已下载到固定目录 on-device/（权重约 5.7 GB，运行时仅保留 llama-server 及共享库）。'
    } finally {
      this._busy = false
    }
  }

  async start() {
    if (this.startServerImpl) return this.startServerImpl()
    const { modelOk, runtimeOk } = await this.filesReady()
    if (!modelOk || !runtimeOk) throw new OnDeviceError('本地模型或运行时尚未下载，请先下载端云协作模型')
    const existing = await this.readRun()
    if (existing !== null && processAlive(existing.pid) && await this.isHealthy(existing)) return existing
    if (existing !== null) await this.stop()
    await this.ensureDirs()
    const port = await pickFreePort()
    const logFd = fs.openSync(this.logPath, 'a')
    let child
    try {
      child = this.spawnImpl(this.binaryPath(), [
        '-m', this.modelPath,
        '--host', '127.0.0.1',
        '--port', String(port),
        '--jinja',
        '-c', String(ONDEVICE_CONTEXT),
        '--api-key', ONDEVICE_API_KEY,
      ], {
        cwd: this.runtimeDir,
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env: { ...this.env },
      })
    } finally {
      fs.closeSync(logFd)
    }
    let exited = false
    let exitCode = null
    child.once('exit', (code) => { exited = true; exitCode = code })
    child.once('error', () => { exited = true })
    child.unref()
    const run = { pid: child.pid, port, baseURL: `http://127.0.0.1:${port}/v1`, model: this.modelPath, startedAt: this.now() }
    const deadline = Date.now() + 60000
    while (Date.now() < deadline) {
      if (exited) {
        const tail = await fsp.readFile(this.logPath, 'utf8').then((text) => text.split('\n').slice(-8).join('\n')).catch(() => '')
        throw new OnDeviceError(`本地模型服务启动失败（退出码 ${exitCode}）${tail ? `：${tail}` : ''}`)
      }
      if (await this.isHealthy(run, 1000)) {
        await writeJsonAtomic(this.runPath, run)
        return run
      }
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
    try { this.killImpl(child.pid, 'SIGKILL') } catch {}
    throw new OnDeviceError('本地模型服务启动超时（60 秒内未就绪）')
  }

  async stop() {
    if (this.stopServerImpl) {
      await this.stopServerImpl()
      await fsp.rm(this.runPath, { force: true }).catch(() => {})
      return
    }
    const run = await this.readRun()
    if (run !== null && processAlive(run.pid)) {
      try { this.killImpl(run.pid, 'SIGTERM') } catch {}
      const deadline = Date.now() + 4000
      while (Date.now() < deadline && processAlive(run.pid)) {
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      if (processAlive(run.pid)) {
        try { this.killImpl(run.pid, 'SIGKILL') } catch {}
      }
    }
    await fsp.rm(this.runPath, { force: true }).catch(() => {})
  }

  async enable() {
    const { modelOk, runtimeOk } = await this.filesReady()
    if (!modelOk || !runtimeOk) {
      throw new OnDeviceError('端云协作尚未就绪：请先点击“下载端云协作模型”（权重与运行时会放在固定目录 on-device/）')
    }
    const run = await this.start()
    const consultProvider = this.env.DEEPSAFE_CONSULT_PROVIDER || ''
    const consultModel = this.env.DEEPSAFE_CONSULT_MODEL || ''
    await this.ensureDirs()
    await fsp.writeFile(
      this.overlayPath,
      buildOnDeviceOverlay(run.port, { consultProvider, consultModel }),
      'utf8',
    )
    const state = await this.readState()
    state.mode = true
    await this.saveState(state)
    return '端云协作已开启：新会话将由云端模型只做编排，具体工作交给本地子智能体；遇到难题会自动咨询云端宿主模型。'
  }

  async disable() {
    await this.stop()
    await fsp.rm(this.overlayPath, { force: true }).catch(() => {})
    const state = await this.readState()
    state.mode = false
    await this.saveState(state)
    return '端云协作已关闭，本地模型服务已停止，新会话恢复使用云端模型正常模式。'
  }

  async installRuntime() {
    if (this._busy) throw new OnDeviceError('端云协作模型正在下载或处理中，请稍候')
    this._busy = true
    try {
      await this.ensureDirs()
      const state = await this.readState()
      const { runtimeOk } = await this.filesReady()
      if (runtimeOk && state.runtime.installed) return 'llama.cpp 运行时已安装，无需重复安装。'
      await this.downloadRuntime()
      if (this.runtimeAsset === null) return '已登记系统 llama-server 作为运行时（不复制、不修改系统文件）。'
      return `llama.cpp 运行时（${ONDEVICE_LLAMA_RELEASE}）已安装到固定目录 on-device/runtime/；模型权重未改动。`
    } finally {
      this._busy = false
    }
  }

  async removeRuntime() {
    if (this._busy) throw new OnDeviceError('端云协作模型正在下载或处理中，请稍候')
    this._busy = true
    try {
      await this.ensureDirs()
      const system = this.platform === 'darwin' && this.arch === 'x64' ? this.findSystemRuntime() : null
      const binaryName = this.runtimeAsset?.binary ?? (this.platform === 'win32' ? 'llama-server.exe' : 'llama-server')
      if (system !== null && !fs.existsSync(path.join(this.runtimeDir, binaryName))) {
        throw new OnDeviceError(`当前运行时来自系统 llama-server（${system}），DeepSafe 不会删除系统文件；如需卸载请通过系统包管理器处理。`)
      }
      await this.stop()
      await fsp.rm(this.overlayPath, { force: true }).catch(() => {})
      await fsp.rm(this.runtimeDir, { recursive: true, force: true })
      const state = await this.readState()
      state.mode = false
      state.runtime = { installed: false, version: null, asset: null }
      await this.saveState(state)
      await this.ensureDirs()
      return 'llama.cpp 运行时已从固定目录 on-device/runtime/ 清理；模型权重与许可说明保留，端云协作已关闭。'
    } finally {
      this._busy = false
    }
  }

  async remove() {
    if (this._busy) throw new OnDeviceError('端云协作模型正在下载或处理中，请稍候')
    await this.disable().catch(() => {})
    for (const target of [this.modelPath, this.runtimeDir, this.logsDir, this.tmpDir, this.licensesDir, this.statePath]) {
      if (!this.isInsideRoot(target)) continue
      await fsp.rm(target, { recursive: true, force: true }).catch(() => {})
    }
    await this.ensureDirs()
    await this.saveState(await this.readState())
    return '端云协作模型、运行时、日志与许可说明已从固定目录 on-device/ 移除。'
  }

  /**
   * dsh 启动前调用：若端云协作开启且资源就绪，确保本地服务运行并返回 overlay 路径；
   * 否则返回 null（不向 dsh 传入任何 overlay）。
   */
  async ensureForLaunch() {
    const state = await this.readState()
    if (!state.mode) return null
    const { modelOk, runtimeOk } = await this.filesReady()
    if (!modelOk || !runtimeOk) return null
    let run
    try {
      run = await this.start()
    } catch (err) {
      console.error(`DeepSafe 端云协作：本地模型服务启动失败，本次改用普通模式：${err?.message ?? err}`)
      return null
    }
    const consultProvider = this.env.DEEPSAFE_CONSULT_PROVIDER || ''
    const consultModel = this.env.DEEPSAFE_CONSULT_MODEL || ''
    await this.ensureDirs()
    const content = buildOnDeviceOverlay(run.port, { consultProvider, consultModel })
    const current = await fsp.readFile(this.overlayPath, 'utf8').catch(() => null)
    if (current !== content) await fsp.writeFile(this.overlayPath, content, 'utf8')
    return this.overlayPath
  }
}
