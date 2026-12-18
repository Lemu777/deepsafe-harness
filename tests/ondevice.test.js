import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import {
  OnDeviceManager,
  buildOnDeviceOverlay,
  buildOnDeviceServerArgs,
  detectOnDeviceLimits,
  recommendOnDeviceModelId,
  extractTarGz,
  extractZip,
  ONDEVICE_API_KEY_ENV,
  ONDEVICE_MODELS,
} from '../lib/ondevice.js'
import { apply, resolveCloudSelection } from '../consult.js'
import { ComponentManager } from '../lib/components.js'
import { startConsoleServer } from '../lib/console.js'

function md5(text) {
  return crypto.createHash('md5').update(text).digest('hex')
}

async function tempDir() {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'deepsafe-ondevice-'))
}

function fakeFetch(routes) {
  return async (url) => {
    const key = Object.keys(routes).find((prefix) => String(url).includes(prefix))
    if (key === undefined) return new Response('not found', { status: 404 })
    const value = routes[key]
    if (typeof value === 'function') return value(url)
    return new Response(value, { status: 200 })
  }
}

function makeTar(entries) {
  const blocks = []
  for (const entry of entries) {
    const data = Buffer.from(entry.content ?? '')
    const header = Buffer.alloc(512)
    header.write(entry.name, 0, 100, 'utf8')
    header.write('0000755\0', 100, 8, 'ascii')
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
    header.write(entry.type ?? (entry.dir ? '5' : '0'), 156, 1, 'ascii')
    if (entry.linkname) header.write(entry.linkname, 157, 100, 'utf8')
    blocks.push(header)
    if (!entry.dir) {
      blocks.push(data)
      const pad = (512 - (data.length % 512)) % 512
      if (pad > 0) blocks.push(Buffer.alloc(pad))
    }
  }
  blocks.push(Buffer.alloc(1024))
  return Buffer.concat(blocks)
}

function makeZip(entries) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const raw = Buffer.from(entry.content ?? '')
    const deflated = zlib.deflateRawSync(raw)
    const method = entry.store ? 0 : 8
    const data = method === 0 ? raw : deflated
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, data)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += 30 + name.length + data.length
  }
  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuf, eocd])
}

test('端云协作模型：默认未下载未开启，自动推荐 E2B，路径全在 on-device 固定目录', async () => {
  const appDir = await tempDir()
  const manager = new OnDeviceManager({ appDir, platform: 'linux', arch: 'x64', totalMemBytes: 16 * 1024 ** 3 })
  const status = await manager.status()
  assert.equal(status.mode, false)
  assert.equal(status.ready, false)
  assert.equal(status.modelInstalled, false)
  assert.equal(status.runtimeInstalled, false)
  assert.match(status.modelPath, /on-device[/\\]models[/\\]ondevice-e2b\.gguf$/)
  assert.equal(status.selectedModel, 'e2b')
  assert.equal(status.recommendedModel, 'e2b')
  assert.equal(status.models.find((m) => m.id === 'e2b').contextSize, 131072)
  assert.equal(status.license, 'CC BY-NC-ND 4.0')
  assert.equal(await manager.ensureForLaunch(), null)
})

test('端云协作模型：分卷下载、MD5 校验、合并到固定目录并清理 tmp', async () => {
  const appDir = await tempDir()
  const manager = new OnDeviceManager({
    appDir,
    platform: 'linux',
    arch: 'x64',
    fetchImpl: fakeFetch({ partA: 'hello-', partB: 'world' }),
    modelParts: [
      { name: 'partA', md5: md5('hello-') },
      { name: 'partB', md5: md5('world') },
    ],
    modelMd5: md5('hello-world'),
  })
  await manager.ensureDirs()
  await fsp.writeFile(path.join(manager.tmpDir, 'partA.12345'), 'stale-part')
  await fsp.writeFile(path.join(manager.tmpDir, 'ondevice-9b.gguf.part-999'), 'stale-combined')
  await fsp.writeFile(path.join(manager.modelsDir, 'partB.old'), 'stale-model-part')
  await fsp.writeFile(path.join(manager.modelsDir, 'keep.txt'), 'keep')
  await manager.downloadModel()
  assert.equal(await fsp.readFile(manager.modelPath, 'utf8'), 'hello-world')
  assert.deepEqual(await fsp.readdir(manager.tmpDir), [])
  assert.deepEqual((await fsp.readdir(manager.modelsDir)).sort(), ['keep.txt', 'ondevice-9b.gguf'])
  assert.match(await fsp.readFile(path.join(manager.licensesDir, 'NOTICE.txt'), 'utf8'), /MiraAgent/)
  const state = await manager.readState()
  assert.equal(state.model.installed, true)
  assert.equal(state.model.md5, md5('hello-world'))
})

