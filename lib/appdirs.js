/**
 * 平台应用数据目录：DeepSafe Harness 的所有自有状态（dsh 运行时、配置、索引、报告、撤销栈）
 * 只写到这里，不写入用户的工作/生活目录。
 */
import os from 'node:os'
import path from 'node:path'

export const APP_NAME = 'DeepSafeHarness'
export const APP_NAME_LINUX = 'deepsafe-harness'

/**
 * 返回平台应用数据根目录。
 * @param {{platform?:string, env?:Record<string,string|undefined>, homedir?:string}} [options]
 */
export function appDataDir(options = {}) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const homedir = options.homedir ?? os.homedir()
  if (platform === 'darwin') {
    return path.join(homedir, 'Library', 'Application Support', APP_NAME)
  }
  if (platform === 'win32') {
    const base = typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim().length > 0
      ? env.LOCALAPPDATA
      : path.join(homedir, 'AppData', 'Local')
    return path.join(base, APP_NAME)
  }
  const base = typeof env.XDG_DATA_HOME === 'string' && env.XDG_DATA_HOME.trim().length > 0
    ? env.XDG_DATA_HOME
    : path.join(homedir, '.local', 'share')
  return path.join(base, APP_NAME_LINUX)
}

/** 安装/运行根目录：显式 DEEPSAFE_APP_DIR 优先，否则平台应用数据目录。 */
export function resolveAppDir(env = process.env, options = {}) {
  if (typeof env.DEEPSAFE_APP_DIR === 'string' && env.DEEPSAFE_APP_DIR.trim().length > 0) {
    return path.resolve(env.DEEPSAFE_APP_DIR)
  }
  return appDataDir({ ...options, env })
}

/** 派生所有运行时路径（全部位于 appDir 下）。 */
export function appPaths(options = {}) {
  const resolved = path.resolve(options.appDir ?? resolveAppDir(options.env ?? process.env, options))
  return {
    appDir: resolved,
    dshHome: path.join(resolved, 'dsh-home'),
    runtimeDir: path.join(resolved, 'runtime'),
    appCopyDir: path.join(resolved, 'app'),
    binDir: path.join(resolved, 'bin'),
    reportsDir: path.join(resolved, 'reports'),
  }
}
