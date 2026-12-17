/**
 * DeepSafe 本地控制台：仅监听 127.0.0.1 的独立单页服务，不依赖 dsh 前端扩展 API。
 *
 * 安全边界：
 * - 固定绑定 127.0.0.1；校验 Host 头防 DNS rebinding。
 * - 每次启动生成随机令牌，写入页面 meta，所有 /api/ 请求必须带 `X-DeepSafe-Token`。
 * - POST 校验 Origin（若存在）必须是本机同端口；请求体限制 64 KiB。
 * - 图片下载只允许 http/https，文件只写入应用数据目录 images/windows-vm/。
 */
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveAppDir } from './appdirs.js'
import { COMPONENT_IDS, ComponentError, ComponentManager } from './components.js'
import { OnDeviceError, OnDeviceManager } from './ondevice.js'

export const DEFAULT_PORT = 7717
const MAX_BODY_BYTES = 64 * 1024
const DEFAULT_UI_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'console-ui.html')
const TOKEN_PLACEHOLDER = '__DEEPSAFE_TOKEN__'

export const CONSOLE_USAGE = `用法：
  deepsafe console [--port <端口>] [--no-open]

说明：
  启动 DeepSafe 本地控制台（只监听 127.0.0.1），在页面上按需下载并开启
  Linux 子系统（Docker）、Windows 虚拟机（QEMU）与端云协作模型（9B）。
  可选组件默认不安装、不开启；Windows 镜像由用户提供 URL 或本地文件；端云协作模型仅在开启后下载到固定目录。

选项：
  --port <端口>   监听端口（默认 ${DEFAULT_PORT}，被占用时自动改用随机端口）
  --no-open       不自动打开浏览器
  -h, --help      显示本帮助
`

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(body)
}

function tokenMatches(provided, expected) {
  if (typeof provided !== 'string' || provided.length === 0) return false
  const a = Buffer.from(provided)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function hostAllowed(hostHeader, boundPort) {
  if (typeof hostHeader !== 'string' || hostHeader === '') return false
  const names = boundPort === 80
    ? ['127.0.0.1', '127.0.0.1:80', 'localhost', 'localhost:80']
    : [`127.0.0.1:${boundPort}`, `localhost:${boundPort}`]
  return names.includes(hostHeader.toLowerCase())
}

function originAllowed(origin, boundPort) {
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'http:') return false
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return false
    const port = parsed.port === '' ? 80 : Number(parsed.port)
    return port === boundPort
  } catch {
    return false
  }
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let tooLarge = false
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        tooLarge = true
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) {
        reject(new Error(`请求体超过 ${MAX_BODY_BYTES} 字节`))
        return
      }
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text === '') {
        resolve({})
        return
      }
      try {
        const value = JSON.parse(text)
        resolve(value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {})
      } catch {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

async function handleComponentAction(manager, id, action, body) {
  if (!COMPONENT_IDS.includes(id)) throw new HttpError(404, `未知组件：${id}`)
  if (action === 'image') {
    return manager.downloadImage(id, {
      url: typeof body.url === 'string' ? body.url : undefined,
      filePath: typeof body.filePath === 'string' ? body.filePath : undefined,
    })
  }
  if (action === 'install') return manager.install(id)
  if (action === 'enable') return manager.enable(id)
  if (action === 'disable') return manager.disable(id)
  if (action === 'remove') return manager.remove(id)
  throw new HttpError(404, `未知操作：${action}`)
}

export async function startConsoleServer(options = {}) {
  const appDir = options.appDir ?? options.manager?.appDir ?? resolveAppDir(process.env)
  const manager = options.manager ?? new ComponentManager({ appDir })
  const ondevice = options.ondevice ?? new OnDeviceManager({ appDir })
  const token = options.token ?? crypto.randomBytes(16).toString('hex')
  const rawHtml = options.html ?? await fsp.readFile(options.htmlPath ?? DEFAULT_UI_PATH, 'utf8')
  const html = rawHtml.includes(TOKEN_PLACEHOLDER) ? rawHtml.replaceAll(TOKEN_PLACEHOLDER, token) : rawHtml
  let boundPort = null
  let bound = false

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: String(err?.message ?? err) })
      } else {
        res.end()
      }
    })
  })

  async function handleRequest(req, res) {
    if (!hostAllowed(req.headers.host, boundPort)) {
      sendJson(res, 403, { ok: false, error: 'Host 不被允许' })
      return
    }
    const requestUrl = new URL(req.url ?? '/', `http://127.0.0.1:${boundPort}`)
    if (req.method === 'GET' && (requestUrl.pathname === '/' || requestUrl.pathname === '/index.html')) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
      })
      res.end(html)
      return
    }
    if (!requestUrl.pathname.startsWith('/api/')) {
      sendJson(res, 404, { ok: false, error: 'Not Found' })
      return
    }
    if (!tokenMatches(req.headers['x-deepsafe-token'], token)) {
      sendJson(res, 401, { ok: false, error: '缺少或错误的控制台令牌（请从控制台页面操作）' })
      return
    }
    if (req.method === 'POST') {
      const origin = req.headers.origin
      if (origin !== undefined && !originAllowed(origin, boundPort)) {
        sendJson(res, 403, { ok: false, error: 'Origin 不被允许' })
        return
      }
    }
    try {
      if (req.method === 'GET' && requestUrl.pathname === '/api/status') {
        const components = await manager.status()
        const ondeviceStatus = await ondevice.status()
        sendJson(res, 200, { ok: true, appDir: manager.appDir, components, ondevice: ondeviceStatus })
        return
      }
      const ondeviceMatch = /^\/api\/ondevice\/([a-z-]+)$/.exec(requestUrl.pathname)
      if (req.method === 'POST' && ondeviceMatch !== null) {
        await readJsonBody(req)
        const action = ondeviceMatch[1]
        let message
        if (action === 'download') message = await ondevice.download()
        else if (action === 'runtime-install') message = await ondevice.installRuntime()
        else if (action === 'runtime-remove') message = await ondevice.removeRuntime()
        else if (action === 'enable') message = await ondevice.enable()
        else if (action === 'disable') message = await ondevice.disable()
        else if (action === 'remove') message = await ondevice.remove()
        else throw new HttpError(404, `未知操作：${action}`)
        const components = await manager.status()
        const ondeviceStatus = await ondevice.status()
        sendJson(res, 200, { ok: true, message, appDir: manager.appDir, components, ondevice: ondeviceStatus })
        return
      }
      const match = /^\/api\/components\/([^/]+)\/([a-z]+)$/.exec(requestUrl.pathname)
      if (req.method === 'POST' && match !== null) {
        const body = await readJsonBody(req)
        const result = await handleComponentAction(manager, match[1], match[2], body)
        const components = await manager.status()
        const ondeviceStatus = await ondevice.status()
        sendJson(res, 200, { ok: true, message: result.message, appDir: manager.appDir, components, ondevice: ondeviceStatus })
        return
      }
      sendJson(res, 404, { ok: false, error: 'Not Found' })
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { ok: false, error: err.message })
      } else if (err instanceof ComponentError || err instanceof OnDeviceError) {
        sendJson(res, 400, { ok: false, error: err.message })
      } else {
        sendJson(res, 500, { ok: false, error: String(err?.message ?? err) })
      }
    }
  }

  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err)
    server.once('error', onError)
    server.listen(options.port ?? DEFAULT_PORT, '127.0.0.1', () => {
      server.removeListener('error', onError)
      resolve()
    })
  })
  bound = true
  boundPort = server.address().port
  const url = `http://127.0.0.1:${boundPort}/`

  return {
    server,
    port: boundPort,
    url,
    token,
    manager,
    close() {
      if (!bound) return Promise.resolve()
      bound = false
      return new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

export function parseConsoleArgs(argv = []) {
  const options = { port: DEFAULT_PORT, portExplicit: false, open: true, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--port') {
      const value = argv[i + 1]
      if (typeof value !== 'string' || !/^\d+$/.test(value)) {
        throw new Error('--port 需要一个 0-65535 的整数端口')
      }
      const port = Number(value)
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error('--port 需要一个 0-65535 的整数端口')
      }
      options.port = port
      options.portExplicit = true
      i += 1
    } else if (arg === '--no-open') {
      options.open = false
    } else if (arg === '--help' || arg === '-h') {
      options.help = true
    } else {
      throw new Error(`deepsafe console：未知参数 ${arg}`)
    }
  }
  return options
}