test('端云协作模型：分卷校验失败时清理临时文件与残留权重', async () => {
  const appDir = await tempDir()
  const manager = new OnDeviceManager({
    appDir,
    platform: 'linux',
    arch: 'x64',
    fetchImpl: fakeFetch({ broken: 'tampered' }),
    modelParts: [{ name: 'broken', md5: md5('expected') }],
    modelMd5: md5('expected'),
  })
  await assert.rejects(() => manager.downloadModel(), /校验失败/)
  assert.equal(fs.existsSync(manager.modelPath), false)
  assert.deepEqual(await fsp.readdir(manager.tmpDir), [])
})

test('运行时解压：tar.gz 包内 dylib 符号链接解析为副本，逃逸链接忽略', () => {
  const tar = zlib.gzipSync(makeTar([
    { name: 'llama/libllama.1.2.0.dylib', content: 'real' },
    { name: 'llama/libllama.1.dylib', type: '2', linkname: 'libllama.1.2.0.dylib' },
    { name: 'llama/libllama.dylib', type: '2', linkname: 'libllama.1.dylib' },
    { name: 'llama/escape.dylib', type: '2', linkname: '../../etc/passwd' },
    { name: 'llama/abs.dylib', type: '2', linkname: '/etc/passwd' },
  ]))
  const files = new Map(extractTarGz(tar).map((entry) => [entry.name, entry]))
  assert.equal(files.get('llama/libllama.1.dylib').data.toString(), 'real')
  assert.equal(files.get('llama/libllama.dylib').data.toString(), 'real')
  assert.equal(files.has('llama/escape.dylib'), false)
  assert.equal(files.has('llama/abs.dylib'), false)
})

test('macOS Intel：无官方运行时包时可使用系统 llama-server，未安装时明确报错', async () => {
  const appDir = await tempDir()
  const missing = new OnDeviceManager({ appDir, platform: 'darwin', arch: 'x64', env: {} })
  assert.equal(missing.runtimeSupported(), false)
  await assert.rejects(() => missing.downloadRuntime(), /macOS Intel 暂无官方 llama\.cpp 运行时包/)

  const bin = path.join(appDir, 'fake-llama-server')
  await fsp.writeFile(bin, '#!/bin/sh\n', { mode: 0o755 })
  const system = new OnDeviceManager({
    appDir,
    platform: 'darwin',
    arch: 'x64',
    env: { DEEPSAFE_LLAMA_SERVER: bin },
  })
  assert.equal(system.runtimeSupported(), true)
  assert.equal(system.binaryPath(), bin)
  await system.downloadRuntime()
  assert.equal((await system.status()).runtimeSupported, true)
  assert.equal((await system.status()).runtimePath, bin)
})

test('运行时解压：tar.gz 与 zip 只接受安全相对路径', () => {
  const tar = zlib.gzipSync(makeTar([
    { name: 'build/bin/llama-server', content: 'bin' },
    { name: 'build/bin/libllama.so', content: 'lib' },
    { name: '../escape.txt', content: 'bad' },
    { name: '/abs.txt', content: 'bad' },
  ]))
  const tarFiles = extractTarGz(tar)
  assert.deepEqual(tarFiles.map((entry) => entry.name).sort(), ['build/bin/libllama.so', 'build/bin/llama-server'])
  const zip = makeZip([
    { name: 'llama-server.exe', content: 'exe' },
    { name: 'llama.dll', content: 'dll' },
    { name: '../../evil.txt', content: 'bad' },
  ])
  const zipFiles = extractZip(zip)
  assert.deepEqual(zipFiles.map((entry) => entry.name).sort(), ['llama-server.exe', 'llama.dll'])
})

