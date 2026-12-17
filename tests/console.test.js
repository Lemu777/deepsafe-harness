import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ComponentManager } from '../lib/components.js'
import { CONSOLE_USAGE, parseConsoleArgs, startConsoleServer } from '../lib/console.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BIN = path.join(ROOT, 'bin', 'deepsafe.mjs')

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-console-'))
}

function enoent(command) {
  return Object.assign(new Error(`spawn ${command} ENOENT`), { code: 'ENOENT' })
}

function makeManager(appDir, options = {}) {
  const calls = []
  const execFile = async (command, args) => {
    calls.push([command, ...args])
    if (options.execFile) return options.execFile(command, args)
    if (command === 'docker') {
      if (args[0] === 'info') return { stdout: '{}', stderr: '' }
      if (args[0] === 'pull') return { stdout: 'pulled', stderr: '' }
      if (args[0] === 'image') throw Object.assign(new Error('no such image'), { code: 1 })
    }
    if (command.startsWith('qemu-system')) return { stdout: 'QEMU emulator version 9.0.0\n' }
    throw enoent(command)
  }
  return {
    manager: new ComponentManager({
      appDir,
      platform: 'linux',
      arch: 'x64',
      execFile,
      fetchImpl: fetch,
    }),
    calls,
  }
}

test('控制台：HTML 含按钮与随机令牌；默认全部未安装；缺令牌/错 Origin/错 Host 被拒绝', async () => {
  const appDir = tempDir()
  const { manager } = makeManager(appDir, {
    execFile: async (command) => { throw enoent(command) },
  })
  const handle = await startConsoleServer({ manager, port: 0, token: 'test-token-123' })
  try {
    assert.match(handle.url, /^http:\/\/127\.0\.0\.1:\d+\/$/)
    assert.equal(handle.server.address().address, '127.0.0.1')

    const htmlRes = await fetch(handle.url)
    assert.equal(htmlRes.status, 200)
    const html = await htmlRes.text()
    assert.match(html, /content="test-token-123"/)
    assert.match(html, /DeepSafe 控制台/)
    assert.match(html, /下载镜像/)
    assert.match(html, /安装并开启/)
    assert.doesNotMatch(html, /__DEEPSAFE_TOKEN__/)

    const noToken = await fetch(`${handle.url}api/status`)
    assert.equal(noToken.status, 401)
    const badToken = await fetch(`${handle.url}api/status`, {
      headers: { 'X-DeepSafe-Token': 'wrong' },
    })
    assert.equal(badToken.status, 401)

    const statusRes = await fetch(`${handle.url}api/status`, {
      headers: { 'X-DeepSafe-Token': 'test-token-123' },
    })
    assert.equal(statusRes.status, 200)
    const data = await statusRes.json()
    assert.equal(data.ok, true)
    assert.equal(data.appDir, appDir)
    assert.deepEqual(data.components.map((c) => c.id), ['linux', 'windowsVm'])
    assert.equal(data.components[0].title, 'Linux 子系统')
    assert.equal(data.components[1].title, 'Windows 虚拟机')
    for (const component of data.components) {
      assert.equal(component.installed, false)
      assert.equal(component.enabled, false)
    }

    const badOrigin = await fetch(`${handle.url}api/components/linux/disable`, {
      method: 'POST',
      headers: {
        'X-DeepSafe-Token': 'test-token-123',
        'Content-Type': 'application/json',
        Origin: 'http://evil.example',
      },
      body: '{}',
    })
    assert.equal(badOrigin.status, 403)

    const goodOrigin = await fetch(`${handle.url}api/components/linux/disable`, {
      method: 'POST',
      headers: {
        'X-DeepSafe-Token': 'test-token-123',
        'Content-Type': 'application/json',
        Origin: handle.url.slice(0, -1),
      },
      body: '{}',
    })
    assert.equal(goodOrigin.status, 200)

    const hostStatus = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: handle.port,
        path: '/api/status',
        method: 'GET',
        headers: { Host: 'evil.example', 'X-DeepSafe-Token': 'test-token-123' },
      }, (res) => {
        res.resume()
        resolve(res.statusCode)
      })
      req.on('error', reject)
      req.end()
    })
    assert.equal(hostStatus, 403)
  } finally {
    await handle.close()
  }
})

