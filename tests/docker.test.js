import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_IMAGE,
  DockerError,
  DockerSandbox,
  WINDOWS_CONTAINER_ROOT,
  buildDockerRunArgs,
  containerNameFor,
  containerWorkdirFor,
} from '../lib/docker.js'
import { pickContainerWorkdir } from '../bash.js'

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-docker-'))
}

function fakeExec(handler) {
  const calls = []
  const execFile = async (file, args, options) => {
    calls.push({ file, args, options })
    return handler(file, args, calls)
  }
  return { execFile, calls }
}

test('containerNameFor 稳定、12 位 hex、只读后缀', () => {
  const root = tempDir()
  const name = containerNameFor(root)
  assert.match(name, /^deepsafe-[0-9a-f]{12}$/)
  assert.equal(containerNameFor(root), name)
  assert.equal(containerNameFor(root, true), `${name}-ro`)
})

test('buildDockerRunArgs：默认完整联网（不加 --network）', () => {
  const args = buildDockerRunArgs({ root: '/proj', name: 'c1', platform: 'linux' })
  assert.equal(args[0], 'run')
  assert.equal(args.includes('--network'), false)
  assert.ok(args.includes(DEFAULT_IMAGE))
  assert.deepEqual(args.slice(-3), [DEFAULT_IMAGE, 'sleep', 'infinity'])
  assert.ok(args.includes('-v') && args.includes('/proj:/proj:rw'))
  assert.ok(args.includes('--cap-drop') && args.includes('ALL'))
  assert.ok(args.includes('no-new-privileges'))
})

test('buildDockerRunArgs：network=false → --network none；gpu/readOnly/uid 参数', () => {
  const closed = buildDockerRunArgs({ root: '/proj', name: 'c1', network: false, platform: 'linux' })
  const idx = closed.indexOf('--network')
  assert.ok(idx >= 0)
  assert.equal(closed[idx + 1], 'none')

  const gpu = buildDockerRunArgs({ root: '/proj', name: 'c1', gpu: true, platform: 'linux' })
  assert.ok(gpu.includes('--gpus') && gpu.includes('all'))
  assert.ok(gpu.includes('NVIDIA_VISIBLE_DEVICES=all'))

  const ro = buildDockerRunArgs({ root: '/proj', name: 'c1', readOnly: true, uid: 501, gid: 20, platform: 'linux' })
  assert.ok(ro.includes('/proj:/proj:ro'))
  assert.ok(ro.includes('--user') && ro.includes('501:20'))
  assert.ok(ro.includes('HOME=/tmp'))
})

test('buildDockerRunArgs：Windows 用 --mount 映射到 /workspace，避免盘符冒号破坏 -v', () => {
  const win = buildDockerRunArgs({ root: 'C:\\Users\\me\\proj', name: 'c1', platform: 'win32' })
  assert.equal(win.includes('-v'), false)
  const mountIdx = win.indexOf('--mount')
  assert.ok(mountIdx >= 0)
  assert.equal(win[mountIdx + 1], `type=bind,source=C:\\Users\\me\\proj,target=${WINDOWS_CONTAINER_ROOT}`)
  const wIdx = win.indexOf('-w')
  assert.equal(win[wIdx + 1], WINDOWS_CONTAINER_ROOT)
  const ro = buildDockerRunArgs({ root: 'C:\\Users\\me\\proj', name: 'c1', platform: 'win32', readOnly: true })
  assert.ok(ro.includes(`type=bind,source=C:\\Users\\me\\proj,target=${WINDOWS_CONTAINER_ROOT},readonly`))
})

test('execArgv 构造 docker exec 参数（含 -w 与 env）', () => {
  const sandbox = new DockerSandbox({ docker: 'docker' })
  const argv = sandbox.execArgv('cid123', {
    workdir: '/proj/sub',
    command: 'echo hi',
    env: { A: '1', B: undefined, C: null },
  })
  assert.deepEqual(argv, ['docker', 'exec', '-i', '-e', 'A=1', '-w', '/proj/sub', 'cid123', 'bash', '-c', 'echo hi'])
})