test('端云协作模型：download 下载运行时+权重并剔除无关文件，remove 清理固定目录', async () => {
  const appDir = await tempDir()
  const tar = zlib.gzipSync(makeTar([
    { name: 'bin/llama-server', content: 'bin' },
    { name: 'bin/libllama.so', content: 'lib' },
    { name: 'bin/llama-bench', content: 'unused' },
    { name: 'README.md', content: 'doc' },
  ]))
  const manager = new OnDeviceManager({
    appDir,
    platform: 'linux',
    arch: 'x64',
    runtimeAsset: { file: 'llama-bin.tar.gz', archive: 'tar.gz', binary: 'llama-server' },
    runtimeBaseUrl: 'https://example.test/llama',
    fetchImpl: fakeFetch({ 'llama-bin.tar.gz': tar, partA: 'ab', partB: 'cd' }),
    modelParts: [
      { name: 'partA', md5: md5('ab') },
      { name: 'partB', md5: md5('cd') },
    ],
    modelMd5: md5('abcd'),
  })
  const message = await manager.download()
  assert.match(message, /on-device/)
  assert.deepEqual((await fsp.readdir(manager.runtimeDir)).sort(), ['libllama.so', 'llama-server'])
  assert.equal(await fsp.readFile(manager.modelPath, 'utf8'), 'abcd')
  assert.deepEqual(await fsp.readdir(manager.tmpDir), [])
  assert.equal((await manager.status()).ready, true)

  await manager.remove()
  assert.equal((await manager.status()).ready, false)
  assert.equal((await manager.status()).modelInstalled, false)
  assert.equal((await manager.status()).runtimeInstalled, false)
})

test('端云协作 overlay：只声明本地 provider，不注册 preset 也不改默认 preset', () => {
  const yaml = buildOnDeviceOverlay(18756)
  assert.match(yaml, /provider: deepsafe-ondevice/)
  assert.match(yaml, /baseURL: http:\/\/127\.0\.0\.1:18756\/v1/)
  assert.match(yaml, /apiKeyEnv: DEEPSAFE_ONDEVICE_API_KEY/)
  // 端云协作是独立叠加开关：不出现 Agent 预设，也不覆盖 agent-preset-registry 的默认值。
  assert.doesNotMatch(yaml, /id: ondevice\b/)
  assert.doesNotMatch(yaml, /ondevice-worker/)
  assert.doesNotMatch(yaml, /agent-preset-registry/)
  assert.doesNotMatch(yaml, /default: ondevice/)
  assert.doesNotMatch(yaml, /sampleOverCapGlobResults|allowParallelInProgress/)
  const configured = buildOnDeviceOverlay(18756, { consultProvider: 'cloud-a', consultModel: 'big' })
  assert.equal(configured, yaml)
})

