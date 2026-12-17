/**
 * 跨插件共享的运行时状态：`index.js` 的 apply 写入，`bash.js` 的 shell executor 读取。
 * （同一进程内模块单例；dsh 是单进程组合根，无需额外 Service 注入。）
 */
export const deepSafeState = {
  /** @type {import('./docker.js').DockerSandbox | null} */
  manager: null,
  /** @type {import('./components.js').ComponentManager | null} 可选组件（Linux 子系统 / Windows 虚拟机）状态 */
  components: null,
  /**
   * 'local' = macOS/Linux 本机隔离（dsh sandbox-local）；
   * 'docker' = Linux Docker 沙箱；
   * 'ssh-safe' = SSH 安全模式（远端隔离区）；'ssh-full' = SSH 完全模式（远端完全访问）。
   */
  mode: 'local',
  /** 是否允许 bash 升级到 danger-full-access（默认 false，强制 workspace-write） */
  allowEscalation: false,
  /**
   * 当前 SSH 运行态（最近一次进入 SSH 模式的会话）；无则为空字段。
   * @type {{ mode: string | null, handle: string | null, host: string | null, root: string | null }}
   */
  ssh: { mode: null, handle: null, host: null, root: null },
  /**
   * 按会话记录 SSH 运行态（含进入前的 sandbox mode，退出时恢复）。
   * @type {WeakMap<object, { mode: string, handle: string, host: string, root: string, prevSandboxMode: string }>}
   */
  sshSessions: new WeakMap(),
}
