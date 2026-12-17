import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import {
  ComponentManager,
  DEFAULT_LINUX_IMAGE,
  WINDOWS_IMAGE_DIR,
  componentsFile,
  filenameFromUrl,
  qemuCandidates,
  sanitizeImageName,
} from '../lib/components.js'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-components-'))
}

function enoent(command) {
  return Object.assign(new Error(`spawn ${command} ENOENT`), { code: 'ENOENT' })
}

function qemuOk(command) {
  return command.startsWith('qemu-system')
}

test('可选组件默认全部未安装、未开启；缺少 docker/qemu 时如实报不可用', async () => {
  const appDir = tempDir()
  const manager = new ComponentManager({
    appDir,
    platform: 'linux',
    arch: 'x64',
    execFile: async (command) => { throw enoent(command) },
  })
  const list = await manager.status()
  assert.deepEqual(list.map((c) => c.id), ['linux', 'windowsVm'])
  for (const component of list) {
    assert.equal(component.installed, false)
    assert.equal(component.enabled, false)
    assert.equal(component.prerequisite.available, false)
    assert.equal(component.canInstall, false)
  }
  assert.equal(list[0].image, DEFAULT_LINUX_IMAGE)
  assert.equal(list[0].imageReady, false)
  assert.equal(list[0].canDownloadImage, false)
  assert.equal(list[1].image, null)
  assert.equal(list[1].canDownloadImage, true)
  assert.equal(fs.existsSync(componentsFile(appDir)), false)
  assert.equal(await manager.isEnabled('linux'), false)
  assert.equal(await manager.isEnabled('windowsVm'), false)

  await assert.rejects(() => manager.downloadImage('linux'), /未找到 docker/)
  await assert.rejects(() => manager.install('linux'), /Docker/)
  await assert.rejects(() => manager.install('windowsVm'), /QEMU/)
  await assert.rejects(() => manager.enable('linux'), /尚未安装/)
  await assert.rejects(() => manager.downloadImage('nope'), /未知组件/)
})

test('Linux 子系统：下载镜像 → 安装并开启 → 关闭/开启/移除，状态落应用数据目录', async () => {
  const appDir = tempDir()
  const calls = []
  const execFile = async (command, args) => {
    calls.push([command, ...args])
    if (command === 'docker') {
      if (args[0] === 'info') return { stdout: '{"nvidia":{}}', stderr: '' }
      if (args[0] === 'pull') return { stdout: 'Downloaded', stderr: '' }
      if (args[0] === 'image') throw Object.assign(new Error('no such image'), { code: 1 })
    }
    throw enoent(command)
  }
  const manager = new ComponentManager({
    appDir,
    platform: 'linux',
    arch: 'x64',
    execFile,
    now: () => new Date('2026-12-17T00:00:00.000Z'),
  })

  let status = await manager.status()
  const linux = status.find((c) => c.id === 'linux')
  assert.equal(linux.prerequisite.available, true)
  assert.equal(linux.canDownloadImage, true)
  assert.equal(linux.canInstall, false)
  assert.equal(linux.installed, false)
  assert.equal(linux.enabled, false)

  await assert.rejects(() => manager.install('linux'), /镜像尚未下载/)

  const pulled = await manager.downloadImage('linux')
  assert.match(pulled.message, /Linux 镜像下载完成/)
  assert.ok(calls.some((call) => call[0] === 'docker' && call[1] === 'pull' && call[2] === DEFAULT_LINUX_IMAGE))
  status = await manager.status()
  assert.equal(status.find((c) => c.id === 'linux').imageReady, true)
  assert.equal(status.find((c) => c.id === 'linux').installed, false)

  const installed = await manager.install('linux')
  assert.match(installed.message, /已安装并开启/)
  assert.equal(await manager.isEnabled('linux'), true)
  status = await manager.status()
  assert.equal(status.find((c) => c.id === 'linux').installed, true)
  assert.equal(status.find((c) => c.id === 'linux').enabled, true)
  const raw = JSON.parse(fs.readFileSync(componentsFile(appDir), 'utf8'))
  assert.equal(raw.components.linux.installed, true)
  assert.equal(raw.components.linux.enabled, true)
  assert.equal(raw.components.linux.updatedAt, '2026-12-17T00:00:00.000Z')

  await manager.disable('linux')
  assert.equal(await manager.isEnabled('linux'), false)
  status = await manager.status()
  assert.equal(status.find((c) => c.id === 'linux').installed, true)
  assert.equal(status.find((c) => c.id === 'linux').enabled, false)

  await manager.enable('linux')
  assert.equal(await manager.isEnabled('linux'), true)

  await manager.remove('linux')
  assert.equal(await manager.isEnabled('linux'), false)
  status = await manager.status()
  assert.equal(status.find((c) => c.id === 'linux').installed, false)
  assert.equal(status.find((c) => c.id === 'linux').imageReady, false)

  const failManager = new ComponentManager({
    appDir: tempDir(),
    platform: 'linux',
    arch: 'x64',
    execFile: async (command, args) => {
      if (command === 'docker' && args[0] === 'info') return { stdout: '{}' }
      throw new Error('network down')
    },
  })
  await assert.rejects(() => failManager.downloadImage('linux'), /下载 Linux 镜像失败.*network down/)
})