test('端云协作启停：未就绪拒绝开启；开启写 overlay 并启动服务；关闭停止并移除 overlay', async () => {
  const appDir = await tempDir()
  let started = 0
  let stopped = 0
  const manager = new OnDeviceManager({
    appDir,
    platform: 'linux',
    arch: 'x64',
    fetchImpl: fakeFetch({
      partA: 'ab',
      partB: 'cd',
      'https://example.test/llama/': zlib.gzipSync(makeTar([
        { name: 'bin/llama-server', content: 'bin' },
        { name: 'bin/libllama.so', content: 'lib' },
      ])),
      '/health': 'ok',
    }),
    runtimeAsset: { file: 'llama-bin.tar.gz', archive: 'tar.gz', binary: 'llama-server' },
    runtimeBaseUrl: 'https://example.test/llama',
    modelParts: [
      { name: 'partA', md5: md5('ab') },
      { name: 'partB', md5: md5('cd') },
    ],
    modelMd5: md5('abcd'),
    startServerImpl: async () => {
      started += 1
      await fsp.writeFile(path.join(appDir, 'on-device', 'run.json'), JSON.stringify({ pid: process.pid, port: 18756 }))
      return { pid: process.pid, port: 18756 }
    },
    stopServerImpl: async () => {
      stopped += 1
    },
  })
  await assert.rejects(() => manager.enable(), /尚未就绪/)
  await manager.download()
  const msg = await manager.enable()
  assert.match(msg, /端云协作已开启/)
  assert.equal(started, 1)
  assert.equal((await manager.readState()).mode, true)
  assert.match(await fsp.readFile(manager.overlayPath, 'utf8'), /http:\/\/127\.0\.0\.1:18756\/v1/)
  const status = await manager.status()
  assert.equal(status.mode, true)
  assert.equal(status.running, true)
  const launched = await manager.ensureForLaunch()
  assert.equal(launched, manager.overlayPath)
  const off = await manager.disable()
  assert.match(off, /端云协作已关闭/)
  assert.equal(stopped, 1)
  assert.equal(fs.existsSync(manager.overlayPath), false)
  assert.equal((await manager.readState()).mode, false)
  assert.equal(await manager.ensureForLaunch(), null)
})

function fakeConsultCtx({ rootSelection, defaultSelection } = {}) {
  const tools = []
  const requests = []
  const root = rootSelection ? { model: { current: () => rootSelection } } : undefined
  const services = {
    subagents: { rootOf: () => root },
    agentDefaultModel: { currentSelection: () => defaultSelection },
    llm: {
      stream(request) {
        requests.push(request)
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: '建议先' }
          yield { type: 'text-delta', index: 0, text: '读文件' }
        })()
      },
    },
  }
  const ctx = {
    get: (name) => services[name],
    tools: { register: (tool) => tools.push(tool) },
  }
  return { ctx, tools, requests }
}

test('consult_cloud：未单独配置时直接询问宿主云端模型；单独配置优先', async () => {
  const originalProvider = process.env.DEEPSAFE_CONSULT_PROVIDER
  const originalModel = process.env.DEEPSAFE_CONSULT_MODEL
  delete process.env.DEEPSAFE_CONSULT_PROVIDER
  delete process.env.DEEPSAFE_CONSULT_MODEL
  try {
    const host = fakeConsultCtx({
      rootSelection: { provider: 'deepseek-cloud', model: 'host-big' },
      defaultSelection: { provider: 'default-cloud', model: 'default' },
    })
    apply(host.ctx, {})
    const tool = host.tools[0]
    assert.equal(tool.name, 'consult_cloud')
    assert.match(tool.description, /咨询/)
    const result = await tool.execute(
      { question: '这个错误怎么办？', context: '报错 EACCES' },
      { agent: { model: { current: () => ({ provider: 'deepsafe-ondevice', model: 'deepsafe-ondevice-9b' }) } } },
    )
    assert.deepEqual(result, {
      answer: '建议先读文件',
      provider: 'deepseek-cloud',
      model: 'host-big',
      source: 'host',
    })
    assert.equal(host.requests[0].provider, 'deepseek-cloud')
    assert.equal(host.requests[0].model, 'host-big')
    assert.match(host.requests[0].system, /顾问/)
    assert.match(host.requests[0].messages[0].content[0].text, /EACCES/)

    const configured = fakeConsultCtx({ rootSelection: { provider: 'deepseek-cloud', model: 'host-big' } })
    apply(configured.ctx, { provider: 'consult-cloud', model: 'consult-model' })
    const configuredResult = await configured.tools[0].execute(
      { question: 'q' },
      { agent: { model: { current: () => ({ provider: 'deepsafe-ondevice', model: 'deepsafe-ondevice-9b' }) } } },
    )
    assert.equal(configuredResult.source, 'configured')
    assert.equal(configured.requests[0].provider, 'consult-cloud')

    const fallback = resolveCloudSelection(
      { get: (name) => name === 'agentDefaultModel' ? { currentSelection: () => ({ provider: 'cloud-d', model: 'm-d' }) } : undefined },
      { agent: { model: { current: () => ({ provider: 'deepsafe-ondevice', model: 'deepsafe-ondevice-9b' }) } } },
      {},
    )
    assert.deepEqual(fallback, { provider: 'cloud-d', model: 'm-d', source: 'host-default' })

    assert.throws(
      () => resolveCloudSelection(
        { get: () => undefined },
        { agent: { model: { current: () => ({ provider: 'deepsafe-ondevice', model: 'x' }) } } },
        {},
      ),
      /DEEPSAFE_CONSULT_PROVIDER/,
    )
  } finally {
    if (originalProvider !== undefined) process.env.DEEPSAFE_CONSULT_PROVIDER = originalProvider
    if (originalModel !== undefined) process.env.DEEPSAFE_CONSULT_MODEL = originalModel
  }
})

