/**
 * 可选组件管理（Linux 子系统 / Windows 虚拟机）。
 *
 * 第一性原则：这些组件**默认不存在**——既没有预装镜像，也没有默认开启。
 * 用户必须在本地控制台（`deepsafe console`）显式「下载镜像」并「安装并开启」。
 *
 * 自有状态只写应用数据目录：
 * - `<appDir>/components.json`：安装/开启/镜像登记状态（原子写）。
 * - `<appDir>/images/`：通过 URL 下载的 Windows 镜像（先写 `.part` 再 rename）；
 *   用户登记的本地镜像文件只记录路径，不复制、不修改、不移除原文件。
 */
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'

export const COMPONENT_IDS = ['linux', 'windowsVm']
export const COMPONENT_TITLES = {
  linux: 'Linux 子系统',
  windowsVm: 'Windows 虚拟机',
}
export const STATE_FILE = 'components.json'
export const IMAGES_DIR = 'images'
export const DEFAULT_LINUX_IMAGE = 'python:3.12-slim'
export const WINDOWS_IMAGE_DIR = 'windows-vm'

const execFileAsync = promisify(execFile)

export class ComponentError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ComponentError'
  }
}

export function defaultComponentsState() {
  return {
    version: 1,
    components: {
      linux: {
        installed: false,
        enabled: false,
        image: DEFAULT_LINUX_IMAGE,
        imageReady: false,
        updatedAt: null,
      },
      windowsVm: {
        installed: false,
        enabled: false,
        imageName: null,
        imagePath: null,
        imageSource: null,
        imageBytes: 0,
        updatedAt: null,
      },
    },
  }
}

export function componentsFile(appDir) {
  return path.join(path.resolve(appDir), STATE_FILE)
}

/** 取安全的单层文件名：去掉目录分隔、危险字符与残留的点前缀。 */
export function sanitizeImageName(raw) {
  const text = String(raw ?? '').replace(/\\/g, '/')
  const base = path.posix.basename(text)
  const cleaned = base
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120)
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'windows-image.img' : cleaned
}

export function filenameFromUrl(urlString) {
  let parsed
  try {
    parsed = new URL(String(urlString))
  } catch {
    throw new ComponentError('镜像 URL 无效')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ComponentError('镜像 URL 只支持 http/https')
  }
  let pathname = parsed.pathname
  try {
    pathname = decodeURIComponent(pathname)
  } catch {
    // 保留原始 pathname
  }
  if (pathname === '' || pathname.endsWith('/')) return 'windows-image.img'
  return sanitizeImageName(pathname)
}

export function qemuCandidates(platform = process.platform, arch = process.arch) {
  const ext = platform === 'win32' ? '.exe' : ''
  if (arch === 'arm64') {
    return [`qemu-system-aarch64${ext}`, `qemu-system-x86_64${ext}`]
  }
  return [`qemu-system-x86_64${ext}`, `qemu-system-aarch64${ext}`]
}

