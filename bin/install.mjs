#!/usr/bin/env node
/**
 * DeepSafe Harness 跨平台安装器（要求系统已有 Node.js >= 22）。
 * 只写入平台应用数据目录：dsh 运行时、插件副本、DSH_HOME、启动器与缓存；不修改工作目录、不写 shell rc。
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { appPaths, resolveAppDir } from '../lib/appdirs.js'

export const DSH_VERSION = '0.3.0-rc.3'
export const DEFAULT_PROFILE = 'web'
export const MODES = ['bundled', 'plugin']
export const RUNTIME_ENTRIES = [
  'package.json', 'index.js', 'bash.js', 'cordis.patch.yml', 'lib', 'bin',
  'README.md', 'ACKNOWLEDGEMENTS.md', 'LICENSE',
]
const SOURCE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export function parseArgs(argv) {
  const options = { mode: 'bundled', profile: DEFAULT_PROFILE, dryRun: false, appDir: null, dshBin: null, help: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--dry-run') {
      options.dryRun = true
    } else if (arg === '--mode') {
      const value = argv[i + 1]
      if (typeof value !== 'string' || !MODES.includes(value)) {
        throw new Error(`--mode 只能是 ${MODES.join(' 或 ')}`)
      }
      options.mode = value
      i += 1
    } else if (arg === '--dsh-bin') {
      const value = argv[i + 1]
      if (typeof value !== 'string' || value.trim() === '' || value.startsWith('--')) {
        throw new Error('--dsh-bin 需要 dsh 可执行文件或 lib/bin.js 的路径')
      }
      options.dshBin = path.resolve(value)
      i += 1
    } else if (arg === '--profile') {
      const value = argv[i + 1]
      if (typeof value !== 'string' || value.trim() === '' || value.startsWith('--')) {
        throw new Error('--profile 需要一个 profile 名称')
      }
      options.profile = value.trim()
      i += 1
    } else if (arg === '--app-dir') {
      const value = argv[i + 1]
      if (typeof value !== 'string' || value.trim() === '') throw new Error('--app-dir 需要一个目录')
      options.appDir = path.resolve(value)
      i += 1
    } else if (arg === '--help' || arg === '-h') {
      options.help = true
    } else {
      throw new Error(`未知参数：${arg}`)
    }
  }
  return options
}

export function checkNodeVersion(version = process.versions.node) {
  const major = Number.parseInt(String(version).split('.')[0], 10)
  if (!Number.isFinite(major) || major < 22) {
    throw new Error(`需要 Node.js >= 22（当前 v${version}）；请升级 Node 后重试。`)
  }
}

export function dshBinPath(paths) {
  return path.join(paths.runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
}

function quoteShell(value) {
  return `"${String(value).replace(/"/g, '\\"')}"`
}

function quoteCmd(value) {
  const text = String(value)
  return /[\s"&|<>^]/.test(text) ? `"${text.replace(/"/g, '\\"')}"` : text
}

/**
 * plugin 模式复用的现有 dsh 调用方式。
 * --dsh-bin 指向 lib/bin.js 时通过 node 启动；否则当作 dsh 可执行命令。
 */
export function resolveDshInvocation(options = {}) {
  const platform = options.platform ?? process.platform
  if (typeof options.dshBin === 'string' && options.dshBin.trim() !== '') {
    const abs = path.resolve(options.dshBin)
    if (/\.(?:c|m)?js$/i.test(abs)) return { command: process.execPath, prefixArgs: [abs], kind: 'entry' }
    return { command: abs, prefixArgs: [], kind: 'command' }
  }
  return { command: platform === 'win32' ? 'dsh.cmd' : 'dsh', prefixArgs: [], kind: 'command' }
}