test('端云协作 launcher 使用占位密钥环境变量常量', () => {
  assert.equal(ONDEVICE_API_KEY_ENV, 'DEEPSAFE_ONDEVICE_API_KEY')
})

test('端云协作运行时：一键安装与一键清理只动 runtime，保留权重；系统运行时不删除', async () => {
  const appDir = await tempDir()
  const tar = zlib.gzipSync(makeTar([
    { name: 'bin/llama-server', content: 'bin' },
    { name: 'bin/libllama.so', content: 'lib' },
  ]))
  const manager = new OnDeviceManager({
    appDir,
    platform: 'linux',
    arch: 'x64',
    runtimeAsset: { file: 'llama-bin.tar.gz', archive: 'tar.gz', binary: 'llama-server' },
    runtimeBaseUrl: 'https://example.test/llama',
    fetchImpl: fakeFetch({ 'llama-bin.tar.gz': tar, partA: 'ab', partB: 'cd' }),
    modelParts: [
      { name: 'partA', md5: md5('ab') },
      { name: 'partB', md5: md5('cd') },
    ],
    modelMd5: md5('abcd'),
  })
  await manager.downloadModel()
  let status = await manager.status()
  assert.equal(status.modelInstalled, true)
  assert.equal(status.runtimeInstalled, false)
  assert.equal(status.runtimeManaged, false)

  assert.match(await manager.installRuntime(), /运行时/)
  status = await manager.status()
  assert.equal(status.runtimeInstalled, true)
  assert.equal(status.runtimeManaged, true)
  assert.equal(status.ready, true)
  assert.equal(await fsp.readFile(manager.modelPath, 'utf8'), 'abcd')
  assert.match(await manager.installRuntime(), /无需重复安装/)

  assert.match(await manager.removeRuntime(), /清理/)
  status = await manager.status()
  assert.equal(status.runtimeInstalled, false)
  assert.equal(status.modelInstalled, true)
  assert.equal(status.mode, false)
  assert.equal(await fsp.readFile(manager.modelPath, 'utf8'), 'abcd')
  assert.deepEqual(await fsp.readdir(manager.runtimeDir), [])

  const systemBin = path.join(appDir, 'fake-llama-server')
  await fsp.writeFile(systemBin, '#!/bin/sh\n', { mode: 0o755 })
  const intel = new OnDeviceManager({
    appDir: await tempDir(),
    platform: 'darwin',
    arch: 'x64',
    env: { DEEPSAFE_LLAMA_SERVER: systemBin },
  })
  await intel.downloadRuntime()
  status = await intel.status()
  assert.equal(status.runtimeInstalled, true)
  assert.equal(status.runtimeManaged, false)
  await assert.rejects(() => intel.removeRuntime(), /不会删除系统文件/)
  assert.equal(fs.existsSync(systemBin), true)
})

