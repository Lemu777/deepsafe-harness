#!/usr/bin/env node
/**
 * DeepSafe Harness 启动器。
 * - `deepsafe console`：启动本地控制台（可选组件按需下载镜像/安装开启），不依赖 dsh。
 * - bundled 模式：固定 DSH_HOME 到应用数据目录，调用应用数据目录内的 dsh 运行时。
 * - plugin 模式（DEEPSAFE_DSH_BIN 指向现有 dsh 的 lib/bin.js）：沿用现有 DSH_HOME，调用现有 dsh。
 * 通过显式 import runCli 启动，兼容 Node >= 22（不依赖 import.meta.main）。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { appPaths, resolveAppDir } from '../lib/appdirs.js'

const envAppDir = typeof process.env.DEEPSAFE_APP_DIR === 'string' && process.env.DEEPSAFE_APP_DIR.trim() !== ''
  ? path.resolve(process.env.DEEPSAFE_APP_DIR)
  : null
const scriptAppDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const appDir = envAppDir
  ?? ((fs.existsSync(path.join(scriptAppDir, 'runtime'))
    || fs.existsSync(path.join(scriptAppDir, 'app', 'bin', 'deepsafe.mjs')))
    ? scriptAppDir
    : resolveAppDir(process.env))
process.env.DEEPSAFE_APP_DIR = appDir

const rawArgs = process.argv.slice(2)
if (rawArgs[0] === 'console' || rawArgs[0] === 'ui') {
  const { runConsoleCli } = await import('../lib/console.js')
  try {
    const code = await runConsoleCli(rawArgs.slice(1), { appDir })
    process.exit(typeof code === 'number' ? code : 0)
  } catch (err) {
    console.error(`DeepSafe 控制台：${err?.message ?? err}`)
    process.exit(1)
  }
}

const overrideBin = typeof process.env.DEEPSAFE_DSH_BIN === 'string' && process.env.DEEPSAFE_DSH_BIN.trim() !== ''
  ? path.resolve(process.env.DEEPSAFE_DSH_BIN)
  : null
let dshBin = overrideBin

if (overrideBin === null) {
  const paths = appPaths({ appDir })
  if (typeof process.env.DSH_HOME !== 'string' || process.env.DSH_HOME.trim() === '') {
    process.env.DSH_HOME = paths.dshHome
  }
  dshBin = path.join(paths.runtimeDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
}

if (!fs.existsSync(dshBin)) {
  console.error(`DeepSafe Harness：找不到 dsh 入口 ${dshBin}`)
  if (overrideBin === null) {
    console.error('请在仓库目录运行 ./install.sh（macOS/Linux）或 install.cmd（Windows）先完成安装。')
  } else {
    console.error('请检查 DEEPSAFE_DSH_BIN 或 --dsh-bin 指向的现有 dsh 是否仍存在。')
  }
  process.exit(1)
}
const { OnDeviceManager, ONDEVICE_API_KEY, ONDEVICE_API_KEY_ENV } = await import('../lib/ondevice.js')
const ondevice = new OnDeviceManager({ appDir })
const overlayPath = await ondevice.ensureForLaunch()
if (overlayPath !== null) {
  process.env[ONDEVICE_API_KEY_ENV] = ONDEVICE_API_KEY
  process.argv.splice(2, 0, '--patch', overlayPath)
}

const mod = await import(pathToFileURL(dshBin).href)
if (typeof mod.runCli !== 'function') {
  console.error(`dsh 入口异常：${dshBin} 未导出 runCli`)
  process.exit(1)
}
await mod.runCli()