function isInsideDir(dir, candidate) {
  const rel = path.relative(path.resolve(dir), path.resolve(candidate))
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function summarizeError(err) {
  const raw = String(err?.stderr ?? err?.stdout ?? err?.message ?? err ?? '').trim()
  return raw.split(/\r?\n/)[0] || '未知错误'
}

export class ComponentManager {
  constructor(options = {}) {
    this.appDir = path.resolve(options.appDir ?? '.')
    this.platform = options.platform ?? process.platform
    this.arch = options.arch ?? process.arch
    this.execFile = options.execFile ?? execFileAsync
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.now = options.now ?? (() => new Date())
    this.statePath = componentsFile(this.appDir)
    this.imagesDir = path.join(this.appDir, IMAGES_DIR)
  }

  assertId(id) {
    if (!COMPONENT_IDS.includes(id)) {
      throw new ComponentError(`未知组件：${id}（可选：${COMPONENT_IDS.join(', ')}）`)
    }
  }

  async readState() {
    const state = defaultComponentsState()
    try {
      const parsed = JSON.parse(await fsp.readFile(this.statePath, 'utf8'))
      if (parsed !== null && typeof parsed === 'object' && parsed.components !== null && typeof parsed.components === 'object') {
        for (const id of COMPONENT_IDS) {
          const entry = parsed.components[id]
          if (entry !== null && typeof entry === 'object') {
            state.components[id] = { ...state.components[id], ...entry }
          }
        }
      }
    } catch {
      // 文件不存在或损坏时按「全部未安装」处理（首次写入时重建）
    }
    return state
  }

  async writeState(state) {
    await fsp.mkdir(this.appDir, { recursive: true })
    const tmp = `${this.statePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
    await fsp.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
    await fsp.rename(tmp, this.statePath)
  }

  async updateComponent(id, patch) {
    const state = await this.readState()
    state.components[id] = {
      ...state.components[id],
      ...patch,
      updatedAt: this.now().toISOString(),
    }
    await this.writeState(state)
    return state.components[id]
  }

  async probeDocker() {
    try {
      const { stdout } = await this.execFile(
        'docker',
        ['info', '--format', '{{json .Runtimes}}'],
        { timeout: 8000, maxBuffer: 1024 * 1024 },
      )
      let runtimes = {}
      try {
        runtimes = JSON.parse(String(stdout).trim() || '{}')
      } catch {
        runtimes = {}
      }
      const names = Object.keys(runtimes)
      return { available: true, detail: `Docker 可用（runtimes=${names.join(',') || '默认'}）` }
    } catch (err) {
      if (err !== null && typeof err === 'object' && err.code === 'ENOENT') {
        return { available: false, detail: '未找到 docker 命令，请先安装 Docker Desktop 或 docker' }
      }
      return { available: false, detail: `Docker 不可用：${summarizeError(err)}` }
    }
  }

  async probeQemu() {
    const candidates = qemuCandidates(this.platform, this.arch)
    let lastDetail = '未找到 qemu-system-* 命令，请先安装 QEMU'
    for (const binary of candidates) {
      try {
        const { stdout } = await this.execFile(binary, ['--version'], { timeout: 5000 })
        const version = String(stdout).trim().split(/\r?\n/)[0]
        return { available: true, binary, detail: `${binary}${version === '' ? '' : `：${version}`}` }
      } catch (err) {
        if (err !== null && typeof err === 'object' && err.code === 'ENOENT') {
          lastDetail = `未找到 ${binary}，请先安装 QEMU`
        } else {
          lastDetail = `${binary} 不可用：${summarizeError(err)}`
        }
      }
    }
    return { available: false, binary: null, detail: lastDetail }
  }

  async hasDockerImage(image = DEFAULT_LINUX_IMAGE) {
    try {
      await this.execFile('docker', ['image', 'inspect', '--format', '{{.Id}}', image], { timeout: 8000 })
      return true
    } catch {
      return false
    }
  }

  async windowsImageInfo(stateEntry) {
    const info = {
      name: stateEntry.imageName,
      path: stateEntry.imagePath,
      source: stateEntry.imageSource,
      bytes: Number.isFinite(stateEntry.imageBytes) ? stateEntry.imageBytes : 0,
      exists: false,
      managed: false,
    }
    if (typeof stateEntry.imagePath !== 'string' || stateEntry.imagePath === '') return null
    info.managed = isInsideDir(path.join(this.imagesDir, WINDOWS_IMAGE_DIR), stateEntry.imagePath)
    try {
      const stat = await fsp.stat(stateEntry.imagePath)
      info.exists = stat.isFile() && stat.size > 0
      if (info.exists) info.bytes = stat.size
    } catch {
      info.exists = false
    }
    return info
  }

  async status() {
    const state = await this.readState()
    const [docker, qemu] = await Promise.all([this.probeDocker(), this.probeQemu()])
    const linuxEntry = state.components.linux
    let linuxImageReady = linuxEntry.imageReady === true
    if (!linuxImageReady && docker.available) {
      linuxImageReady = await this.hasDockerImage(linuxEntry.image ?? DEFAULT_LINUX_IMAGE)
    }
    const windowsInfo = await this.windowsImageInfo(state.components.windowsVm)
    const windowsEntry = state.components.windowsVm

    return [
      {
        id: 'linux',
        title: COMPONENT_TITLES.linux,
        description: 'Docker 容器化 Linux 执行环境，只挂载当前项目目录。',
        installed: linuxEntry.installed === true,
        enabled: linuxEntry.enabled === true,
        image: linuxEntry.image ?? DEFAULT_LINUX_IMAGE,
        imageReady: linuxImageReady,
        prerequisite: { name: 'Docker', available: docker.available, detail: docker.detail },
        canDownloadImage: docker.available,
        canInstall: docker.available && linuxImageReady,
        note: '默认不存在；下载镜像（docker pull）并安装开启后，deepsafe_sandbox 才允许切到 docker 模式。',
        updatedAt: linuxEntry.updatedAt ?? null,
      },
      {
        id: 'windowsVm',
        title: COMPONENT_TITLES.windowsVm,
        description: 'QEMU 虚拟机；镜像由用户提供 URL 或本地文件，不内置镜像地址。',
        installed: windowsEntry.installed === true,
        enabled: windowsEntry.enabled === true,
        image: windowsInfo,
        prerequisite: { name: 'QEMU', available: qemu.available, binary: qemu.binary, detail: qemu.detail },
        canDownloadImage: true,
        canInstall: qemu.available && windowsInfo !== null && windowsInfo.exists,
        note: '默认不存在；VM 启动控制面尚未接入，当前仅登记镜像并标记安装/开启状态。',
        updatedAt: windowsEntry.updatedAt ?? null,
      },
    ]
  }

  async downloadImage(id, source = {}) {
    this.assertId(id)
    if (id === 'linux') {
      const docker = await this.probeDocker()
      if (!docker.available) throw new ComponentError(`无法下载 Linux 镜像：${docker.detail}`)
      const state = await this.readState()
      const image = state.components.linux.image ?? DEFAULT_LINUX_IMAGE
      try {
        await this.execFile('docker', ['pull', image], { timeout: 30 * 60 * 1000, maxBuffer: 16 * 1024 * 1024 })
      } catch (err) {
        throw new ComponentError(`下载 Linux 镜像失败（${image}）：${summarizeError(err)}`)
      }
      await this.updateComponent('linux', { imageReady: true })
      return { message: `Linux 镜像下载完成：${image}` }
    }

    const url = typeof source.url === 'string' ? source.url.trim() : ''
    const filePath = typeof source.filePath === 'string' ? source.filePath.trim() : ''
    if (url !== '') return this.downloadWindowsImage(url)
    if (filePath !== '') return this.registerWindowsImageFile(filePath)
    throw new ComponentError('Windows 镜像需要提供 URL 或本地文件路径')
  }

  async downloadWindowsImage(url) {
    const name = filenameFromUrl(url)
    if (typeof this.fetchImpl !== 'function') {
      throw new ComponentError('当前 Node 运行时不支持 fetch，无法下载镜像')
    }
    const dir = path.join(this.imagesDir, WINDOWS_IMAGE_DIR)
    await fsp.mkdir(dir, { recursive: true })
    const dest = path.join(dir, name)
    const part = `${dest}.part`
    let response
    try {
      response = await this.fetchImpl(new URL(url).href, { redirect: 'follow' })
    } catch (err) {
      throw new ComponentError(`下载镜像失败：${summarizeError(err)}`)
    }
    if (response === null || typeof response !== 'object' || response.ok !== true) {
      throw new ComponentError(`下载镜像失败：HTTP ${response?.status ?? '无响应'}`)
    }
    if (response.body === null || response.body === undefined) {
      throw new ComponentError('下载镜像失败：响应没有内容')
    }
    const hash = crypto.createHash('sha256')
    let bytes = 0
    try {
      const nodeStream = Readable.fromWeb(response.body)
      nodeStream.on('data', (chunk) => {
        hash.update(chunk)
        bytes += chunk.length
      })
      await pipeline(nodeStream, fs.createWriteStream(part))
      if (bytes === 0) throw new ComponentError('下载镜像失败：远程文件为空')
      try {
        await fsp.rename(part, dest)
      } catch (err) {
        if (err?.code !== 'EEXIST' && err?.code !== 'EPERM') throw err
        await fsp.rm(dest, { force: true })
        await fsp.rename(part, dest)
      }
    } catch (err) {
      await fsp.rm(part, { force: true }).catch(() => {})
      if (err instanceof ComponentError) throw err
      throw new ComponentError(`下载镜像失败：${summarizeError(err)}`)
    }
    const sha256 = hash.digest('hex')
    await this.updateComponent('windowsVm', {
      imageName: name,
      imagePath: dest,
      imageSource: url,
      imageBytes: bytes,
      imageSha256: sha256,
      installed: false,
      enabled: false,
    })
    return { message: `Windows 镜像已下载（${name}，${bytes} 字节，sha256 ${sha256.slice(0, 12)}…）` }
  }

  /** 登记本地镜像文件：只记录路径，不复制/不修改用户原文件。 */
  async registerWindowsImageFile(filePath) {
    const resolved = path.resolve(filePath)
    let stat
    try {
      stat = await fsp.stat(resolved)
    } catch {
      throw new ComponentError(`找不到镜像文件：${resolved}`)
    }
    if (!stat.isFile()) throw new ComponentError('镜像路径必须是普通文件')
    if (stat.size <= 0) throw new ComponentError('镜像文件为空')
    const name = sanitizeImageName(path.basename(resolved))
    await this.updateComponent('windowsVm', {
      imageName: name,
      imagePath: resolved,
      imageSource: `file:${resolved}`,
      imageBytes: stat.size,
      imageSha256: null,
      installed: false,
      enabled: false,
    })
    return { message: `Windows 镜像已登记（本地文件 ${resolved}，${stat.size} 字节，不会复制或修改原文件）` }
  }

  async install(id) {
    this.assertId(id)
    const state = await this.readState()
    if (id === 'linux') {
      const docker = await this.probeDocker()
      if (!docker.available) throw new ComponentError(`无法安装 Linux 子系统：${docker.detail}`)
      const image = state.components.linux.image ?? DEFAULT_LINUX_IMAGE
      const imageReady = state.components.linux.imageReady === true || await this.hasDockerImage(image)
      if (!imageReady) {
        throw new ComponentError(`Linux 镜像尚未下载（${image}）：请先在控制台点击“下载镜像”`)
      }
      await this.updateComponent('linux', { installed: true, enabled: true, imageReady: true })
      return { message: `Linux 子系统已安装并开启（镜像 ${image}）` }
    }
    const qemu = await this.probeQemu()
    if (!qemu.available) throw new ComponentError(`无法安装 Windows 虚拟机：${qemu.detail}`)
    const info = await this.windowsImageInfo(state.components.windowsVm)
    if (info === null || !info.exists) {
      throw new ComponentError('Windows 镜像尚未提供：请先输入镜像 URL 下载，或登记本地镜像文件')
    }
    await this.updateComponent('windowsVm', { installed: true, enabled: true })
    return { message: `Windows 虚拟机已安装并开启（镜像 ${info.path}；VM 启动控制面尚未接入）` }
  }

  async enable(id) {
    this.assertId(id)
    const state = await this.readState()
    if (state.components[id].installed !== true) {
      throw new ComponentError(`${COMPONENT_TITLES[id]}尚未安装：请先点击“安装并开启”`)
    }
    await this.updateComponent(id, { enabled: true })
    return { message: `${COMPONENT_TITLES[id]}已开启` }
  }

  async disable(id) {
    this.assertId(id)
    await this.updateComponent(id, { enabled: false })
    return { message: `${COMPONENT_TITLES[id]}已关闭（保留安装与镜像）` }
  }

  async remove(id) {
    this.assertId(id)
    if (id === 'linux') {
      await this.updateComponent('linux', { installed: false, enabled: false, imageReady: false })
      return { message: 'Linux 子系统已移除（仅重置本插件状态，不执行 docker rmi）' }
    }
    const managedDir = path.join(this.imagesDir, WINDOWS_IMAGE_DIR)
    // 应用数据目录内的下载副本都由本插件管理，移除时清空；本地登记的原文件不在此目录，不受影响
    await fsp.rm(managedDir, { recursive: true, force: true }).catch(() => {})
    await this.updateComponent('windowsVm', {
      installed: false,
      enabled: false,
      imageName: null,
      imagePath: null,
      imageSource: null,
      imageBytes: 0,
      imageSha256: null,
    })
    return { message: 'Windows 虚拟机已移除（仅删除应用数据目录内下载的镜像副本，本地登记的原文件不受影响）' }
  }

  /** 供 deepsafe_sandbox 门控使用：读取持久状态，不做外部探测。 */
  async isEnabled(id) {
    this.assertId(id)
    const state = await this.readState()
    const entry = state.components[id]
    return entry.installed === true && entry.enabled === true
  }
}