test('Windows 虚拟机：登记本地镜像（不复制不删除原文件）、安装/开启/移除与参数校验', async () => {
  const appDir = tempDir()
  const sourceDir = tempDir()
  const imageSrc = path.join(sourceDir, 'win11-arm64.qcow2')
  fs.writeFileSync(imageSrc, Buffer.alloc(4096, 7))
  const manager = new ComponentManager({
    appDir,
    platform: 'linux',
    arch: 'arm64',
    execFile: async (command) => {
      if (qemuOk(command)) return { stdout: 'QEMU emulator version 9.0.0\n' }
      throw enoent(command)
    },
  })

  const registered = await manager.downloadImage('windowsVm', { filePath: imageSrc })
  assert.match(registered.message, /Windows 镜像已登记/)
  assert.ok(fs.existsSync(imageSrc))
  let status = await manager.status()
  let windows = status.find((c) => c.id === 'windowsVm')
  assert.equal(windows.prerequisite.available, true)
  assert.equal(windows.prerequisite.binary, 'qemu-system-aarch64')
  assert.equal(windows.image.path, path.resolve(imageSrc))
  assert.equal(windows.image.bytes, 4096)
  assert.equal(windows.image.exists, true)
  assert.equal(windows.image.managed, false)
  assert.equal(windows.canInstall, true)
  assert.equal(windows.installed, false)

  await manager.install('windowsVm')
  assert.equal(await manager.isEnabled('windowsVm'), true)
  status = await manager.status()
  windows = status.find((c) => c.id === 'windowsVm')
  assert.equal(windows.installed, true)
  assert.equal(windows.enabled, true)

  await manager.remove('windowsVm')
  assert.equal(await manager.isEnabled('windowsVm'), false)
  assert.ok(fs.existsSync(imageSrc), '本地登记的原文件不应被删除')
  status = await manager.status()
  windows = status.find((c) => c.id === 'windowsVm')
  assert.equal(windows.image, null)
  assert.equal(windows.installed, false)

  await assert.rejects(
    () => manager.downloadImage('windowsVm', { filePath: path.join(appDir, 'missing.img') }),
    /找不到镜像文件/,
  )
  await assert.rejects(
    () => manager.downloadImage('windowsVm', { filePath: sourceDir }),
    /必须是普通文件/,
  )
  const empty = path.join(sourceDir, 'empty.img')
  fs.writeFileSync(empty, '')
  await assert.rejects(() => manager.downloadImage('windowsVm', { filePath: empty }), /镜像文件为空/)
  await assert.rejects(() => manager.downloadImage('windowsVm', {}), /需要提供 URL 或本地文件路径/)
})

test('Windows 镜像 URL 下载：写入应用数据目录、.part 清理、仅 http/https、文件名防穿越', async () => {
  const payload = Buffer.alloc(8192, 9)
  const server = http.createServer((req, res) => {
    if (req.url === '/missing.qcow2') {
      res.writeHead(404)
      res.end('no')
      return
    }
    if (req.url === '/empty.img') {
      res.writeHead(200)
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': payload.length })
    res.end(payload)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const appDir = tempDir()
    const manager = new ComponentManager({ appDir, platform: 'linux', arch: 'x64', fetchImpl: fetch })
    const winDir = path.join(appDir, 'images', WINDOWS_IMAGE_DIR)

    const downloaded = await manager.downloadImage('windowsVm', { url: `${base}/Win.qcow2` })
    assert.match(downloaded.message, /Windows 镜像已下载/)
    const expected = path.join(winDir, 'Win.qcow2')
    assert.deepEqual(fs.readFileSync(expected), payload)
    assert.equal(fs.existsSync(`${expected}.part`), false)

    const traversal = await manager.downloadImage('windowsVm', { url: `${base}/..%2F..%2Fevil.img` })
    assert.match(traversal.message, /Windows 镜像已下载/)
    assert.ok(fs.existsSync(path.join(winDir, 'evil.img')))
    assert.equal(fs.existsSync(path.join(appDir, 'evil.img')), false)

    await assert.rejects(
      () => manager.downloadImage('windowsVm', { url: `${base}/missing.qcow2` }),
      /HTTP 404/,
    )
    assert.equal(fs.existsSync(path.join(winDir, 'missing.qcow2')), false)
    await assert.rejects(
      () => manager.downloadImage('windowsVm', { url: `${base}/empty.img` }),
      /远程文件为空/,
    )
    assert.deepEqual(fs.readdirSync(winDir).filter((name) => name.endsWith('.part')), [])
    await assert.rejects(
      () => manager.downloadImage('windowsVm', { url: 'ftp://example.com/a.img' }),
      /只支持 http\/https/,
    )
    await assert.rejects(
      () => manager.downloadImage('windowsVm', { url: 'not a url' }),
      /镜像 URL 无效/,
    )

    // 移除只删除应用数据目录内下载的副本，文件不残留
    await manager.remove('windowsVm')
    assert.equal(fs.existsSync(expected), false)
    assert.equal(fs.existsSync(path.join(winDir, 'evil.img')), false)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('组件工具函数：文件名清洗、URL 文件名、QEMU 候选', () => {
  assert.equal(sanitizeImageName('../../etc/passwd'), 'passwd')
  assert.equal(sanitizeImageName('..'), 'windows-image.img')
  assert.equal(sanitizeImageName(''), 'windows-image.img')
  assert.equal(sanitizeImageName('C:\\Users\\me\\win 11.qcow2'), 'win_11.qcow2')
  assert.equal(filenameFromUrl('https://example.com/a/b/Win.qcow2?sign=1'), 'Win.qcow2')
  assert.equal(filenameFromUrl('https://example.com/'), 'windows-image.img')
  assert.throws(() => filenameFromUrl('file:///etc/passwd'), /只支持 http\/https/)
  assert.deepEqual(qemuCandidates('linux', 'x64'), ['qemu-system-x86_64', 'qemu-system-aarch64'])
  assert.deepEqual(qemuCandidates('win32', 'arm64'), ['qemu-system-aarch64.exe', 'qemu-system-x86_64.exe'])
})