test('控制台 API：Linux 下载镜像并安装开启/关闭/移除；Windows 从 HTTP 下载并安装/移除；错误如实返回', async () => {
  const appDir = tempDir()
  const { manager, calls } = makeManager(appDir)
  const payload = Buffer.alloc(2048, 3)
  const imageServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
    res.end(payload)
  })
  await new Promise((resolve) => imageServer.listen(0, '127.0.0.1', resolve))
  const imageBase = `http://127.0.0.1:${imageServer.address().port}`
  const handle = await startConsoleServer({ manager, port: 0, token: 't' })
  const headers = { 'X-DeepSafe-Token': 't', 'Content-Type': 'application/json' }
  const post = async (suffix, body = {}) => {
    const res = await fetch(`${handle.url}api/components/${suffix}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
    return { status: res.status, data: await res.json() }
  }
  try {
    let result = await post('linux/image')
    assert.equal(result.status, 200)
    assert.match(result.data.message, /Linux 镜像下载完成/)
    assert.equal(result.data.components.find((c) => c.id === 'linux').imageReady, true)
    assert.equal(result.data.components.find((c) => c.id === 'linux').installed, false)
    assert.ok(calls.some((call) => call[0] === 'docker' && call[1] === 'pull'))

    result = await post('linux/install')
    assert.equal(result.status, 200)
    assert.equal(result.data.components.find((c) => c.id === 'linux').enabled, true)

    result = await post('linux/disable')
    assert.equal(result.data.components.find((c) => c.id === 'linux').enabled, false)
    result = await post('linux/enable')
    assert.equal(result.data.components.find((c) => c.id === 'linux').enabled, true)
    result = await post('linux/remove')
    assert.equal(result.data.components.find((c) => c.id === 'linux').installed, false)
    assert.equal(result.data.components.find((c) => c.id === 'linux').enabled, false)

    result = await post('windowsVm/image', { url: `${imageBase}/Win.qcow2` })
    assert.equal(result.status, 200)
    assert.match(result.data.message, /Windows 镜像已下载/)
    const winPath = path.join(appDir, 'images', 'windows-vm', 'Win.qcow2')
    assert.deepEqual(fs.readFileSync(winPath), payload)

    result = await post('windowsVm/install')
    assert.equal(result.status, 200)
    assert.equal(result.data.components.find((c) => c.id === 'windowsVm').enabled, true)
    result = await post('windowsVm/remove')
    assert.equal(fs.existsSync(winPath), false)
    assert.equal(result.data.components.find((c) => c.id === 'windowsVm').installed, false)

    result = await post('unknown/image')
    assert.equal(result.status, 404)
    result = await post('linux/install')
    assert.equal(result.status, 400)
    assert.match(result.data.error, /镜像尚未下载/)
    result = await post('windowsVm/image', {})
    assert.equal(result.status, 400)
    assert.match(result.data.error, /需要提供 URL 或本地文件路径/)
    result = await post('linux/bogus')
    assert.equal(result.status, 404)
  } finally {
    await handle.close()
    await new Promise((resolve) => imageServer.close(resolve))
  }
})

test('控制台参数解析与帮助', () => {
  assert.deepEqual(parseConsoleArgs([]), { port: 7717, portExplicit: false, open: true, help: false })
  assert.deepEqual(parseConsoleArgs(['--port', '0', '--no-open']), {
    port: 0, portExplicit: true, open: false, help: false,
  })
  assert.equal(parseConsoleArgs(['--help']).help, true)
  assert.throws(() => parseConsoleArgs(['--port', 'x']), /--port/)
  assert.throws(() => parseConsoleArgs(['--port', '70000']), /--port/)
  assert.throws(() => parseConsoleArgs(['--bogus']), /未知参数/)
  assert.match(CONSOLE_USAGE, /deepsafe console/)
})

test('CLI：deepsafe console --help 与 --no-open 启动真实 HTTP 服务', async () => {
  const appDir = tempDir()
  const env = { ...process.env, DEEPSAFE_APP_DIR: appDir }
  const help = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, 'console', '--help'], { env })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', reject)
    child.on('exit', (code) => resolve({ code, stdout, stderr }))
  })
  assert.equal(help.code, 0, help.stderr)
  assert.match(help.stdout, /deepsafe console/)

  const child = spawn(process.execPath, [BIN, 'console', '--no-open', '--port', '0'], { env })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
  try {
    const url = await new Promise((resolve, reject) => {
      let stdout = ''
      let settled = false
      const timer = setTimeout(() => {
        if (!settled) reject(new Error(`启动超时：${stdout}${stderr}`))
      }, 10000)
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8')
        const match = /DeepSafe 控制台已启动：(http:\/\/127\.0\.0\.1:\d+\/)/.exec(stdout)
        if (match !== null && !settled) {
          settled = true
          clearTimeout(timer)
          resolve(match[1])
        }
      })
      child.once('exit', (code) => {
        if (!settled) {
          clearTimeout(timer)
          reject(new Error(`提前退出 ${code}：${stdout}${stderr}`))
        }
      })
    })
    const html = await (await fetch(url)).text()
    const tokenMatch = /<meta name="deepsafe-token" content="([^"]+)">/.exec(html)
    assert.ok(tokenMatch, '页面应内嵌控制台令牌')
    const statusRes = await fetch(`${url}api/status`, {
      headers: { 'X-DeepSafe-Token': tokenMatch[1] },
    })
    assert.equal(statusRes.status, 200)
    const data = await statusRes.json()
    assert.equal(data.ok, true)
    assert.equal(data.appDir, appDir)
    assert.deepEqual(data.components.map((c) => c.id), ['linux', 'windowsVm'])
    assert.equal(data.components[0].title, 'Linux 子系统')
    assert.equal(data.components[1].title, 'Windows 虚拟机')
    for (const component of data.components) {
      assert.equal(component.installed, false)
      assert.equal(component.enabled, false)
    }
  } finally {
    if (child.exitCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve))
      child.kill('SIGTERM')
      await exited
    }
  }
})
