import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { appPaths as appPathsFor } from '../lib/appdirs.js'
import {
  DEFAULT_PROFILE,
  DSH_VERSION,
  buildPlan,
  checkNodeVersion,
  dshBinPath,
  installDeepSafe,
  launcherContents,
  parseArgs,
  resolveDshInvocation,
} from '../bin/install.mjs'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const INSTALL_BIN = path.join(REPO_ROOT, 'bin', 'install.mjs')

test('parseArgs：默认值、dry-run、模式、profile、app-dir 与错误输入', () => {
  assert.deepEqual(parseArgs([]), {
    mode: 'bundled', profile: DEFAULT_PROFILE, dryRun: false, appDir: null, dshBin: null, help: false,
  })
  const parsed = parseArgs(['--dry-run', '--profile', 'cli', '--app-dir', '/tmp/app', '--mode', 'plugin', '--dsh-bin', '/opt/dsh/lib/bin.js'])
  assert.equal(parsed.dryRun, true)
  assert.equal(parsed.mode, 'plugin')
  assert.equal(parsed.profile, 'cli')
  assert.equal(parsed.appDir, path.resolve('/tmp/app'))
  assert.equal(parsed.dshBin, path.resolve('/opt/dsh/lib/bin.js'))
  assert.equal(parseArgs(['-h']).help, true)
  assert.throws(() => parseArgs(['--mode']), /--mode 只能是/)
  assert.throws(() => parseArgs(['--mode', 'weird']), /--mode 只能是/)
  assert.throws(() => parseArgs(['--profile']), /需要一个 profile/)
  assert.throws(() => parseArgs(['--profile', '--dry-run']), /需要一个 profile/)
  assert.throws(() => parseArgs(['--app-dir']), /需要一个目录/)
  assert.throws(() => parseArgs(['--dsh-bin']), /--dsh-bin 需要/)
  assert.throws(() => parseArgs(['--nope']), /未知参数/)
})

test('checkNodeVersion / buildPlan / launcherContents', () => {
  assert.doesNotThrow(() => checkNodeVersion('22.0.0'))
  assert.doesNotThrow(() => checkNodeVersion('24.1.0'))
  assert.throws(() => checkNodeVersion('20.18.0'), /需要 Node\.js >= 22/)
  const plan = buildPlan({ appDir: '/tmp/plan-app', platform: 'linux', env: {} })
  assert.equal(plan.paths.appDir, path.resolve('/tmp/plan-app'))
  assert.equal(plan.dshSpec, `@deepseek-ai/dsh@${DSH_VERSION}`)
  assert.equal(plan.dshBin, dshBinPath(plan.paths))
  const launchers = launcherContents(plan.paths)
  assert.match(launchers.unix, /^#!\/bin\/sh\nexport DEEPSAFE_APP_DIR="\/tmp\/plan-app"\nexec node "/)
  assert.match(launchers.unix, /bin\/deepsafe\.mjs" "\$@"\n$/)
  assert.match(launchers.win, /^@echo off\r\nset "DEEPSAFE_APP_DIR=\/tmp\/plan-app"\r\nnode ".*bin[\\/]deepsafe\.mjs" %\*\r\n$/)
})

test('installDeepSafe：dry-run 不写任何文件也不执行命令', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-install-dry-'))
  const appDir = path.join(base, 'app')
  let calls = 0
  const result = await installDeepSafe({
    appDir,
    dryRun: true,
    platform: 'linux',
    env: {},
    nodeVersion: '22.0.0',
    runner: () => { calls += 1 },
  })
  assert.equal(result.dryRun, true)
  assert.deepEqual(result.steps.map((step) => step.id), ['prepare', 'runtime', 'plugin', 'launcher'])
  assert.equal(calls, 0)
  assert.equal(fs.existsSync(appDir), false)
})

test('installDeepSafe：所有写入与命令环境隔离在 appDir（mock runner）', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-install-mock-'))
  const appDir = path.join(base, 'app')
  const calls = []
  const logs = []
  const fakeNpm = async (command, args, options) => {
    calls.push({ command, args, options })
    if (args[0] === 'install') {
      const runtime = options.env.DEEPSAFE_APP_DIR
      const dshDir = path.join(runtime, 'runtime', 'node_modules', '@deepseek-ai', 'dsh')
      fs.mkdirSync(path.join(dshDir, 'lib'), { recursive: true })
      fs.writeFileSync(path.join(dshDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: DSH_VERSION }))
      fs.writeFileSync(path.join(dshDir, 'lib', 'bin.js'), 'export async function runCli() {}\n')
    }
  }
  const result = await installDeepSafe({
    appDir,
    profile: 'cli',
    platform: 'linux',
    env: { HOME: path.join(base, 'home'), PATH: '/usr/bin' },
    nodeVersion: '22.0.0',
    runner: fakeNpm,
    log: (message) => logs.push(message),
  })

  assert.equal(result.appDir, appDir)
  assert.equal(result.profile, 'cli')
  assert.equal(result.launcherUnix, path.join(appDir, 'bin', 'deepsafe'))
  assert.equal(result.launcherWin, path.join(appDir, 'bin', 'deepsafe.cmd'))
  assert.equal(logs.length, 4)

  // 插件文件副本与启动器在 appDir 内
  for (const rel of ['package.json', 'index.js', 'bash.js', 'lib\\scan.js', 'bin\\deepsafe.mjs', 'bin\\install.mjs']) {
    assert.equal(fs.existsSync(path.join(appDir, 'app', ...rel.split('\\'))), true, rel)
  }
  assert.equal(fs.existsSync(path.join(appDir, 'dsh-home')), true)
  assert.equal(fs.existsSync(path.join(appDir, 'reports')), true)
  const unixLauncher = fs.readFileSync(path.join(appDir, 'bin', 'deepsafe'), 'utf8')
  assert.match(unixLauncher, /bin\/deepsafe\.mjs/)
  assert.match(fs.readFileSync(path.join(appDir, 'bin', 'deepsafe.cmd'), 'utf8'), /bin[\\/]deepsafe\.mjs/)

  // 安装命令与插件注册命令
  assert.equal(calls.length, 2)
  const [npmCall, pluginCall] = calls
  assert.deepEqual(npmCall.args, ['install', '--prefix', path.join(appDir, 'runtime'), '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'])
  assert.equal(npmCall.options.cwd, path.join(appDir, 'runtime'))
  const manifest = JSON.parse(fs.readFileSync(path.join(appDir, 'runtime', 'package.json'), 'utf8'))
  assert.equal(manifest.dependencies['@deepseek-ai/dsh'], DSH_VERSION)

  assert.equal(pluginCall.command, process.execPath)
  assert.deepEqual(pluginCall.args, [
    path.join(appDir, 'app', 'bin', 'deepsafe.mjs'),
    'plugin', '--profile', 'cli', 'add', path.join(appDir, 'app'),
  ])
  assert.equal(pluginCall.options.cwd, appDir)

  // 子进程环境变量全部指向 appDir，不落用户 home/cwd
  for (const call of calls) {
    const env = call.options.env
    assert.equal(env.DSH_HOME, path.join(appDir, 'dsh-home'))
    assert.equal(env.DEEPSAFE_APP_DIR, appDir)
    assert.equal(env.npm_config_cache, path.join(appDir, 'npm-cache'))
    assert.equal(env.XDG_CACHE_HOME, path.join(appDir, 'cache'))
    assert.equal(env.XDG_DATA_HOME, path.join(appDir, 'xdg'))
    assert.equal(env.HOME, path.join(base, 'home'))
  }
  assert.equal(fs.existsSync(path.join(base, 'home')), false)

  // 运行时版本匹配时复用，不再执行 npm install
  const reuseCalls = []
  await installDeepSafe({
    appDir,
    platform: 'linux',
    env: {},
    nodeVersion: '22.0.0',
    runner: async (command, args) => { reuseCalls.push(args) },
    log: () => {},
  })
  assert.equal(reuseCalls.length, 1)
  assert.equal(reuseCalls[0][1], 'plugin')
})