export function launcherContents(paths, options = {}) {
  const mode = options.mode ?? 'bundled'
  const wrapper = path.join(paths.appCopyDir, 'bin', 'deepsafe.mjs')
  if (mode === 'plugin') {
    const invocation = options.dshInvocation ?? resolveDshInvocation({ dshBin: options.dshBin })
    if (invocation.kind === 'entry') {
      const entry = invocation.prefixArgs[0]
      return {
        unix: `#!/bin/sh\nexport DEEPSAFE_DSH_BIN=${quoteShell(entry)}\nexec node ${quoteShell(wrapper)} "$@"\n`,
        win: `@echo off\r\nset "DEEPSAFE_DSH_BIN=${entry}"\r\nnode "${wrapper}" %*\r\n`,
      }
    }
    const unixParts = [invocation.command, ...invocation.prefixArgs].map(quoteShell).join(' ')
    const winParts = [invocation.command, ...invocation.prefixArgs].map(quoteCmd).join(' ')
    const pluginAppDir = paths.appDir ?? path.dirname(paths.appCopyDir)
    const wrapperUnix = quoteShell(wrapper)
    return {
      unix: `#!/bin/sh\nexport DEEPSAFE_APP_DIR=${quoteShell(pluginAppDir)}\n`
        + `if [ "$1" = "console" ] || [ "$1" = "ui" ]; then exec node ${wrapperUnix} "$@"; fi\n`
        + `exec ${unixParts} "$@"\n`,
      win: `@echo off\r\nset "DEEPSAFE_APP_DIR=${pluginAppDir}"\r\n`
        + 'if "%1"=="console" goto deepsafe_console\r\nif "%1"=="ui" goto deepsafe_console\r\n'
        + `${winParts} %*\r\nexit /b %errorlevel%\r\n:deepsafe_console\r\nnode "${wrapper}" %*\r\n`,
    }
  }
  return {
    unix: `#!/bin/sh\nexport DEEPSAFE_APP_DIR=${quoteShell(paths.appDir)}\nexec node ${quoteShell(wrapper)} "$@"\n`,
    win: `@echo off\r\nset "DEEPSAFE_APP_DIR=${paths.appDir}"\r\nnode "${wrapper}" %*\r\n`,
  }
}

async function defaultRunner(command, args, options = {}) {
  await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: 'inherit',
      shell: false,
    })
    child.on('error', reject)
    child.on('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`命令失败（${command} ${args.join(' ')}）：退出码 ${code ?? signal}`))
    })
  })
}

async function readJson(filePath) {
  try {
    return JSON.parse(await fsp.readFile(filePath, 'utf8'))
  } catch {
    return null
  }
}

async function copyApp(sourceRoot, targetDir) {
  const source = path.resolve(sourceRoot)
  const target = path.resolve(targetDir)
  if (source === target) return false
  await fsp.rm(target, { recursive: true, force: true })
  await fsp.mkdir(target, { recursive: true })
  for (const entry of RUNTIME_ENTRIES) {
    const from = path.join(source, entry)
    if (!fs.existsSync(from)) continue
    await fsp.cp(from, path.join(target, entry), { recursive: true })
  }
  return true
}

export function buildPlan(options = {}) {
  const platform = options.platform ?? process.platform
  const mode = options.mode ?? 'bundled'
  if (!MODES.includes(mode)) throw new Error(`安装模式只能是 ${MODES.join(' 或 ')}`)
  const paths = appPaths({
    appDir: options.appDir,
    env: options.env,
    platform,
    homedir: options.homedir,
  })
  return {
    paths,
    mode,
    profile: options.profile ?? DEFAULT_PROFILE,
    dryRun: options.dryRun === true,
    sourceRoot: path.resolve(options.sourceRoot ?? SOURCE_ROOT),
    dshSpec: `@deepseek-ai/dsh@${DSH_VERSION}`,
    dshBin: dshBinPath(paths),
    dshInvocation: mode === 'plugin'
      ? resolveDshInvocation({ dshBin: options.dshBin, platform })
      : null,
  }
}

/**
 * 执行安装。返回摘要；dryRun 时只计算计划，不写任何文件、不执行命令。
 */
