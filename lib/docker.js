/**
 * Linux Docker 沙箱生命周期管理（仅用 Node 标准库 + 本机 docker CLI）。
 *
 * 设计要点：
 * - 镜像默认 `python:3.12-slim`：体积小（~130MB）、glibc，manylinux / CUDA wheel 兼容性好。
 * - 联网默认开启（Docker 默认 bridge，完整联网能力）；仅当 `network: false` 时加 `--network none`。
 * - GPU：`gpu: 'auto' | 'on' | 'off'`。auto 通过 `docker info` 检测 nvidia runtime；
 *   macOS 的 Docker Desktop 无 GPU 直通，自动退化为 CPU（Linux 需 NVIDIA Container Toolkit）。
 * - 只把项目目录挂载进容器，容器内看不到项目目录以外的宿主文件：
 *   macOS/Linux 按「宿主同路径」挂载，宿主与容器内 cwd、相对路径语义一致；
 *   Windows 宿主路径无法作为 Linux 容器内路径，统一挂到容器内 `/workspace`，
 *   容器 workdir 由 `containerWorkdirFor` 映射为 `/workspace/...`（相对路径语义不变）。
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { promisify } from 'node:util'
import { canonicalRoot, canonicalize, isInsideRoot } from './paths.js'

const execFileAsync = promisify(execFile)

export const DEFAULT_IMAGE = 'python:3.12-slim'
export const WINDOWS_CONTAINER_ROOT = '/workspace'

export class DockerError extends Error {
  constructor(message) {
    super(message)
    this.name = 'DockerError'
  }
}

/** 每个项目根目录一个容器名（sha1 截断），只读挂载用 `-ro` 后缀。 */
export function containerNameFor(root, readOnly = false) {
  const hash = createHash('sha1').update(canonicalRoot(root)).digest('hex').slice(0, 12)
  return `deepsafe-${hash}${readOnly ? '-ro' : ''}`
}

/**
 * 构造 `docker run` 参数（纯函数，便于测试）。
 * 注意：联网是默认行为——network !== false 时**不加** `--network` 参数，走 Docker 默认 bridge。
 */
export function buildDockerRunArgs({
  root,
  name,
  image = DEFAULT_IMAGE,
  network = true,
  gpu = false,
  readOnly = false,
  uid,
  gid,
  platform = process.platform,
}) {
  const args = [
    'run',
    '-d',
    '--rm',
    '--name',
    name,
    '--label',
    `deepsafe.workspace=${root}`,
    '--hostname',
    'deepsafe',
  ]
  if (network === false) args.push('--network', 'none')
  if (gpu === true) args.push('--gpus', 'all', '-e', 'NVIDIA_VISIBLE_DEVICES=all')
  args.push(
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--tmpfs', '/tmp:rw,size=256m',
    '--pids-limit', '512',
  )
  if (Number.isInteger(uid)) {
    args.push('--user', `${uid}:${gid ?? uid}`, '-e', 'HOME=/tmp')
  }
  args.push(
    '-e', 'PYTHONDONTWRITEBYTECODE=1',
    '-e', 'PIP_DISABLE_PIP_VERSION_CHECK=1',
  )
  if (platform === 'win32') {
    // Windows 盘符路径用 -v 会被冒号解析破坏；--mount 同时兼容 C:\... 与 Linux 目标路径。
    args.push(
      '--mount', `type=bind,source=${root},target=${WINDOWS_CONTAINER_ROOT}${readOnly ? ',readonly' : ''}`,
      '-w', WINDOWS_CONTAINER_ROOT,
    )
  } else {
    args.push(
      '-v', `${root}:${root}:${readOnly ? 'ro' : 'rw'}`,
      '-w', root,
    )
  }
  args.push(image, 'sleep', 'infinity')
  return args
}

/** 宿主 workdir → 容器内 workdir：项目外/缺失回落容器项目根。 */
export function containerWorkdirFor(root, workdir, platform = process.platform) {
  const realRoot = canonicalRoot(root)
  let inside = ''
  if (typeof workdir === 'string' && workdir.length > 0) {
    const candidate = path.isAbsolute(workdir) ? workdir : path.resolve(realRoot, workdir)
    if (isInsideRoot(realRoot, candidate)) {
      const canonical = canonicalize(candidate)
      if (isInsideRoot(realRoot, canonical) && canonical !== realRoot) {
        inside = path.relative(realRoot, canonical)
      }
    }
  }
  if (platform !== 'win32') return inside === '' ? realRoot : path.join(realRoot, inside)
  const relPosix = inside.split(/[\\/]+/).filter(Boolean).join('/')
  return relPosix === '' ? WINDOWS_CONTAINER_ROOT : `${WINDOWS_CONTAINER_ROOT}/${relPosix}`
}

export class DockerSandbox {
  constructor(options = {}) {
    this.docker = options.docker ?? 'docker'
    this.image = options.image ?? DEFAULT_IMAGE
    this.network = options.network !== false
    this.gpu = options.gpu ?? 'auto'
    this.platform = options.platform ?? process.platform
    this.execFile = options.execFile ?? execFileAsync
    this.containers = new Map()
    this.pending = new Map()
    this.infoCache = undefined
  }

  async run(args, timeout = 60000) {
    return this.execFile(this.docker, args, {
      timeout,
      maxBuffer: 8 * 1024 * 1024,
      env: process.env,
    })
  }