test('installDeepSafe：plugin 模式复用已有 dsh，仅复制插件并注册（不下载运行时）', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-install-plugin-'))
  const appDir = path.join(base, 'app')
  const calls = []
  const result = await installDeepSafe({
    appDir,
    mode: 'plugin',
    profile: 'tui',
    dshBin: '/opt/existing-dsh/lib/bin.js',
    platform: 'linux',
    env: { HOME: path.join(base, 'home'), DSH_HOME: path.join(base, 'existing-dsh-home') },
    nodeVersion: '22.0.0',
    runner: async (command, args, options) => { calls.push({ command, args, options }) },
    log: () => {},
  })
  assert.equal(result.mode, 'plugin')
  assert.equal(result.dshHome, path.join(base, 'existing-dsh-home'))
  assert.equal(calls.length, 1)
  const [call] = calls
  assert.equal(call.command, process.execPath)
  assert.deepEqual(call.args, [
    path.join(appDir, 'app', 'bin', 'deepsafe.mjs'), 'plugin', '--profile', 'tui', 'add', path.join(appDir, 'app'),
  ])
  assert.equal(call.options.cwd, appDir)
  // 沿用现有 DSH_HOME，不覆盖成 appDir/dsh-home；通过包装入口调用现有 dsh 的 runCli
  assert.equal(call.options.env.DSH_HOME, path.join(base, 'existing-dsh-home'))
  assert.equal(call.options.env.DEEPSAFE_DSH_BIN, '/opt/existing-dsh/lib/bin.js')
  assert.equal(call.options.env.DEEPSAFE_APP_DIR, undefined)
  assert.equal(fs.existsSync(path.join(appDir, 'dsh-home')), false)
  assert.equal(fs.existsSync(path.join(appDir, 'runtime')), false)
  assert.equal(fs.existsSync(path.join(appDir, 'app', 'package.json')), true)
  const launcher = fs.readFileSync(path.join(appDir, 'bin', 'deepsafe'), 'utf8')
  assert.match(launcher, /^#!\/bin\/sh\nexport DEEPSAFE_DSH_BIN="\/opt\/existing-dsh\/lib\/bin\.js"\nexec node "[^"]*bin\/deepsafe\.mjs" "\$@"\n$/)
  assert.match(fs.readFileSync(path.join(appDir, 'bin', 'deepsafe.cmd'), 'utf8'), /existing-dsh/)
  assert.match(launcherContents(appPathsFor(appDir)).unix, /bin\/deepsafe\.mjs/)
})