export async function installDeepSafe(options = {}) {
  checkNodeVersion(options.nodeVersion ?? process.versions.node)
  const plan = buildPlan(options)
  const { paths, profile, dryRun, sourceRoot, mode } = plan
  const platform = options.platform ?? process.platform
  const runner = options.runner ?? defaultRunner
  const log = options.log ?? ((message) => console.log(message))
  const inheritedEnv = options.env ?? process.env
  const env = mode === 'bundled'
    ? {
        ...inheritedEnv,
        DEEPSAFE_APP_DIR: paths.appDir,
        DSH_HOME: paths.dshHome,
        npm_config_cache: path.join(paths.appDir, 'npm-cache'),
        npm_config_audit: 'false',
        npm_config_fund: 'false',
        npm_config_update_notifier: 'false',
        XDG_CACHE_HOME: path.join(paths.appDir, 'cache'),
        XDG_DATA_HOME: path.join(paths.appDir, 'xdg'),
      }
    : { ...inheritedEnv }
  const runtimeManifestPath = path.join(paths.runtimeDir, 'package.json')
  const installedVersion = mode === 'bundled'
    ? (await readJson(path.join(paths.runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json')))?.version
    : undefined
  const needsRuntime = installedVersion !== DSH_VERSION
  const launchers = launcherContents(paths, { mode, dshInvocation: plan.dshInvocation })

  const prepareStep = {
    id: 'prepare',
    description: `创建应用数据目录并复制插件运行文件到 ${paths.appCopyDir}`,
    async run() {
      await fsp.mkdir(paths.appDir, { recursive: true })
      await fsp.mkdir(paths.binDir, { recursive: true })
      await fsp.mkdir(paths.reportsDir, { recursive: true })
      if (mode === 'bundled') {
        await fsp.mkdir(paths.runtimeDir, { recursive: true })
        await fsp.mkdir(paths.dshHome, { recursive: true })
      }
      return copyApp(sourceRoot, paths.appCopyDir)
    },
  }
  const runtimeStep = {
    id: 'runtime',
    description: needsRuntime
      ? `把 ${plan.dshSpec} 安装到 ${paths.runtimeDir}（不写全局 node_modules）`
      : `复用 ${paths.runtimeDir} 中已安装的 @deepseek-ai/dsh@${installedVersion}`,
    async run() {
      if (!needsRuntime) return false
      await fsp.writeFile(
        runtimeManifestPath,
        JSON.stringify({ name: 'deepsafe-harness-runtime', private: true, dependencies: { '@deepseek-ai/dsh': DSH_VERSION } }, null, 2) + '\n',
        'utf8',
      )
      await runner(
        options.npmCommand ?? 'npm',
        ['install', '--prefix', paths.runtimeDir, '--omit=dev', '--no-audit', '--no-fund', '--ignore-scripts'],
        { cwd: paths.runtimeDir, env },
      )
      if (!fs.existsSync(plan.dshBin)) {
        throw new Error(`安装完成后未找到 dsh 运行时：${plan.dshBin}`)
      }
      return true
    },
  }
  const pluginStep = {
    id: 'plugin',
    description: mode === 'bundled'
      ? `在 profile=${profile} 中注册插件（DSH_HOME=${paths.dshHome}）`
      : `用现有 dsh（${[plan.dshInvocation.command, ...plan.dshInvocation.prefixArgs].join(' ')}）在 profile=${profile} 中注册插件`,
    async run() {
      const pluginArgs = ['plugin', '--profile', profile, 'add', paths.appCopyDir]
      if (mode === 'bundled') {
        await runner(
          process.execPath,
          [path.join(paths.appCopyDir, 'bin', 'deepsafe.mjs'), ...pluginArgs],
          { cwd: paths.appDir, env },
        )
        return true
      }
      const invocation = plan.dshInvocation
      if (invocation.kind === 'entry') {
        await runner(
          process.execPath,
          [path.join(paths.appCopyDir, 'bin', 'deepsafe.mjs'), ...pluginArgs],
          { cwd: paths.appDir, env: { ...env, DEEPSAFE_DSH_BIN: invocation.prefixArgs[0] } },
        )
        return true
      }
      if (platform === 'win32') {
        const line = [invocation.command, ...invocation.prefixArgs, ...pluginArgs].map(quoteCmd).join(' ')
        await runner(inheritedEnv.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', line], { cwd: paths.appDir, env })
      } else {
        await runner(invocation.command, [...invocation.prefixArgs, ...pluginArgs], { cwd: paths.appDir, env })
      }
      return true
    },
  }
  const launcherStep = {
    id: 'launcher',
    description: `生成启动器 ${path.join(paths.binDir, 'deepsafe')} 与 deepsafe.cmd`,
    async run() {
      await fsp.writeFile(path.join(paths.binDir, 'deepsafe'), launchers.unix, { encoding: 'utf8', mode: 0o755 })
      await fsp.writeFile(path.join(paths.binDir, 'deepsafe.cmd'), launchers.win, 'utf8')
      return true
    },
  }
  const steps = mode === 'bundled'
    ? [prepareStep, runtimeStep, pluginStep, launcherStep]
    : [prepareStep, pluginStep, launcherStep]

  if (dryRun) {
    return { dryRun: true, plan, steps: steps.map((step) => ({ id: step.id, description: step.description })) }
  }

  for (const step of steps) {
    log(`[deepsafe] ${step.description}`)
    await step.run()
  }
  const launchCommand = process.platform === 'win32'
    ? path.join(paths.binDir, 'deepsafe.cmd')
    : path.join(paths.binDir, 'deepsafe')
  return {
    dryRun: false,
    mode,
    appDir: paths.appDir,
    dshHome: mode === 'bundled' ? paths.dshHome : (typeof env.DSH_HOME === 'string' && env.DSH_HOME !== '' ? env.DSH_HOME : null),
    profile,
    launcherUnix: path.join(paths.binDir, 'deepsafe'),
    launcherWin: path.join(paths.binDir, 'deepsafe.cmd'),
    launchCommand,
    dshVersion: DSH_VERSION,
  }
}

const HELP = `DeepSafe Harness 安装器（需要 Node.js >= 22）

用法：
  node bin/install.mjs [选项]

模式：
  --mode bundled       （默认）一键安装 dsh 运行时 + DeepSafe 插件到应用数据目录
  --mode plugin        已有 dsh，仅安装并注册 DeepSafe 插件（不下载 dsh 运行时，沿用现有 DSH_HOME）

选项：
  --dry-run            只展示安装计划，不写文件、不执行命令
  --profile <名称>     dsh profile（默认 ${DEFAULT_PROFILE}）
  --app-dir <目录>     覆盖应用数据目录（默认按系统标准位置；也可用 DEEPSAFE_APP_DIR）
  --dsh-bin <路径>     plugin 模式使用：现有 dsh 可执行文件或 lib/bin.js 路径（默认 PATH 中的 dsh）
  -h, --help           显示帮助

bundled 模式所有文件只写入应用数据目录：dsh 运行时、插件副本、DSH_HOME、报告与启动器；
plugin 模式只复制插件副本到应用数据目录，并向现有 dsh 的 profile 注册插件（写入现有 DSH_HOME），
不会在用户工作/生活目录或全局 node_modules 中写入内容。`

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log(HELP)
    return
  }
  const appDir = options.appDir ?? resolveAppDir(process.env)
  const common = { appDir, mode: options.mode, profile: options.profile, dshBin: options.dshBin }
  if (options.dryRun) {
    const result = await installDeepSafe({ ...common, dryRun: true })
    console.log(`DeepSafe Harness 安装计划（dry-run）`)
    console.log(`模式：${result.plan.mode === 'bundled' ? 'bundled（一键安装 dsh + 插件）' : 'plugin（复用已有 dsh，仅装插件）'}`)
    console.log(`应用数据目录：${result.plan.paths.appDir}`)
    if (result.plan.mode === 'bundled') {
      console.log(`dsh 运行时：${result.plan.dshSpec} → ${result.plan.paths.runtimeDir}`)
      console.log(`DSH_HOME：${result.plan.paths.dshHome}`)
    } else {
      const invocation = result.plan.dshInvocation
      console.log(`现有 dsh：${[invocation.command, ...invocation.prefixArgs].join(' ')}（不下载运行时）`)
      console.log('DSH_HOME：沿用现有 dsh 配置（不覆盖）')
    }
    console.log(`profile：${result.plan.profile}`)
    for (const step of result.steps) console.log(`- ${step.id}: ${step.description}`)
    console.log('dry-run：未写入任何文件，也未执行 npm/dsh。')
    return
  }
  const result = await installDeepSafe(common)
  console.log('')
  if (result.mode === 'bundled') {
    console.log(`DeepSafe Harness 已安装到：${result.appDir}`)
    console.log(`dsh 版本：${result.dshVersion}（profile=${result.profile}）`)
  } else {
    console.log(`DeepSafe Harness 插件已安装（复用已有 dsh，profile=${result.profile}）`)
    console.log(`插件副本：${path.join(result.appDir, 'app')}`)
    console.log(`DSH_HOME：${result.dshHome === null ? '沿用现有 dsh 默认配置' : result.dshHome}`)
  }
  console.log(`启动：${result.launchCommand}`)
  if (result.mode === 'bundled') {
    console.log('所有状态、报告和运行时都在上述应用数据目录内；移除该目录即可卸载（不会动你的文件）。')
  } else {
    console.log('移除应用数据目录并执行 dsh plugin --profile <profile> remove deepsafe-harness 即可卸载（不会动你的文件）。')
  }
}

const isMain = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  main().catch((err) => {
    console.error(`[deepsafe] 安装失败：${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  })
}
