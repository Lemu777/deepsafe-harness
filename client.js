/**
 * DeepSafe Harness — Web Client half.
 *
 * Registers a "DeepSafe" page in Settings (and on the bundle detail page):
 * it reads the read-only `/deepsafe/status` route of the Host half and shows
 * the current execution mode, Docker/SSH availability, the three agent tools,
 * and a few usage examples. No Harness Client package is imported; only the
 * browser-provided React is used.
 */
window.__ModuleLoader__.load({
  id: 'deepsafe-harness',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'deepsafe-harness'

    const zh = {
      nav: 'DeepSafe Harness',
      title: 'DeepSafe Harness',
      subtitle: '项目内文件护栏、可撤销整理、只读扫描与执行模式切换。',
      refresh: '刷新状态',
      statusTitle: '运行状态',
      loading: '正在读取运行状态…',
      refreshing: '读取中…',
      updatedAt: '更新于 {time}',
      staleData: '这是上次成功读取的状态，可能已过期。',
      failed: '读取运行状态失败：{error}',
      errorAuth: '未认证：请刷新此页面后重试。',
      errorMissing: '找不到状态接口：请确认 DeepSafe Harness 已启用，并重新打开此页面。',
      errorTimeout: '读取超时（10 秒），请重试。',
      mode: '执行模式（全局最近一次切换）',
      mode_local: '本机隔离（dsh sandbox）',
      mode_docker: 'Linux Docker 沙箱',
      mode_sshSafe: 'SSH 安全模式（远端隔离区）',
      mode_sshFull: 'SSH 完全模式',
      docker: 'Docker',
      dockerMissing: '未安装',
      dockerStopped: '已安装但不可用',
      dockerOk: '可用',
      network: 'Docker 联网',
      on: '开启',
      off: '关闭',
      yes: '是',
      no: '否',
      gpu: 'GPU',
      gpuMode: 'GPU 模式',
      gpuAuto: '自动（检测 nvidia runtime）',
      gpuOn: '开启（--gpus all）',
      gpuOff: '关闭',
      escalation: '允许升级到完全访问',
      sshHost: 'SSH 执行主机',
      sshActive: '已进入 SSH 模式：{root}',
      sshIdle: '未进入（主机：{host}）',
      components: '可选组件',
      linux: 'Linux 子系统',
      windowsVm: 'Windows 虚拟机',
      compOn: '已开启',
      compInstalled: '已安装未开启',
      compMissing: '未安装',
      toolsTitle: '给助手的三个工具',
      toolsHint: '它们由模型在对话中调用；你也可以直接这样要求：',
      organizeTitle: 'organize_files · 自动整理',
      organizeDesc: '把项目第一层文件归类到 Images、Documents、Code 等目录。先 plan 预览，再 apply；undo 可撤销最近一次整理。',
      scanTitle: 'scan_clutter · 杂乱扫描',
      scanDesc: '只读扫描桌面、下载、文档与 home 顶层文件，生成可解释的报告；不移动任何文件。',
      sandboxTitle: 'deepsafe_sandbox · 沙箱控制',
      sandboxDesc: '查看状态，切换本机隔离、Docker 或 SSH 安全/完全模式，并开关 Docker 联网。',
      usageTitle: '试试这样说',
      usage1: '先用 scan_clutter 扫描我的下载文件夹，给我报告。',
      usage2: '用 organize_files 整理这个项目，先给我 plan。',
      usage3: '用 deepsafe_sandbox action=status 看当前执行模式。',
      notesTitle: '注意',
      note1: '启用后，文件类工具只接受项目内相对路径；绝对路径、~、.. 与符号链接逃逸都会被拒绝，审批也绕不过。',
      note2: 'Docker 需先运行 deepsafe console 下载镜像并安装开启 Linux 子系统；SSH 需配置 DEEPSAFE_SSH_HOST。',
      note3: '这里的状态是全局最近一次切换，不代表当前对话；当前对话请让助手运行 deepsafe_sandbox action=status。SSH 模式按会话记录。',
    }

    const en = {
      nav: 'DeepSafe Harness',
      title: 'DeepSafe Harness',
      subtitle: 'Project-scoped file guard, undoable organizing, read-only clutter scans, and execution mode switching.',
      refresh: 'Refresh status',
      statusTitle: 'Runtime status',
      loading: 'Reading runtime status…',
      refreshing: 'Reading…',
      updatedAt: 'Updated {time}',
      staleData: 'Showing the last successful reading; it may be out of date.',
      failed: 'Could not read runtime status: {error}',
      errorAuth: 'Not authenticated: refresh this page and try again.',
      errorMissing: 'Status endpoint not found: confirm DeepSafe Harness is enabled, then reopen this page.',
      errorTimeout: 'The status request timed out after 10 seconds; try again.',
      mode: 'Execution mode (latest global switch)',
      mode_local: 'Local sandbox (dsh sandbox)',
      mode_docker: 'Linux Docker sandbox',
      mode_sshSafe: 'SSH safe mode (remote quarantine)',
      mode_sshFull: 'SSH full mode',
      docker: 'Docker',
      dockerMissing: 'Not installed',
      dockerStopped: 'Installed but unavailable',
      dockerOk: 'Available',
      network: 'Docker network',
      on: 'On',
      off: 'Off',
      yes: 'Yes',
      no: 'No',
      gpu: 'GPU',
      gpuMode: 'GPU mode',
      gpuAuto: 'Auto (detect nvidia runtime)',
      gpuOn: 'On (--gpus all)',
      gpuOff: 'Off',
      escalation: 'Allow full-access escalation',
      sshHost: 'SSH execution host',
      sshActive: 'SSH mode active: {root}',
      sshIdle: 'Not active (host: {host})',
      components: 'Optional components',
      linux: 'Linux subsystem',
      windowsVm: 'Windows VM',
      compOn: 'On',
      compInstalled: 'Installed, off',
      compMissing: 'Not installed',
      toolsTitle: 'Three tools for the assistant',
      toolsHint: 'The model calls these in chat; you can ask directly:',
      organizeTitle: 'organize_files · Auto-organize',
      organizeDesc: 'Sorts top-level project files into Images, Documents, Code and other folders. Preview with plan, run apply, and undo the latest run.',
      scanTitle: 'scan_clutter · Clutter scan',
      scanDesc: 'Read-only scan of Desktop, Downloads, Documents and top-level home files with an explainable report. Nothing is moved.',
      sandboxTitle: 'deepsafe_sandbox · Sandbox control',
      sandboxDesc: 'Read status, switch between local, Docker and SSH safe/full modes, and turn Docker networking on or off.',
      usageTitle: 'Try asking',
      usage1: 'Use scan_clutter on my Downloads folder and show me the report.',
      usage2: 'Use organize_files on this project and show me the plan first.',
      usage3: 'Run deepsafe_sandbox action=status to show the execution mode.',
      notesTitle: 'Good to know',
      note1: 'When enabled, file tools accept only project-relative paths; absolute paths, ~, .. and symlink escapes are rejected even with approval.',
      note2: 'Docker needs the Linux subsystem prepared with deepsafe console first; SSH needs DEEPSAFE_SSH_HOST configured.',
      note3: 'This status is the latest global switch and does not describe the current conversation; run deepsafe_sandbox action=status for the current session. SSH mode is tracked per session.',
    }

    Object.assign(zh, {
      toggleLabel: '端云协作',
      toggleOn: '开启',
      toggleOff: '关闭',
      toggleBusy: '切换中…',
      toggleUnavailable: '暂不可用',
      toggleFailed: '端云协作切换失败：{error}',
      ondeviceTitle: '端云协作 · 本地模型',
      ondeviceHint: '端云协作只把简单、不重要、容错率高的小任务交给本地模型以节省 token；当前选中模型会出现在 subagent 可选的路由里。',
      ondeviceRecommended: '推荐',
      ondeviceInUse: '使用中',
      ondeviceInstalled: '已下载',
      ondeviceNotInstalled: '未下载',
      ondeviceContext: '上下文 {n}',
      ondeviceModelFailed: '切换端云协作模型失败：{error}',
      ondeviceDownload: '点击下载',
      ondeviceMultimodalOn: 'E2B 多模态已加载：图像 + 音频编码器投影文件已就绪',
      ondeviceMenuHint: '选择要用的本地模型；把简单、不重要、容错率高的小任务交给它，或关闭端云协作。',
      ondeviceNoInstalled: '还没有下载任何本地模型：请到 Settings → DeepSafe Harness 里下载。',
      humanizerLabel: '人味改写',
      humanizerHint: '开启后，所有最终文本类成果（尤其是论文、文章）都会先经 Humanizer 12B 改写再提交。',
      humanizerTitle: '人味改写 · Humanizer 12B',
      humanizerModelHint: '按本机内存自动推荐最大的可用量化；模型默认不下载，下载好之后就能在模型菜单里开启「人味改写」。',
      humanizerAuto: '根据 {gb} GB 内存自动推荐：{quant}',
      humanizerMemory: '需 ≥{gb} GB 内存',
      humanizerSize: '{gb} GB',
      humanizerNotDownloaded: '未下载 · 点击下载',
      humanizerToggleFailed: '人味改写切换失败：{error}',
      sessionCleanupLabel: '删除会话及新建文件',
      sessionCleanupConfirm: '将永久删除会话「{title}」，并删除本次会话新建的 {count} 个文件：\n{files}\n\n此操作不可恢复。确定继续？',
      sessionCleanupNoFiles: '未发现本会话新建的文件。',
      sessionCleanupFailed: '删除会话及文件失败：{error}',
      sessionCleanupFailureLabel: '删除未完成，请重试。',
      sessionCleanupDone: '已删除会话及 {count} 个新建文件。',
    })
    Object.assign(en, {
      toggleLabel: 'Edge–cloud collaboration',
      toggleOn: 'On',
      toggleOff: 'Off',
      toggleBusy: 'Switching…',
      toggleUnavailable: 'Unavailable',
      toggleFailed: 'Could not switch edge–cloud collaboration: {error}',
      ondeviceTitle: 'Edge–cloud collaboration · local model',
      ondeviceHint: 'Only simple, low-stakes, high-tolerance tasks go to the local model to save tokens; the selected model is added to the routes available to subagents.',
      ondeviceRecommended: 'Recommended',
      ondeviceInUse: 'In use',
      ondeviceInstalled: 'Installed',
      ondeviceNotInstalled: 'Not installed',
      ondeviceContext: 'context {n}',
      ondeviceModelFailed: 'Could not switch the edge–cloud model: {error}',
      ondeviceDownload: 'click to download',
      ondeviceMultimodalOn: 'E2B multimodal loaded: image + audio encoder projector is ready',
      ondeviceMenuHint: 'Choose a local model for simple, low-stakes tasks, or turn edge–cloud collaboration off.',
      ondeviceNoInstalled: 'No local model has been downloaded yet. Download one in Settings → DeepSafe Harness.',
      humanizerLabel: 'Humanize',
      humanizerHint: 'When on, final text deliverables (especially papers and articles) are rewritten by Humanizer 12B before submission.',
      humanizerTitle: 'Humanize · Humanizer 12B',
      humanizerModelHint: 'The largest quantization that fits this machine is recommended from RAM. Models are not downloaded by default; download one here, then enable Humanize in the model menu.',
      humanizerAuto: 'Auto-recommended for {gb} GB RAM: {quant}',
      humanizerMemory: 'needs ≥{gb} GB RAM',
      humanizerSize: '{gb} GB',
      humanizerNotDownloaded: 'not downloaded · click to download',
      humanizerToggleFailed: 'Could not toggle Humanize: {error}',
      sessionCleanupLabel: 'Delete session and created files',
      sessionCleanupConfirm: 'Permanently delete session “{title}” and the {count} file(s) created in it:\n{files}\n\nThis cannot be undone. Continue?',
      sessionCleanupNoFiles: 'No files created by this session were found.',
      sessionCleanupFailed: 'Could not delete the session and files: {error}',
      sessionCleanupFailureLabel: 'Delete did not complete. Please try again.',
      sessionCleanupDone: 'Deleted the session and {count} created file(s).',
    })

    const MENU_CSS = [
      '.dsafe-menu-toggle{display:flex;align-items:center;gap:6px;box-sizing:border-box;width:100%;height:34px;padding:0 8px;border:0;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;font-weight:400;line-height:20px;text-align:start;cursor:pointer}',
      '.dsafe-menu-toggle:disabled{opacity:.5;cursor:default}',
      '.dsafe-menu-toggle:focus-visible{outline:none;background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsafe-menu-label{flex:1;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}',
      '.dsafe-menu-state{flex:none;color:var(--dsw-alias-label-tertiary)}',
      '.dsafe-menu-check{flex:none;width:14px;color:var(--dsw-alias-label-tertiary)}',
      '.dsafe-ondevice-pane{display:flex;flex-direction:column;gap:2px;padding:4px 0;min-width:0}',
    ].join('')

    function OnDeviceToggle(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => String(key)
      const [state, setState] = React.useState({ phase: 'loading', data: null })
      const load = React.useCallback(() => {
        let active = true
        fetch('/deepsafe/ondevice', { credentials: 'same-origin', headers: { accept: 'application/json' } })
          .then(async (response) => {
            if (!response.ok) throw new Error('HTTP ' + response.status)
            return await response.json()
          })
          .then((data) => { if (active) setState({ phase: 'ready', data }) })
          .catch(() => { if (active) setState({ phase: 'error', data: null }) })
        return () => { active = false }
      }, [])
      React.useEffect(() => load(), [load])
      function open() {
        load()
        if (props.openPane) props.openPane({ key: 'deepsafe-ondevice', title: t('toggleLabel') })
      }
      let value = t('toggleUnavailable')
      if (state.phase === 'loading') value = '…'
      else if (state.data) {
        if (state.data.enabled === true) {
          const selected = Array.isArray(state.data.models) ? state.data.models.find((m) => m.selected === true) : null
          value = selected ? selected.id.toUpperCase() : t('toggleOn')
        } else value = t('toggleOff')
      }
      return h(React.Fragment, null,
        h('style', null, MENU_CSS),
        h('button', {
          type: 'button',
          role: 'menuitem',
          className: 'dsafe-menu-toggle',
          'data-deepsafe-ondevice': state.data && state.data.enabled ? 'on' : 'off',
          'data-model-menu-pane': 'deepsafe-ondevice',
          'aria-label': t('toggleLabel') + '：' + value,
          disabled: props.locked === true || state.phase === 'loading',
          onClick: open,
        },
          h('span', { className: 'dsafe-menu-label' }, t('toggleLabel')),
          h('span', { className: 'dsafe-menu-state' }, value),
          h('span', { className: 'dsafe-menu-state', 'aria-hidden': 'true' }, '›')))
    }

    function OnDevicePane(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => String(key)
      const [state, setState] = React.useState({ phase: 'loading', data: null, error: null, pending: null })
      React.useEffect(() => {
        let active = true
        fetch('/deepsafe/ondevice', { credentials: 'same-origin', headers: { accept: 'application/json' } })
          .then(async (response) => { if (!response.ok) throw new Error('HTTP ' + response.status); return await response.json() })
          .then((data) => { if (active) setState({ phase: 'ready', data, error: null, pending: null }) })
          .catch((error) => { if (active) setState({ phase: 'error', data: null, error: String((error && error.message) || error), pending: null }) })
        return () => { active = false }
      }, [])
      async function post(payload) {
        const response = await fetch('/deepsafe/ondevice', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
        const data = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status))
        return data
      }
      function choose(model) {
        if (state.pending !== null) return
        setState((prev) => ({ ...prev, pending: model.id, error: null }))
        Promise.resolve()
          .then(async () => {
            let data = await post({ model: model.id })
            if (data.enabled !== true) data = await post({ enabled: true })
            setState({ phase: 'ready', data, error: null, pending: null })
            if (props.dismiss) props.dismiss()
          })
          .catch((error) => {
            setState((prev) => ({ ...prev, pending: null, error: String((error && error.message) || error) }))
          })
      }
      function turnOff() {
        if (state.pending !== null) return
        setState((prev) => ({ ...prev, pending: 'off', error: null }))
        post({ enabled: false })
          .then((data) => {
            setState({ phase: 'ready', data, error: null, pending: null })
            if (props.dismiss) props.dismiss()
          })
          .catch((error) => {
            setState((prev) => ({ ...prev, pending: null, error: String((error && error.message) || error) }))
          })
      }
      if (state.data === null) {
        return h('div', { className: 'dsafe-ondevice-pane' },
          h('p', { className: 'dsafe-muted' }, state.phase === 'error' ? t('toggleFailed', { error: state.error || '' }) : '…'))
      }
      const data = state.data
      const installed = Array.isArray(data.models) ? data.models.filter((m) => m.installed === true) : []
      const active = data.enabled === true
      return h('div', { className: 'dsafe-ondevice-pane' },
        h('p', { className: 'dsafe-muted dsafe-small' }, t('ondeviceMenuHint')),
        installed.length === 0
          ? h('p', { className: 'dsafe-muted dsafe-small' }, t('ondeviceNoInstalled'))
          : null,
        installed.map((m) => h('button', {
          key: m.id, type: 'button', role: 'menuitemradio',
          'aria-checked': active && m.selected === true,
          className: 'dsafe-menu-toggle',
          disabled: props.locked === true || state.pending !== null,
          onClick: () => choose(m),
        },
          h('span', { className: 'dsafe-menu-check', 'aria-hidden': 'true' }, active && m.selected === true ? '●' : '○'),
          h('span', { className: 'dsafe-menu-label' }, m.label),
          h('span', { className: 'dsafe-menu-state' }, t('ondeviceContext', { n: m.contextSize })))),
        h('button', {
          key: '__off', type: 'button', role: 'menuitemradio',
          'aria-checked': !active,
          className: 'dsafe-menu-toggle',
          disabled: props.locked === true || state.pending !== null,
          onClick: turnOff,
        },
          h('span', { className: 'dsafe-menu-check', 'aria-hidden': 'true' }, !active ? '●' : '○'),
          h('span', { className: 'dsafe-menu-label' }, t('toggleOff'))),
        state.error !== null
          ? h('p', { className: 'dsafe-error' }, t('toggleFailed', { error: state.error }))
          : null)
    }

    function HumanizerToggle(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => String(key)
      const [state, setState] = React.useState({ phase: 'loading', enabled: false, quantId: null })
      const [pending, setPending] = React.useState(false)
      React.useEffect(() => {
        let active = true
        fetch('/deepsafe/humanizer', { credentials: 'same-origin', headers: { accept: 'application/json' } })
          .then(async (response) => { if (!response.ok) throw new Error('HTTP ' + response.status); return await response.json() })
          .then((data) => { if (active) setState({ phase: 'ready', enabled: data.enabled === true, quantId: data.quantId ?? null }) })
          .catch(() => { if (active) setState({ phase: 'error', enabled: false, quantId: null }) })
        return () => { active = false }
      }, [])
      function toggle() {
        if (pending) return
        setPending(true)
        fetch('/deepsafe/humanizer', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ enabled: !state.enabled }),
        })
          .then(async (response) => {
            const data = await response.json().catch(() => ({}))
            if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status))
            setState({ phase: 'ready', enabled: data.enabled === true, quantId: data.quantId ?? null })
            if (props.dismiss) props.dismiss()
          })
          .catch((error) => {
            if (props.reportFailure) props.reportFailure(t('humanizerToggleFailed', { error: String((error && error.message) || error) }))
          })
          .finally(() => setPending(false))
      }
      const value = pending
        ? t('toggleBusy')
        : state.phase === 'error'
          ? t('toggleUnavailable')
          : (state.enabled ? t('toggleOn') : t('toggleOff'))
      return h(React.Fragment, null,
        h('style', null, MENU_CSS),
        h('button', {
          type: 'button', role: 'menuitem', className: 'dsafe-menu-toggle',
          'aria-label': t('humanizerLabel') + '：' + value,
          disabled: props.locked === true || pending || state.phase === 'loading',
          onClick: toggle,
        },
          h('span', { className: 'dsafe-menu-label' }, t('humanizerLabel')),
          h('span', { className: 'dsafe-menu-state' }, value)))
    }

    function HumanizerPicker(props) {
      const t = props.t
      const [state, setState] = React.useState({ phase: 'loading', data: null, error: null, pending: null })
      React.useEffect(() => {
        let active = true
        fetch('/deepsafe/humanizer', { credentials: 'same-origin', headers: { accept: 'application/json' } })
          .then(async (response) => { if (!response.ok) throw new Error('HTTP ' + response.status); return await response.json() })
          .then((data) => { if (active) setState({ phase: 'ready', data, error: null, pending: null }) })
          .catch((error) => { if (active) setState({ phase: 'error', data: null, error: String((error && error.message) || error), pending: null }) })
        return () => { active = false }
      }, [])
      function choose(q) {
        if (state.pending !== null) return
        setState((prev) => ({ ...prev, pending: q.id, error: null }))
        fetch('/deepsafe/humanizer', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(q.installed === true ? { quant: q.id } : { downloadQuant: q.id }),
        })
          .then(async (response) => {
            const data = await response.json().catch(() => ({}))
            if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status))
            setState({ phase: 'ready', data, error: null, pending: null })
          })
          .catch((error) => {
            setState((prev) => ({ ...prev, pending: null, error: String((error && error.message) || error) }))
          })
      }
      if (state.data === null) {
        return h('section', { className: 'dsafe-card' },
          h('h3', null, t('humanizerTitle')),
          h('p', { className: 'dsafe-muted' }, state.phase === 'error' ? state.error : t('loading')))
      }
      const data = state.data
      return h('section', { className: 'dsafe-card' },
        h('h3', null, t('humanizerTitle')),
        h('p', { className: 'dsafe-muted dsafe-small' }, t('humanizerHint')),
        h('p', { className: 'dsafe-muted dsafe-small' }, t('humanizerModelHint')),
        h('p', { className: 'dsafe-muted dsafe-small' }, t('humanizerAuto', { gb: data.totalMemGiB, quant: data.recommendedQuant })),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px' } },
          (data.quants || []).map((q) => h('button', {
            key: q.id, type: 'button', className: 'dsafe-btn',
            disabled: state.pending !== null || (q.selected === true && q.installed === true),
            onClick: () => choose(q),
          },
            q.label
            + (q.selected === true ? ' · ' + t('ondeviceInUse') : '')
            + (q.recommended === true ? ' · ' + t('ondeviceRecommended') : '')
            + ' · ' + t('humanizerSize', { gb: (q.bytes / 1024 ** 3).toFixed(1) })
            + ' · ' + t('humanizerMemory', { gb: q.minMemoryGiB })
            + (q.installed === true ? '' : ' · ' + t('humanizerNotDownloaded'))))),
        state.error !== null ? h('p', { className: 'dsafe-error' }, state.error) : null)
    }

    function OnDeviceModelPicker(props) {
      const t = props.t
      const [state, setState] = React.useState({ phase: 'loading', data: null, error: null, pending: null })
      React.useEffect(() => {
        let active = true
        fetch('/deepsafe/ondevice', { credentials: 'same-origin', headers: { accept: 'application/json' } })
          .then(async (response) => { if (!response.ok) throw new Error('HTTP ' + response.status); return await response.json() })
          .then((data) => { if (active) setState({ phase: 'ready', data, error: null, pending: null }) })
          .catch((error) => { if (active) setState({ phase: 'error', data: null, error: String((error && error.message) || error), pending: null }) })
        return () => { active = false }
      }, [])
      function choose(model) {
        if (state.pending !== null) return
        setState((prev) => ({ ...prev, pending: model.id, error: null }))
        fetch('/deepsafe/ondevice', {
          method: 'POST', credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(model.installed === true ? { model: model.id } : { downloadModel: model.id }),
        })
          .then(async (response) => {
            const data = await response.json().catch(() => ({}))
            if (!response.ok) throw new Error(data.error || ('HTTP ' + response.status))
            setState({ phase: 'ready', data, error: null, pending: null })
          })
          .catch((error) => {
            setState((prev) => ({ ...prev, pending: null, error: String((error && error.message) || error) }))
          })
      }
      if (state.data === null) {
        return h('section', { className: 'dsafe-card' },
          h('h3', null, t('ondeviceTitle')),
          h('p', { className: 'dsafe-muted' }, state.phase === 'error' ? t('ondeviceModelFailed', { error: state.error }) : t('loading')))
      }
      const data = state.data
      return h('section', { className: 'dsafe-card' },
        h('h3', null, t('ondeviceTitle')),
        h('p', { className: 'dsafe-muted dsafe-small' }, t('ondeviceHint')),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px' } },
          data.models.map((m) => h('button', {
            key: m.id, type: 'button', className: 'dsafe-btn',
            disabled: state.pending !== null || (m.selected === true && m.installed === true),
            title: m.installed === true ? undefined : t('ondeviceDownload'),
            onClick: () => choose(m),
          },
            m.label
            + (m.selected === true ? ' · ' + t('ondeviceInUse') : '')
            + (m.recommended === true ? ' · ' + t('ondeviceRecommended') : '')
            + ' · ' + (m.installed === true ? '' : t('ondeviceNotInstalled') + ' · ' + t('ondeviceDownload') + ' · ')
            + t('ondeviceContext', { n: m.contextSize })))),
        data.mmprojInstalled === true && data.selectedModel === 'e2b'
          ? h('p', { className: 'dsafe-muted dsafe-small' }, t('ondeviceMultimodalOn'))
          : null,
        state.error !== null ? h('p', { className: 'dsafe-error' }, t('ondeviceModelFailed', { error: state.error })) : null)
    }

    const MODE_KEYS = {
      local: 'mode_local',
      docker: 'mode_docker',
      'ssh-safe': 'mode_sshSafe',
      'ssh-full': 'mode_sshFull',
    }
    const GPU_KEYS = { auto: 'gpuAuto', on: 'gpuOn', off: 'gpuOff' }

    const CSS = [
      '.dsafe-root{display:flex;flex-direction:column;gap:18px;max-width:820px;color:var(--dsw-alias-label-primary);font-size:14px;line-height:22px}',
      '.dsafe-root h2{margin:0;font-size:20px;line-height:28px;font-weight:600}',
      '.dsafe-root h3{margin:0 0 8px;font-size:14px;line-height:22px;font-weight:600}',
      '.dsafe-root p{margin:0}',
      '.dsafe-muted{color:var(--dsw-alias-label-secondary)}',
      '.dsafe-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}',
      '.dsafe-card{border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);border-radius:10px;padding:14px 16px;display:flex;flex-direction:column;gap:8px;min-width:0}',
      '.dsafe-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr));gap:12px}',
      '.dsafe-status-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap}',
      '.dsafe-small{font-size:12px;line-height:18px}',
      '.dsafe-rows{display:flex;flex-direction:column;gap:4px}',
      '.dsafe-kv{display:grid;grid-template-columns:150px minmax(0,1fr);gap:4px 12px}',
      '.dsafe-k{color:var(--dsw-alias-label-secondary)}',
      '.dsafe-v{overflow-wrap:anywhere}',
      '.dsafe-btn{align-self:flex-start;flex:none;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);border-radius:8px;padding:4px 10px;font-size:12px;line-height:18px;cursor:pointer;font-family:inherit}',
      '.dsafe-btn:hover{background:var(--dsw-alias-bg-layer-2)}',
      '.dsafe-btn:disabled{opacity:.55;cursor:default}',
      '.dsafe-btn:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:1px}',
      '.dsafe-list{margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px}',
      '.dsafe-error{color:var(--dsw-alias-state-error-primary)}',
      '.dsafe-tool-name{font-weight:600;overflow-wrap:anywhere}',
      '@media(max-width:520px){.dsafe-head{flex-wrap:wrap}.dsafe-kv{grid-template-columns:1fr}.dsafe-k{padding-top:4px}}',
    ].join('')

    function useStatus() {
      const [snapshot, setSnapshot] = React.useState({ phase: 'loading', data: null, error: null, at: null })
      const [nonce, setNonce] = React.useState(0)
      React.useEffect(() => {
        let active = true
        setSnapshot(previous => ({ phase: 'loading', data: previous.data, error: null, at: previous.at }))
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        const timer = setTimeout(() => { if (controller) controller.abort() }, 10000)
        fetch('/deepsafe/status', {
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
          signal: controller ? controller.signal : undefined,
        })
          .then(async (response) => {
            if (!response.ok) {
              let detail = ''
              try {
                const body = await response.json()
                detail = body && typeof body.error === 'string' ? body.error : ''
              } catch {}
              const error = new Error(detail || ('HTTP ' + response.status))
              error.httpStatus = response.status
              throw error
            }
            return await response.json()
          })
          .then((data) => { if (active) setSnapshot({ phase: 'ready', data, error: null, at: Date.now() }) })
          .catch((error) => {
            if (!active) return
            const status = error && error.httpStatus
            const code = status === 401 || status === 403
              ? 'auth'
              : status === 404
                ? 'missing'
                : (error && error.name === 'AbortError' ? 'timeout' : 'other')
            setSnapshot(previous => ({
              phase: 'error',
              data: previous.data,
              error: { code, message: String((error && error.message) || error) },
              at: previous.at,
            }))
          })
          .finally(() => clearTimeout(timer))
        return () => { active = false; clearTimeout(timer); if (controller) controller.abort() }
      }, [nonce])
      return [snapshot, React.useCallback(() => setNonce(n => n + 1), [])]
    }

    function formatTime(at) {
      try {
        return new Date(at).toLocaleTimeString(undefined, { hour12: false })
      } catch {
        return ''
      }
    }

    function Line(props) {
      return h('div', { className: 'dsafe-kv' },
        h('span', { className: 'dsafe-k' }, props.label),
        h('span', { className: 'dsafe-v' }, props.children))
    }

    function DeepSafeSection(props) {
      const t = typeof props.t === 'function' ? props.t : (key) => String(key)
      const [state, reload] = useStatus()
      const { phase, data, error } = state
      const errorText = error === null || error === undefined
        ? ''
        : error.code === 'auth'
          ? t('errorAuth')
          : error.code === 'missing'
            ? t('errorMissing')
            : error.code === 'timeout'
              ? t('errorTimeout')
              : t('failed', { error: error.message || '' })

      function componentLabel(entry) {
        if (!entry) return t('compMissing')
        if (entry.enabled) return t('compOn')
        return entry.installed ? t('compInstalled') : t('compMissing')
      }

      let statusBody = null
      if (data) {
        const dockerText = data.docker && data.docker.installed
          ? (data.docker.running ? t('dockerOk') : t('dockerStopped'))
          : t('dockerMissing')
        const sshText = data.ssh && data.ssh.active
          ? t('sshActive', { root: data.ssh.root || '—' })
          : t('sshIdle', { host: (data.ssh && data.ssh.host) || '—' })
        statusBody = h('div', { className: 'dsafe-rows' },
          h(Line, { label: t('mode') }, t(MODE_KEYS[data.mode] || 'mode_local')),
          h(Line, { label: t('docker') }, dockerText),
          h(Line, { label: t('network') }, data.network === null ? '—' : (data.network ? t('on') : t('off'))),
          h(Line, { label: t('gpuMode') }, data.gpu === 'auto' || data.gpu === 'on' || data.gpu === 'off' ? t(GPU_KEYS[data.gpu]) : '—'),
          h(Line, { label: t('escalation') }, data.allowEscalation ? t('yes') : t('no')),
          h(Line, { label: t('sshHost') }, sshText),
          h(Line, { label: t('components') },
            data.components === null
              ? '—'
              : t('linux') + ': ' + componentLabel(data.components.linux) + ' · '
                + t('windowsVm') + ': ' + componentLabel(data.components.windowsVm)))
      }

      const tools = [
        { key: 'organize', title: t('organizeTitle'), desc: t('organizeDesc') },
        { key: 'scan', title: t('scanTitle'), desc: t('scanDesc') },
        { key: 'sandbox', title: t('sandboxTitle'), desc: t('sandboxDesc') },
      ]

      return h('div', { className: 'dsafe-root' },
        h('style', null, CSS),
        h('header', { className: 'dsafe-head' },
          h('div', null,
            h('h2', null, t('title')),
            h('p', { className: 'dsafe-muted' }, t('subtitle'))),
          h('button', { type: 'button', className: 'dsafe-btn', disabled: phase === 'loading', onClick: reload },
            phase === 'loading' ? t('refreshing') : t('refresh'))),
        h('section', {
          className: 'dsafe-card',
          'aria-busy': phase === 'loading',
          'aria-live': 'polite',
          role: 'status',
        },
          h('div', { className: 'dsafe-status-head' },
            h('h3', null, t('statusTitle')),
            phase === 'ready' && state.at !== null
              ? h('span', { className: 'dsafe-muted dsafe-small' }, t('updatedAt', { time: formatTime(state.at) }))
              : null),
          phase === 'loading' && data === null ? h('p', { className: 'dsafe-muted' }, t('loading')) : null,
          phase === 'error' ? h('p', { className: 'dsafe-error', role: 'alert' }, errorText) : null,
          phase === 'error' && data !== null ? h('p', { className: 'dsafe-error' }, t('staleData')) : null,
          statusBody),
        h(OnDeviceModelPicker, { t }),
        h(HumanizerPicker, { t }),
        h('section', null,
          h('h3', null, t('toolsTitle')),
          h('p', { className: 'dsafe-muted', style: { marginBottom: '10px' } }, t('toolsHint')),
          h('div', { className: 'dsafe-grid' },
            tools.map(tool => h('div', { key: tool.key, className: 'dsafe-card' },
              h('div', { className: 'dsafe-tool-name' }, tool.title),
              h('p', { className: 'dsafe-muted' }, tool.desc))))),
        h('section', { className: 'dsafe-card' },
          h('h3', null, t('usageTitle')),
          h('ul', { className: 'dsafe-list dsafe-muted' },
            h('li', null, t('usage1')),
            h('li', null, t('usage2')),
            h('li', null, t('usage3')))),
        h('section', { className: 'dsafe-card' },
          h('h3', null, t('notesTitle')),
          h('ul', { className: 'dsafe-list dsafe-muted' },
            h('li', null, t('note1')),
            h('li', null, t('note2')),
            h('li', null, t('note3')))))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'deepsafe-harness: locale')
        const t = ctx.locale.bind(NS)
        const requestSessionCleanup = async (sessionId, displayTitle) => {
          const previewResponse = await fetch('/deepsafe/session-cleanup', {
            method: 'POST', credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, action: 'preview' }),
          })
          const preview = await previewResponse.json().catch(() => ({}))
          if (!previewResponse.ok) throw new Error(preview.error || ('HTTP ' + previewResponse.status))
          const files = Array.isArray(preview.files) ? preview.files : []
          const listed = files.slice(0, 8).join('\n') + (files.length > 8 ? '\n…' : '')
          const confirmed = window.confirm(t('sessionCleanupConfirm', {
            title: displayTitle || sessionId,
            count: files.length,
            files: files.length > 0 ? listed : t('sessionCleanupNoFiles'),
          }))
          if (!confirmed) return
          const deletedResponse = await fetch('/deepsafe/session-cleanup', {
            method: 'POST', credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, action: 'delete' }),
          })
          const result = await deletedResponse.json().catch(() => ({}))
          if (!deletedResponse.ok) throw new Error(t('sessionCleanupFailed', { error: result.error || ('HTTP ' + deletedResponse.status) }))
          if (typeof window.alert === 'function') window.alert(t('sessionCleanupDone', { count: result.fileCount === undefined ? files.length : result.fileCount }))
          window.location.reload()
        }
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'deepsafe',
          order: 80,
          label: () => t('nav'),
          locale: NS,
        }, DeepSafeSection))
        ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
          name: 'conversation.input.model.options',
          id: 'deepsafe-ondevice',
          order: 40,
          label: () => t('toggleLabel'),
          locale: NS,
        }, OnDeviceToggle))
        ctx.slots.inject('conversation.input.model.pane', () => ctx.slots.register({
          name: 'conversation.input.model.pane',
          key: 'deepsafe-ondevice',
          locale: NS,
        }, OnDevicePane))
        ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
          name: 'conversation.input.model.options',
          id: 'deepsafe-humanizer',
          order: 41,
          label: () => t('humanizerLabel'),
          locale: NS,
        }, HumanizerToggle))
        // 端云协作/端云协作子智能体是内部 preset，只由上面的模型菜单开关控制；
        // 不把它们暴露在「Agent 预设」选择器里（那里不是开关该出现的位置）。
        if (typeof ctx.inject === 'function') {
          ctx.inject(['remote', 'remote.agentPresets'], (scope) => {
            const ns = scope.remote && scope.remote.agentPresets
            if (!ns || typeof ns.list !== 'function' || ns.list.__deepsafeFiltered === true) return
            const original = ns.list
            const filtered = async (...args) => {
              const result = await original.apply(ns, args)
              if (result && result.ok === true && result.value && Array.isArray(result.value.presets)) {
                return {
                  ...result,
                  value: {
                    ...result.value,
                    presets: result.value.presets.filter(
                      (preset) => preset && preset.id !== 'ondevice' && preset.id !== 'ondevice-worker',
                    ),
                  },
                }
              }
              return result
            }
            filtered.__deepsafeFiltered = true
            ns.list = filtered
          })
        }
        if (typeof ctx.inject === 'function') {
          ctx.inject(['contextMenus'], (scope) => {
            const menus = scope.contextMenus
            if (menus === undefined || typeof menus.register !== 'function') return
            scope.effect(() => menus.register({
              id: 'deepsafe-delete-session',
              target: 'session',
              order: 700,
              resolve: (target) => [{
                id: 'deepsafe-delete-session',
                label: t('sessionCleanupLabel'),
                danger: true,
                separatorBefore: true,
                failureLabel: t('sessionCleanupFailureLabel'),
                run: () => requestSessionCleanup(target.sessionId, target.displayTitle),
              }],
            }), 'deepsafe-harness: session cleanup context menu')
          })
        }

      },
    }
  },
})
