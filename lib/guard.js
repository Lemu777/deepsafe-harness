/**
 * 工具层护栏：在文件类工具执行前强制「只允许项目内相对路径」。
 *
 * 复用 dsh 的 `ctx.tools.guard(...)`（全局最终否决，审批无法绕过），
 * 边界取自 dsh 现有 `ctx.sandboxPolicy.resolve({ session })` 的 workspaceRoot，
 * 与 dsh 的 workspace / 会话工作目录天然一致，不另造项目模型。
 *
 * SSH 模式下：
 * - ssh-full：模式本身授予远端完全访问权限，护栏放行；
 * - ssh-safe：护栏改为校验远端隔离区 root（词法 + 相对路径），
 *   写入另由 dsh 远端沙箱策略（workspace-write 映射到远端 cwd）兜底。
 */
import { isAbsolute } from 'node:path'
import {
  PATH_DENIED_CODE,
  PathDeniedError,
  assertSafeRelative,
  resolveStrict,
  resolveWorkdir,
} from './paths.js'
import { checkRemoteToolCall } from './ssh.js'
import { deepsafeState } from './state.js'

const FILE_PATH_KEYS = {
  read: ['file_path'],
  write: ['file_path'],
  edit: ['file_path'],
  read_image: ['file_path'],
  str_replace_editor: ['path'],
}

function deny(pathError) {
  return {
    reason: pathError instanceof PathDeniedError
      ? pathError.message
      : `Deepsafe 拒绝：${String(pathError)}`,
    info: { name: 'DeepsafePathDenied', code: PATH_DENIED_CODE },
  }
}

function checkGlobPattern(pattern) {
  if (typeof pattern !== 'string') return
  assertSafeRelative(pattern, 'pattern')
}

function checkPatchPaths(input, root) {
  if (typeof input !== 'string') return
  const lines = input.split(/\r?\n/)
  for (const line of lines) {
    const match = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/.exec(line)
    if (match === null) continue
    resolveStrict(root, match[1].trim(), 'patch path')
  }
}

/**
 * 纯函数判断一次工具调用是否越界；返回 undefined 表示放行，否则返回拒绝对象。
 * @param {string} name 工具名
 * @param {unknown} rawArgs 工具参数
 * @param {string} root 当前会话项目根目录（绝对路径）
 */
export function checkToolCall(name, rawArgs, root) {
  const args = rawArgs !== null && typeof rawArgs === 'object' ? rawArgs : {}
  try {
    const keys = FILE_PATH_KEYS[name]
    if (keys !== undefined) {
      for (const key of keys) {
        if (args[key] === undefined) continue
        resolveStrict(root, args[key], `${name}.${key}`)
      }
      return undefined
    }
    switch (name) {
      case 'glob':
        if (args.pattern !== undefined) checkGlobPattern(args.pattern)
        if (args.path !== undefined) resolveStrict(root, args.path, 'glob.path')
        return undefined
      case 'grep':
        if (args.path !== undefined) resolveStrict(root, args.path, 'grep.path')
        return undefined
      case 'apply_patch':
        checkPatchPaths(args.input, root)
        return undefined
      case 'organize_files':
        if (args.dir !== undefined) resolveStrict(root, args.dir, 'organize_files.dir')
        return undefined
      case 'bash':
        if (args.workdir !== undefined) resolveWorkdir(root, args.workdir, 'bash.workdir')
        return undefined
      default:
        return undefined
    }
  } catch (err) {
    if (err instanceof PathDeniedError) return deny(err)
    throw err
  }
}

/** 从工具执行上下文解析当前项目根目录。 */
export function workspaceRootOf(ctx, exec) {
  const session = exec !== null && typeof exec === 'object' ? exec.agent?.session : undefined
  const policy = ctx.sandboxPolicy.resolve({ session })
  return policy.workspaceRoot
}

/** 取当前会话（或测试无会话时的全局值）的 SSH 运行态。 */
export function sshStateOf(exec) {
  if (exec === null || typeof exec !== 'object') return undefined
  const session = exec.agent?.session
  if (session !== undefined && session !== null) {
    return deepsafeState.sshSessions.get(session)
  }
  return deepsafeState.ssh.mode === null ? undefined : deepsafeState.ssh
}

/**
 * 生成可交给 `ctx.tools.guard(...)` 的守卫函数。
 * 任何路径校验失败都返回拒绝对象；解析项目根失败时也 fail-closed。
 */
export function createToolGuard(ctx) {
  return (exec) => {
    if (exec === null || typeof exec !== 'object') return undefined
    const sshState = sshStateOf(exec)
    if (sshState !== undefined) {
      if (sshState.mode === 'ssh-full') return undefined
      return checkRemoteToolCall(exec.name, exec.arguments, sshState.root)
    }
    let root
    try {
      root = workspaceRootOf(ctx, exec)
    } catch (err) {
      return deny(err)
    }
    return checkToolCall(exec.name, exec.arguments, root)
  }
}

export { PathDeniedError, PATH_DENIED_CODE, isAbsolute }