test('控制台：状态含端云协作模型；未下载时开启返回 400；运行时安装/清理接口；页面含端云协作按钮', async () => {
  const appDir = await tempDir()
  const manager = new ComponentManager({ appDir, platform: 'linux', arch: 'x64', execFile: async () => { throw new Error('ENOENT') } })
  const ondevice = new OnDeviceManager({ appDir, platform: 'linux', arch: 'x64' })
  const token = 'ondevice-test-token'
  const handle = await startConsoleServer({ manager, ondevice, port: 0, token })
  try {
    const html = await fetch(handle.url).then((res) => res.text())
    assert.match(html, /下载端云协作模型/)
    assert.match(html, /一键安装运行时/)
    assert.match(html, /一键清理运行时/)
    const statusRes = await fetch(`${handle.url}api/status`, { headers: { 'x-deepsafe-token': token } })
    const status = await statusRes.json()
    assert.equal(status.ok, true)
    assert.equal(status.ondevice.id, 'ondevice')
    assert.equal(status.ondevice.mode, false)
    assert.equal(status.ondevice.modelInstalled, false)

    const enableRes = await fetch(`${handle.url}api/ondevice/enable`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-deepsafe-token': token, origin: handle.url.replace(/\/$/, '') },
      body: '{}',
    })
    assert.equal(enableRes.status, 400)
    const enable = await enableRes.json()
    assert.equal(enable.ok, false)
    assert.match(enable.error, /尚未就绪/)
  } finally {
    await handle.close()
  }
})