test('pickContainerWorkdir：项目内用原路径，项目外回落根', () => {
  const root = tempDir()
  const outside = tempDir()
  const realRoot = fs.realpathSync.native(root)
  fs.mkdirSync(path.join(realRoot, 'sub'))
  assert.equal(pickContainerWorkdir(root, path.join(realRoot, 'sub'), 'linux'), path.join(realRoot, 'sub'))
  assert.equal(pickContainerWorkdir(root, 'sub', 'linux'), path.join(realRoot, 'sub'))
  assert.equal(pickContainerWorkdir(root, outside, 'linux'), realRoot)
  assert.equal(pickContainerWorkdir(root, undefined, 'linux'), realRoot)
  assert.equal(pickContainerWorkdir(root, '', 'linux'), realRoot)

  // Windows 宿主：宿主子目录映射到容器 /workspace
  assert.equal(containerWorkdirFor(root, 'sub', 'win32'), `${WINDOWS_CONTAINER_ROOT}/sub`)
  assert.equal(containerWorkdirFor(root, path.join(realRoot, 'sub'), 'win32'), `${WINDOWS_CONTAINER_ROOT}/sub`)
  assert.equal(containerWorkdirFor(root, outside, 'win32'), WINDOWS_CONTAINER_ROOT)
  assert.equal(containerWorkdirFor(root, undefined, 'win32'), WINDOWS_CONTAINER_ROOT)
})

test('info：ENOENT → 未安装；其他错误 → 已安装但不可用；成功解析 runtimes', async () => {
  const missing = new DockerSandbox({
    execFile: async () => { throw Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' }) },
  })
  const info1 = await missing.info()
  assert.equal(info1.installed, false)
  assert.equal(info1.running, false)
  assert.equal(info1.gpuAvailable, false)

  const broken = new DockerSandbox({
    execFile: async () => { throw Object.assign(new Error('daemon down'), { stderr: 'Cannot connect to the Docker daemon' }) },
  })
  const info2 = await broken.info()
  assert.equal(info2.installed, true)
  assert.equal(info2.running, false)
  assert.match(info2.detail, /Docker 未运行/)

  const ok = new DockerSandbox({
    execFile: async () => ({ stdout: '{"runc":{},"nvidia":{}}\n' }),
  })
  const info3 = await ok.info()
  assert.equal(info3.installed, true)
  assert.equal(info3.running, true)
  assert.equal(info3.gpuAvailable, true)

  const noGpu = new DockerSandbox({ execFile: async () => ({ stdout: '{"runc":{}}' }) })
  assert.equal((await noGpu.info()).gpuAvailable, false)
})

test('info 结果带 5 秒缓存', async () => {
  const { execFile, calls } = fakeExec(async () => ({ stdout: '{}' }))
  const sandbox = new DockerSandbox({ execFile })
  await sandbox.info()
  await sandbox.info()
  assert.equal(calls.length, 1)
})

test('ensure：启动容器、复用运行中容器、清理残留、失败提示', async () => {
  const root = tempDir()
  const { execFile, calls } = fakeExec(async (_file, args) => {
    if (args[0] === 'info') return { stdout: '{"runc":{}}' }
    if (args[0] === 'inspect') return { stdout: 'true\n' }
    if (args[0] === 'rm') return { stdout: '' }
    if (args[0] === 'run') return { stdout: 'cid-abc\n' }
    throw new Error(`unexpected ${args.join(' ')}`)
  })
  const sandbox = new DockerSandbox({ execFile, network: true, gpu: 'auto' })
  const cid = await sandbox.ensure(root)
  assert.equal(cid, 'cid-abc')
  const runCalls = calls.filter((c) => c.args[0] === 'run')
  assert.equal(runCalls.length, 1)
  assert.equal(runCalls[0].args.includes('--network'), false)

  // 再次 ensure 走 inspect 复用，不再 run
  const cid2 = await sandbox.ensure(root)
  assert.equal(cid2, 'cid-abc')
  assert.equal(calls.filter((c) => c.args[0] === 'run').length, 1)
  assert.equal(calls.filter((c) => c.args[0] === 'inspect').length, 1)

  const status = sandbox.status()
  assert.equal(status.containers.length, 1)
  assert.equal(status.containers[0].cid, 'cid-abc')
  assert.equal(status.network, true)
})

test('ensure：docker 不可用时抛出清晰错误；只读挂载使用独立容器', async () => {
  const root = tempDir()
  const missing = new DockerSandbox({
    execFile: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) },
  })
  await assert.rejects(() => missing.ensure(root), (err) => {
    assert.ok(err instanceof DockerError)
    assert.match(err.message, /docker/i)
    return true
  })

  const { execFile, calls } = fakeExec(async (_file, args) => {
    if (args[0] === 'info') return { stdout: '{}' }
    if (args[0] === 'run') return { stdout: 'ro-cid\n' }
    return { stdout: '' }
  })
  const sandbox = new DockerSandbox({ execFile, platform: 'linux' })
  const cid = await sandbox.ensure(root, { readOnly: true })
  assert.equal(cid, 'ro-cid')
  const run = calls.find((c) => c.args[0] === 'run')
  assert.ok(run.args.includes(`${fs.realpathSync.native(root)}:${fs.realpathSync.native(root)}:ro`))
  assert.ok(run.args.includes(containerNameFor(root, true)))
})