test('resolveDshInvocation / plugin 模式 launcher：可执行路径、lib/bin.js 与 PATH 默认命令', () => {
  assert.deepEqual(resolveDshInvocation({ platform: 'linux', dshBin: '/usr/local/bin/dsh' }), {
    command: path.resolve('/usr/local/bin/dsh'), prefixArgs: [], kind: 'command',
  })
  assert.deepEqual(resolveDshInvocation({ platform: 'linux', dshBin: '/opt/dsh/lib/bin.js' }), {
    command: process.execPath, prefixArgs: [path.resolve('/opt/dsh/lib/bin.js')], kind: 'entry',
  })
  assert.deepEqual(resolveDshInvocation({ platform: 'linux' }), { command: 'dsh', prefixArgs: [], kind: 'command' })
  assert.deepEqual(resolveDshInvocation({ platform: 'win32' }), { command: 'dsh.cmd', prefixArgs: [], kind: 'command' })
  const plugin = launcherContents({ appCopyDir: '/tmp/app' }, { mode: 'plugin', dshBin: '/usr/bin/dsh' })
  assert.equal(
    plugin.unix,
    '#!/bin/sh\n'
    + 'export DEEPSAFE_APP_DIR="/tmp"\n'
    + 'if [ "$1" = "console" ] || [ "$1" = "ui" ]; then exec node "/tmp/app/bin/deepsafe.mjs" "$@"; fi\n'
    + 'exec "/usr/bin/dsh" "$@"\n',
  )
  assert.match(plugin.unix, /console/)
  assert.match(plugin.win, /^@echo off\r\n/)
  assert.match(plugin.win, /deepsafe_console/)
  const entryPlugin = launcherContents({ appCopyDir: '/tmp/app' }, { mode: 'plugin', dshBin: '/opt/dsh/lib/bin.js' })
  assert.match(entryPlugin.unix, /^#!\/bin\/sh\nexport DEEPSAFE_DSH_BIN="\/opt\/dsh\/lib\/bin\.js"\nexec node "\/tmp\/app\/bin\/deepsafe\.mjs" "\$@"\n$/)
})

test('installDeepSafe：plugin 模式 dry-run 只有 prepare/plugin/launcher 三步', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-install-plugin-dry-'))
  const appDir = path.join(base, 'app')
  const result = await installDeepSafe({
    appDir,
    mode: 'plugin',
    dryRun: true,
    platform: 'linux',
    env: {},
    nodeVersion: '22.0.0',
    runner: () => { throw new Error('dry-run 不应执行命令') },
  })
  assert.deepEqual(result.steps.map((step) => step.id), ['prepare', 'plugin', 'launcher'])
  assert.equal(result.plan.dshInvocation.command, 'dsh')
  assert.equal(fs.existsSync(appDir), false)
})

test('install.mjs CLI：--help、bundled/plugin 两种 dry-run 可用且不创建目录', () => {
  const help = spawnSync(process.execPath, [INSTALL_BIN, '--help'], { encoding: 'utf8' })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /DeepSafe Harness 安装器/)
  assert.match(help.stdout, /--mode bundled/)
  assert.match(help.stdout, /--mode plugin/)
  assert.match(help.stdout, /--dry-run/)

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'deepsafe-install-cli-'))
  const appDir = path.join(base, 'cli-app')
  const dry = spawnSync(process.execPath, [INSTALL_BIN, '--dry-run', '--app-dir', appDir], {
    encoding: 'utf8',
    env: { ...process.env, DEEPSAFE_APP_DIR: '' },
  })
  assert.equal(dry.status, 0, dry.stderr)
  assert.match(dry.stdout, /安装计划/)
  assert.match(dry.stdout, /bundled/)
  assert.match(dry.stdout, /dry-run：未写入任何文件/)
  assert.equal(fs.existsSync(appDir), false)

  const pluginDry = spawnSync(process.execPath, [INSTALL_BIN, '--dry-run', '--mode', 'plugin', '--app-dir', appDir], {
    encoding: 'utf8',
    env: { ...process.env, DEEPSAFE_APP_DIR: '' },
  })
  assert.equal(pluginDry.status, 0, pluginDry.stderr)
  assert.match(pluginDry.stdout, /plugin（复用已有 dsh，仅装插件）/)
  assert.match(pluginDry.stdout, /不下载运行时/)
  assert.equal(fs.existsSync(appDir), false)

  const badMode = spawnSync(process.execPath, [INSTALL_BIN, '--mode', 'nope'], { encoding: 'utf8' })
  assert.notEqual(badMode.status, 0)
  assert.match(badMode.stderr, /--mode 只能是/)
})