  /** docker 安装/运行状态与 GPU 能力检测。 */
  async info() {
    const cached = this.infoCache
    if (cached !== undefined && Date.now() - cached.at < 5000) return cached.value
    let value
    try {
      const { stdout } = await this.run(['info', '--format', '{{json .Runtimes}}'], 10000)
      let runtimes = {}
      try {
        runtimes = JSON.parse(String(stdout).trim() || '{}')
      } catch {
        runtimes = {}
      }
      const gpuAvailable = Object.prototype.hasOwnProperty.call(runtimes, 'nvidia')
      value = {
        installed: true,
        running: true,
        gpuAvailable,
        detail: `runtimes=${Object.keys(runtimes).join(',') || '默认'}`,
      }
    } catch (err) {
      if (err !== null && typeof err === 'object' && err.code === 'ENOENT') {
        value = { installed: false, running: false, gpuAvailable: false, detail: '未找到 docker 命令' }
      } else {
        const detail = String(err?.stderr ?? err?.stdout ?? err?.message ?? err).trim()
        value = { installed: true, running: false, gpuAvailable: false, detail: `Docker 未运行或不可访问：${detail}` }
      }
    }
    this.infoCache = { at: Date.now(), value }
    return value
  }

  async resolveGpu() {
    if (this.gpu === 'on') return true
    if (this.gpu === 'off') return false
    const info = await this.info()
    return info.running && info.gpuAvailable
  }

  /** 宿主 workdir → 当前平台对应的容器内 workdir。 */
  containerWorkdir(root, workdir) {
    return containerWorkdirFor(root, workdir, this.platform)
  }

  /** 确保项目对应的容器在运行，返回容器 ID。 */
  async ensure(root, { readOnly = false } = {}) {
    const realRoot = canonicalRoot(root)
    const name = containerNameFor(realRoot, readOnly)
    if (this.pending.has(name)) return this.pending.get(name)
    const promise = this.ensureInner(realRoot, name, readOnly)
    this.pending.set(name, promise)
    try {
      return await promise
    } finally {
      this.pending.delete(name)
    }
  }

  async ensureInner(realRoot, name, readOnly) {
    const info = await this.info()
    if (!info.installed) {
      throw new DockerError('未找到 docker 命令：请先安装 Docker Desktop（macOS/Windows，需切换到 Linux 容器模式）或 docker（Linux）')
    }
    if (!info.running) {
      throw new DockerError(`Docker 不可用：${info.detail}`)
    }
    const gpuEnabled = await this.resolveGpu()
    const fingerprint = JSON.stringify({
      image: this.image,
      network: this.network,
      gpu: gpuEnabled,
      readOnly,
    })
    const existing = this.containers.get(name)
    if (existing !== undefined && existing.fingerprint === fingerprint) {
      try {
        const { stdout } = await this.run(['inspect', '-f', '{{.State.Running}}', existing.cid], 5000)
        if (String(stdout).trim() === 'true') return existing.cid
      } catch {
        // 容器已不在，继续重建
      }
      this.containers.delete(name)
    }
    // 清理同名遗留容器（例如上一进程崩溃残留）
    try {
      await this.run(['rm', '-f', name], 15000)
    } catch {
      // 忽略：多数情况是容器不存在
    }
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
    const gid = typeof process.getgid === 'function' ? process.getgid() : undefined
    const args = buildDockerRunArgs({
      root: realRoot,
      name,
      image: this.image,
      network: this.network,
      gpu: gpuEnabled,
      readOnly,
      uid,
      gid,
      platform: this.platform,
    })
    let stdout
    try {
      ({ stdout } = await this.run(args, 300000))
    } catch (err) {
      const detail = String(err?.stderr ?? err?.stdout ?? err?.message ?? err).trim()
      const hint = gpuEnabled
        ? '（GPU 启动失败：请检查 NVIDIA Container Toolkit / nvidia runtime，或将 gpu 设为 off）'
        : ''
      throw new DockerError(`启动 Linux 沙箱失败：${detail}${hint}`)
    }
    const cid = String(stdout).trim().split(/\r?\n/).pop()
    if (cid === undefined || cid.length === 0) {
      throw new DockerError('启动 Linux 沙箱失败：docker run 未返回容器 ID')
    }
    this.containers.set(name, { cid, fingerprint })
    return cid
  }

  /**
   * 构造 `docker exec` 的完整 argv（纯函数式，便于测试）。
   * 通过 `-w` 指定容器内工作目录（与宿主同路径挂载，路径语义一致）。
   */
  execArgv(cid, { workdir, command, env = {} }) {
    const argv = [this.docker, 'exec', '-i']
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined || value === null) continue
      argv.push('-e', `${key}=${value}`)
    }
    argv.push('-w', workdir, cid, 'bash', '-c', command)
    return argv
  }

  /** 停止并移除某个项目的容器。 */
  async stop(root, { readOnly = false } = {}) {
    const realRoot = canonicalRoot(root)
    const name = containerNameFor(realRoot, readOnly)
    this.containers.delete(name)
    try {
      await this.run(['rm', '-f', name], 15000)
    } catch {
      // 容器不存在时忽略
    }
  }

  async stopAll() {
    const names = new Set(this.containers.keys())
    for (const entry of this.containers.values()) {
      try {
        const { stdout } = await this.run(['inspect', '-f', '{{.Name}}', entry.cid], 5000)
        const inspected = String(stdout).trim().replace(/^\//, '')
        if (inspected.length > 0) names.add(inspected)
      } catch {
        // 容器已不存在
      }
    }
    this.containers.clear()
    for (const name of names) {
      try {
        await this.run(['rm', '-f', name], 15000)
      } catch {
        // 忽略
      }
    }
  }

  async setNetwork(enabled) {
    const next = enabled !== false
    if (next === this.network) return
    this.network = next
    await this.stopAll()
  }

  status() {
    return {
      image: this.image,
      network: this.network,
      gpu: this.gpu,
      containers: [...this.containers.entries()].map(([name, entry]) => ({ name, cid: entry.cid })),
    }
  }
}