function openBrowser(url) {
  const platform = process.platform
  const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd' : 'xdg-open'
  const args = platform === 'win32' ? ['/c', 'start', '', url] : [url]
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true })
    child.on('error', () => {})
    child.unref()
  } catch {
    // 打不开浏览器时保留 URL 输出，用户可手动打开
  }
}

export async function runConsoleCli(argv, options = {}) {
  const parsed = parseConsoleArgs(argv)
  const out = options.log ?? ((line) => console.log(line))
  if (parsed.help) {
    out(CONSOLE_USAGE)
    return 0
  }
  const appDir = options.appDir ?? resolveAppDir(process.env)
  const manager = options.manager ?? new ComponentManager({ appDir })
  const ondevice = options.ondevice ?? new OnDeviceManager({ appDir })
  let handle
  try {
    handle = await startConsoleServer({ manager, ondevice, port: parsed.port })
  } catch (err) {
    if (err?.code === 'EADDRINUSE' && !parsed.portExplicit) {
      handle = await startConsoleServer({ manager, ondevice, port: 0 })
    } else if (err?.code === 'EADDRINUSE') {
      throw new Error(`端口 ${parsed.port} 已被占用，请换一个端口（如：deepsafe console --port 7720）`)
    } else {
      throw err
    }
  }
  out(`DeepSafe 控制台已启动：${handle.url}`)
  out(`应用数据目录：${appDir}`)
  out('Linux 子系统、Windows 虚拟机与端云协作模型默认未安装、未开启；请在页面按需下载并开启。')
  out('按 Ctrl+C 退出。')
  if (parsed.open && options.openBrowser !== false) openBrowser(handle.url)
  if (options.wait === false) return handle
  await new Promise((resolve) => {
    let stopping = false
    const stop = () => {
      if (stopping) return
      stopping = true
      Promise.resolve(handle.close()).finally(resolve)
    }
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
  })
  return 0
}
