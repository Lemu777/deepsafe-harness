/**
 * 供 DeepSafe 设置页读取的只读运行状态快照。
 *
 * 只汇总插件已持有的状态（执行模式、Docker 管理器、可选组件），
 * 不启动容器、不执行命令，也不返回任何凭据或项目文件内容。
 */
import { deepSafeState } from './state.js'

/**
 * 生成 JSON 安全的运行状态快照。
 * @param {typeof deepSafeState} [state] 共享运行态（测试可注入）。
 * @param {{ sshHost?: string | null }} [extra] 配置中的默认 SSH 主机。
 */
export async function snapshotStatus(state = deepSafeState, extra = {}) {
  const manager = state.manager ?? null
  let docker = { installed: false, running: false, gpuAvailable: false, detail: '' }
  if (manager !== null && typeof manager.info === 'function') {
    try {
      const info = await manager.info()
      if (info !== null && typeof info === 'object') {
        docker = {
          installed: info.installed === true,
          running: info.running === true,
          gpuAvailable: info.gpuAvailable === true,
          detail: typeof info.detail === 'string' ? info.detail : '',
        }
      }
    } catch (err) {
      docker.detail = String(err?.message ?? err)
    }
  }

  let components = null
  try {
    if (state.components !== null && typeof state.components?.readState === 'function') {
      const read = await state.components.readState()
      const all = read !== null && typeof read === 'object' && read.components !== null && typeof read.components === 'object'
        ? read.components
        : {}
      const linux = all.linux ?? {}
      const windowsVm = all.windowsVm ?? {}
      components = {
        linux: {
          installed: linux.installed === true,
          enabled: linux.enabled === true,
          image: typeof linux.image === 'string' ? linux.image : null,
          imageReady: linux.imageReady === true,
        },
        windowsVm: {
          installed: windowsVm.installed === true,
          enabled: windowsVm.enabled === true,
          imagePath: typeof windowsVm.imagePath === 'string' ? windowsVm.imagePath : null,
        },
      }
    }
  } catch {
    components = null
  }

  const ssh = state.ssh !== null && typeof state.ssh === 'object' ? state.ssh : {}
  const sshMode = typeof ssh.mode === 'string' && ssh.mode.length > 0 ? ssh.mode : null
  return {
    mode: typeof state.mode === 'string' ? state.mode : 'local',
    allowEscalation: state.allowEscalation === true,
    docker,
    network: manager !== null && typeof manager.network === 'boolean' ? manager.network : null,
    image: typeof manager?.image === 'string' ? manager.image : null,
    gpu: typeof manager?.gpu === 'string' ? manager.gpu : null,
    ssh: {
      active: sshMode !== null,
      mode: sshMode,
      host: typeof ssh.host === 'string' && ssh.host.length > 0
        ? ssh.host
        : (typeof extra.sshHost === 'string' && extra.sshHost.length > 0 ? extra.sshHost : null),
      handle: typeof ssh.handle === 'string' && ssh.handle.length > 0 ? ssh.handle : null,
      root: typeof ssh.root === 'string' && ssh.root.length > 0 ? ssh.root : null,
    },
    components,
  }
}