test('setNetwork：变化时停容器并影响后续启动参数；不变不动作', async () => {
  const root = tempDir()
  const { execFile, calls } = fakeExec(async (_file, args) => {
    if (args[0] === 'info') return { stdout: '{}' }
    if (args[0] === 'run') return { stdout: 'cid-1\n' }
    return { stdout: '' }
  })
  const sandbox = new DockerSandbox({ execFile, network: true })
  await sandbox.ensure(root)
  const rmBaseline = calls.filter((c) => c.args[0] === 'rm').length
  await sandbox.setNetwork(true)
  assert.equal(calls.filter((c) => c.args[0] === 'rm').length, rmBaseline)

  await sandbox.setNetwork(false)
  assert.equal(sandbox.network, false)
  assert.equal(calls.filter((c) => c.args[0] === 'rm').length, rmBaseline + 1)

  await sandbox.ensure(root)
  const runs = calls.filter((c) => c.args[0] === 'run')
  assert.equal(runs.length, 2)
  const idx = runs[1].args.indexOf('--network')
  assert.ok(idx >= 0)
  assert.equal(runs[1].args[idx + 1], 'none')
})

test('resolveGpu：on/off/auto', async () => {
  const on = new DockerSandbox({ gpu: 'on', execFile: async () => { throw new Error('不应调用') } })
  assert.equal(await on.resolveGpu(), true)
  const off = new DockerSandbox({ gpu: 'off', execFile: async () => { throw new Error('不应调用') } })
  assert.equal(await off.resolveGpu(), false)
  const autoNo = new DockerSandbox({ gpu: 'auto', execFile: async () => ({ stdout: '{"runc":{}}' }) })
  assert.equal(await autoNo.resolveGpu(), false)
  const autoYes = new DockerSandbox({ gpu: 'auto', execFile: async () => ({ stdout: '{"nvidia":{}}' }) })
  assert.equal(await autoYes.resolveGpu(), true)
})

test('stop / stopAll 清理容器', async () => {
  const root = tempDir()
  const { execFile, calls } = fakeExec(async (_file, args) => {
    if (args[0] === 'info') return { stdout: '{}' }
    if (args[0] === 'run') return { stdout: 'cid-stop\n' }
    if (args[0] === 'inspect') return { stdout: '/deepsafe-xxx\n' }
    return { stdout: '' }
  })
  const sandbox = new DockerSandbox({ execFile })
  await sandbox.ensure(root)
  const rmAfterEnsure = calls.filter((c) => c.args[0] === 'rm').length
  await sandbox.stop(root)
  assert.equal(sandbox.status().containers.length, 0)
  assert.equal(calls.filter((c) => c.args[0] === 'rm').length, rmAfterEnsure + 1)

  await sandbox.ensure(root)
  await sandbox.stopAll()
  assert.equal(sandbox.status().containers.length, 0)
})
