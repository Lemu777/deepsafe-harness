/**
 * 跨插件共享的运行时状态：`index.js` 的 apply 写入，`bash.js` 的 shell executor 读取。
 * （同一进程内模块单例；dsh 是单进程组合根，无需额外 Service 注入。）
 */
export const deepsafeState = {
  /** @type {import('./docker.js').DockerSandbox | null} */
  manager: null,
  /** 'local' = macOS/Linux 本机隔离（dsh sandbox-local）；'docker' = Linux Docker 沙箱 */
  mode: 'local',
  /** 是否允许 bash 升级到 danger-full-access（默认 false，强制 workspace-write） */
  allowEscalation: false,
}