test('控制台：POST runtime-install / runtime-remove 一键安装与清理运行时', async () => {
  const appDir = await tempDir()
  const manager = new ComponentManager({ appDir, platform: 'linux', arch: 'x64', execFile: async () => { throw new Error('ENOENT') } })
  const tar = zlib.gzipSync(makeTar([
    { name: 'bin/llama-server', content: 'bin' },
    { name: 'bin/libllama.so', content: 'lib' },
  ]))
  const ondevice = new OnDeviceManager({
    appDir,
    platform: 'linux',
    arch: 'x64',
    runtimeAsset: { file: 'llama-bin.tar.gz', archive: 'tar.gz', binary: 'llama-server' },
    runtimeBaseUrl: 'https://example.test/llama',
    fetchImpl: fakeFetch({ 'llama-bin.tar.gz': tar }),
  })
  await ondevice.ensureDirs()
  await fsp.writeFile(ondevice.modelPath, 'weights')
  const token = 'ondevice-test-token'
  const handle = await startConsoleServer({ manager, ondevice, port: 0, token })
  const post = (action) => fetch(`${handle.url}api/ondevice/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-deepsafe-token': token, origin: handle.url.replace(/\/$/, '') },
    body: '{}',
  })
  try {
    const installRes = await post('runtime-install')
    assert.equal(installRes.status, 200)
    const installed = await installRes.json()
    assert.equal(installed.ok, true)
    assert.equal(installed.ondevice.runtimeInstalled, true)
    assert.equal(installed.ondevice.runtimeManaged, true)
    assert.equal(installed.ondevice.modelInstalled, true)

    const removeRes = await post('runtime-remove')
    assert.equal(removeRes.status, 200)
    const removed = await removeRes.json()
    assert.equal(removed.ok, true)
    assert.equal(removed.ondevice.runtimeInstalled, false)
    assert.equal(removed.ondevice.modelInstalled, true)
    assert.equal(await fsp.readFile(ondevice.modelPath, 'utf8'), 'weights')
  } finally {
    await handle.close()
  }
})


test('端云协作并发：按内存自动限制 llama-server 并行槽位，可用环境变量覆盖', () => {
  const giB = 1024 ** 3
  assert.equal(detectOnDeviceLimits({ totalMemBytes: 16 * giB, env: {}, cpuCount: 10 }).parallel, 1)
  assert.equal(detectOnDeviceLimits({ totalMemBytes: 24 * giB, env: {}, cpuCount: 10 }).parallel, 2)
  assert.equal(detectOnDeviceLimits({ totalMemBytes: 48 * giB, env: {}, cpuCount: 10 }).parallel, 3)
  assert.equal(detectOnDeviceLimits({ totalMemBytes: 64 * giB, env: {}, cpuCount: 10 }).parallel, 4)
  assert.equal(detectOnDeviceLimits({ totalMemBytes: 16 * giB, env: { DEEPSAFE_ONDEVICE_MAX_PARALLEL: '2' } }).parallel, 2)
  assert.equal(detectOnDeviceLimits({ totalMemBytes: 16 * giB, env: { DEEPSAFE_ONDEVICE_MAX_PARALLEL: '0' } }).parallel, 1)
  // 默认模型 E2B 的 context_length=131072，16GB 算出来的预算已足够封顶。
  assert.equal(detectOnDeviceLimits({ totalMemBytes: 16 * giB, env: {}, cpuCount: 10 }).contextSize, 131072)
  assert.equal(detectOnDeviceLimits({ totalMemBytes: 64 * giB, env: {}, cpuCount: 10 }).contextSize, 131072)
  assert.equal(detectOnDeviceLimits({ totalMemBytes: 16 * giB, env: { DEEPSAFE_ONDEVICE_CONTEXT_SIZE: '98304' } }).contextSize, 98304)
  // 更大模型按同一内存预算算出的上下文更小，这是“尽可能大”的自动上限。
  assert.equal(detectOnDeviceLimits({ totalMemBytes: 16 * giB, env: {}, cpuCount: 10, model: ONDEVICE_MODELS['4b'] }).contextSize, 106496)
  assert.equal(detectOnDeviceLimits({ totalMemBytes: 16 * giB, env: {}, cpuCount: 10, model: ONDEVICE_MODELS['9b'] }).contextSize, 81920)
})

test('端云协作 Metal：macOS 显式全量 GPU 层、flash-attn、threads，并传 --parallel', () => {
  const args = buildOnDeviceServerArgs({ modelPath: '/m.gguf', port: 1234, platform: 'darwin', contextSize: 32768, parallel: 1, threads: 5 })
  assert.equal(args[args.indexOf('--parallel') + 1], '1')
  assert.equal(args[args.indexOf('-c') + 1], '32768')
  assert.equal(args[args.indexOf('--n-gpu-layers') + 1], 'all')
  assert.equal(args[args.indexOf('--flash-attn') + 1], 'on')
  assert.equal(args[args.indexOf('--threads') + 1], '5')
  assert.equal(args[args.indexOf('--cache-type-k') + 1], 'q8_0')
  assert.equal(args[args.indexOf('--cache-type-v') + 1], 'q8_0')
  const linux = buildOnDeviceServerArgs({ modelPath: '/m.gguf', port: 1234, platform: 'linux' })
  assert.equal(linux.includes('--n-gpu-layers'), false)
  assert.equal(linux[linux.indexOf('--parallel') + 1], '1')
})

test('端云协作自动模型推荐：16GB -> e2b，24GB -> 4b，48GB -> 9b', () => {
  const giB = 1024 ** 3
  assert.equal(recommendOnDeviceModelId(16 * giB), 'e2b')
  assert.equal(recommendOnDeviceModelId(24 * giB), '4b')
  assert.equal(recommendOnDeviceModelId(48 * giB), '9b')
  assert.equal(recommendOnDeviceModelId(64 * giB), '9b')
})

test('端云协作多模态：mmproj 参数与 overlay 的 input [text, image]', () => {
  const args = buildOnDeviceServerArgs({ modelPath: '/m.gguf', port: 1234, platform: 'darwin', mmprojPath: '/mm.gguf' })
  assert.equal(args[args.indexOf('--mmproj') + 1], '/mm.gguf')
  const y = buildOnDeviceOverlay(18756, {
    models: [{ modelId: 'deepsafe-ondevice-e2b', name: 'X', contextSize: 131072, input: ['text', 'image'] }],
    maxTokens: 8192,
  })
  assert.match(y, /input: \[text, image\]/)
  assert.doesNotMatch(buildOnDeviceOverlay(18756), /input:/)
})
