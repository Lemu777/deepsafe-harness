# Windows 虚拟机 + 混合 Computer Use 架构设计

目标：在 macOS Apple Silicon 上由 deepsafe-harness 管理一台 Windows 11 ARM64 虚拟机，在虚拟机内完成鼠标/键盘操作与软件测试自动化。路线：**混合模式**——确定性的 UI 自动化优先，视觉 computer-use 作为探索与失败兜底。

状态：架构设计稿，未实现。当前 Linux 开发沙箱无法验证 HVF/Windows VM，实机验收必须在目标 Mac 上完成。

## 1. 边界与硬约束

- **宿主**：macOS Apple Silicon。QEMU 通过 Hypervisor Framework（`-accel hvf`）虚拟化 ARM64；只能运行 Windows 11 ARM64，不能原生运行 x64 Windows。x64 软件在 ARM Windows 上靠系统模拟运行，驱动、内核、反作弊、部分旧软件不可测。
- **镜像与授权**：Windows 11 ARM64 镜像与许可证由用户提供；插件不自动下载或激活 Windows。需要 UEFI 固件（edk2-aarch64）、virtio-win ARM64 驱动、TPM 2.0 模拟（swtpm，Windows 11 要求）。
- **安全定位**：VM 是测试隔离环境，不是绝对安全边界。默认不挂载宿主文件系统、不共享宿主剪贴板、不开放宿主端口；产物只通过显式上传/下载进出项目目录。
- **不做什么**：不做嵌套虚拟化；不在 Apple Silicon 上跑 TCG x64 Windows；不自动安装 Windows；不让模型直接访问 QMP 配置或宿主绝对路径；不把整个 dsh 文件工具重定向到 Windows（保持现有执行模式语义）。

## 2. 总体架构

```
dsh 模型（可看截图 / 读工具文本）
        │  windows_vm 工具（start / restore / screenshot / click / type / key / exec / upload / download / ui_tree）
        ▼
index.js 注册 + 现有 tools.guard（产物/上传/下载路径仍限项目内相对路径）
        ▼
lib/vm/manager.js  VM 注册表、per-project 实例、overlay、清理
   ├── lib/vm/qemu.js     QEMU 进程、qemu-img overlay、QMP 客户端、生命周期
   ├── lib/vm/screen.js   QMP screendump（PPM）→ PNG，写入项目 .deepsafe/vm/
   ├── lib/vm/input.js    坐标映射、usb-tablet 绝对移动、按键 qcode、文本输入
   └── lib/vm/guest.js    宿主 → guest 控制通道（OpenSSH over hostfwd）
        ▼
Windows 11 ARM64 VM
   ├── OpenSSH Server（内置可选功能，密钥登录，127.0.0.1 hostfwd）
   ├── PowerShell / UIA helper（System.Windows.Automation，无额外安装）
   ├── 用户测试栈（WinAppDriver / FlaUI / Playwright 等，按需预装或上传）
   └── 桌面会话（自动登录、固定分辨率、100% 缩放、禁锁屏/睡眠/自动更新重启）
```

**关键决策：VM 不是新的 dsh 执行模式。** 现有 `local` / `docker` / `ssh-safe` / `ssh-full` 决定 dsh 文件与命令工具在哪里跑；VM 只是被操作的外部测试目标。这样宿主的严格相对路径护栏保持不变，VM 也不能越过插件直接写宿主文件。

## 3. 宿主侧设计（macOS Apple Silicon）

### 3.1 虚拟机与镜像

- 运行时直接用 QEMU，不驱动 UTM/Parallels GUI：QMP 可脚本化、开源、无商业 API 依赖。可用 UTM 做一次性黄金镜像制作，再把磁盘/固件变量/TPM 状态纳入本插件管理。
- 黄金镜像 triplet 放在 `${DSH_HOME:-~/.dsh}/deepsafe/vm/windows11-arm64/`：
  - `base.qcow2`：系统盘，装好 virtio-win 驱动、OpenSSH Server、专用公钥、自动登录、关闭 BitLocker/锁屏/睡眠/自动更新重启、固定分辨率与 100% 缩放。基础镜像只读。
  - `efivars.fd`：UEFI 变量模板。
  - `tpm/`：swtpm 初始状态（关闭 BitLocker，避免 TPM 绑定导致恢复后异常）。
- 每次测试运行创建独立 overlay：`qemu-img create -f qcow2 -F qcow2 -b base.qcow2 run.qcow2`，并复制 `efivars.fd` 与 TPM 状态。`restore` 的 MVP 实现 = 停止 VM、重建干净 overlay、冷启动；后续优化可加 QMP 内部快照/`loadvm` 热恢复。
- 运行目录：`${DSH_HOME}/deepsafe/vm/runs/<project-hash>/<run-id>/`，内含 overlay、QMP unix socket、SSH 密钥/known_hosts、日志、锁文件。插件卸载时 `stopAll()` 停进程并清理 socket；overlay 是否保留由配置决定。

### 3.2 QEMU 参数要点（aarch64）

- `-machine virt -accel hvf -cpu host`，内存默认 8G、4 vCPU（Windows 11 最低 4G/2 核，建议 8G）。
- UEFI：`edk2-aarch64-code.fd` + 每运行复制的 `efivars.fd`；TPM 2.0 使用 `swtpm`（`-chardev socket` + `-tpmdev emulator` + `-device tpm-tis-device`）。
- 显示：Windows UEFI GOP 需要线性 framebuffer，用 `ramfb`；`virtio-gpu-pci` 与 Windows UEFI GOP 不兼容（QEMU 文档明确说明）。无 GUI：`-display none`；截图走 QMP `screendump`。**需在目标机验证 `ramfb + -display none` 下 screendump 输出**；若不可用，回退到仅监听 `127.0.0.1` 的 VNC 抓帧。
- 输入：`qemu-xhci` + `usb-kbd` + `usb-tablet`。`usb-tablet` 提供绝对坐标，鼠标移动用 QMP `input-send-event`（abs/btn/rel），特殊键用 `send-key`（qcode）。
- 网络：默认 `-netdev user,id=net0,restrict=on,hostfwd=tcp:127.0.0.1:<随机端口>-:22`。`restrict=on` 阻断 guest 访问宿主与外部网络，但显式 hostfwd 仍可用，因此 SSH 控制通道不暴露到局域网、虚拟机也无外网。需要完整联网测试时配置 `vm.network: on`（`restrict=off`），仍只把 SSH 端口转发到 127.0.0.1。
- QMP：`-qmp unix:<runDir>/qmp.sock,server=on,wait=off`，不监听 TCP；socket 权限 0600。
- 磁盘/网卡使用 virtio，驱动预装在黄金镜像。GPU 不做直通（macOS 虚拟化不支持 Windows 图形加速），测试以软件渲染为主。

### 3.3 控制通道：guest OpenSSH

- 不在 MVP 依赖 QEMU Guest Agent：Windows ARM64 的 qemu-ga 分发与 virtio-serial 依赖不确定；Windows 11 自带 OpenSSH Server，ARM64 原生可用，且支持 exec/scp/sftp。
- 首次做黄金镜像时生成专用 ed25519 密钥对到 `${DSH_HOME}/deepsafe/vm/keys/`，把公钥写入 guest 的 `authorized_keys`；禁用密码登录。guest 的 SSH host key 指纹在镜像制作完成后固化到配置/known_hosts，避免 `StrictHostKeyChecking=no`。
- 宿主用系统 `ssh`/`scp`（macOS 自带）连 `127.0.0.1:<hostfwd端口>`，命令带 `BatchMode=yes`、超时、连接复用（ControlMaster）可选。若后续确认 qemu-ga 可用，可在 `lib/vm/guest.js` 增加 `qga` 适配器，不改上层。
- 文本输入不走逐字符 QMP 映射：`type` 优先在 guest 内用 PowerShell + Win32 `SendInput`（Unicode）或 UIA `ValuePattern.SetValue`，避免键盘布局/Unicode 问题；快捷键、功能键走 QMP `send-key`。

### 3.4 截图与坐标

- `screendump` 产出 PPM；`lib/vm/screen.js` 用 Node 内置 `zlib` 转 PNG（不引入图像依赖）。PNG 存到项目内 `.deepsafe/vm/screens/<run-id>/<seq>.png`，工具返回项目相对路径，模型用现有 `read_image` 查看。
- 坐标一律使用 guest 屏幕物理像素 `[0, width) × [0, height)`。`input.js` 负责映射到 usb-tablet 绝对轴（0..32767），并校验越界。黄金镜像固定分辨率、单显示器、100% 缩放；启动后第一次截图校验尺寸，不符时直接报错并提示修正镜像设置，不做静默缩放。
- `input.js` 的坐标/按键映射是纯函数，可用单测覆盖。

## 4. 混合自动化路线

### 4.1 确定性优先

- 在 guest 内安装或上传测试栈：PowerShell + .NET `System.Windows.Automation`（UIA）作为内置基础；需要时使用 WinAppDriver / FlaUI / AutoIt；Web 测试用 Playwright/Puppeteer（在 guest 内跑，不依赖宿主）。
- 插件提供 `windows_vm action=exec` 在 guest 内执行测试命令，返回退出码、stdout/stderr、耗时；测试脚本与报告通过 `upload`/`download` 在项目 `.deepsafe/vm/runs/` 与 guest `C:\deepsafe\` 之间传输。
- 提供 `windows_vm action=ui_tree`：上传插件自带的 PowerShell UIA helper，返回扁平化的控件树 JSON（name / controlType / automationId / boundingRect / enabled / patterns）。模型可据此按控件名或坐标操作，比纯视觉更稳定，也支持无视觉能力的模型。
- 断言优先用进程退出码、报告文件、UIA 属性；只有非标准控件/探索场景才用截图视觉判断。

### 4.2 视觉 computer-use 兜底

- 不内置模型循环。dsh 模型按工具原语自行闭环：`screenshot` → `read_image`（需要视觉模型）或 `ui_tree` → `click`/`type`/`key` → 再截图验证。
- 每个动作有明确超时与错误；连续失败时截图+日志作为失败产物，不无限重试。
- 视觉定位不引入坐标缩放、多屏、高 DPI 的隐式假设；全部以固定分辨率像素为准。

### 4.3 测试编排生命周期

```
start/restore(clean)
  → upload 测试脚本/输入到 C:\deepsafe\
  → exec 运行确定性测试（失败则截图 + 收集日志）
  → 必要时 screenshot + ui_tree + 视觉兜底操作
  → download 报告/截图到项目 .deepsafe/vm/runs/<run-id>/
  → stop 或 restore 供下一条用例
```

插件不内置特定测试框架；测试命令、报告路径由调用方/项目脚本决定。后续可加 `run_test` 快捷动作，但 MVP 用原语组合即可。

## 5. 插件集成与安全护栏

- 新增工具 `windows_vm`（`host: 'independent'`），动作：
  - 生命周期：`status` / `start` / `stop` / `snapshot` / `restore`
  - 屏幕与输入：`screenshot` / `move` / `click` / `drag` / `scroll` / `key` / `type`
  - guest：`exec` / `ui_tree` / `upload` / `download`
- 配置挂在 `deepsafe` 的 `vm` 字段，默认 `enabled: false`（没有镜像/QEMU 的机器不启用）：
  - `provider: qemu`、`qemuPath`（默认 `qemu-system-aarch64`，可指向 Homebrew 安装路径）、`image`/`efivars`/`tpm` 路径（宿主绝对路径，只存在于 profile 配置，不暴露给模型）
  - `cpus`、`memoryMb`、`resolution`（如 `1280x800`）、`network: off|on`、`sshKey`、`bootTimeoutMs`、`actionTimeoutMs`、`artifactDir`（项目内相对路径，默认 `.deepsafe/vm`）
- 现有 `lib/guard.js` 的 `checkToolCall` 增加 `windows_vm` 分支：`upload.localPath`、`download.localPath`、`artifactDir` 全部用 `resolveStrict` 校验必须在项目内且为相对路径；工具不接受任意宿主绝对路径。截图/报告只写入项目内 `.deepsafe/vm/`，组织整理器默认跳过隐藏目录 `.deepsafe/`，不会把产物混入分类目录。
- guest 侧：`upload`/`download` 默认限制在 `C:\deepsafe\` 下，防止误覆盖 Windows 系统文件；`exec` 在 VM 内可执行任意命令（VM 是一次性测试环境），但绝不执行宿主命令。
- 并发：按项目根目录 key 管理 VM，同一项目默认同时只允许 1 台；不同项目用独立 runDir、随机 hostfwd 端口、独立 QMP socket。插件卸载时停止所有 VM、删除 socket 与锁文件。
- 失败即关闭：QEMU 不存在、架构不匹配（非 arm64 host）、镜像缺失、swtpm 缺失、SSH 启动超时、截图像素不符，都返回明确错误，不静默降级到本机操作。

## 6. 代码落点（实施时）

```
lib/vm/qmp.js       Unix socket 上的 QMP 行协议（connect / command / event，超时与断开处理）
lib/vm/qemu.js      QEMU argv 构造（纯函数）、进程启动/停止、overlay 创建、状态探测
lib/vm/guest.js     ssh/scp 封装、known_hosts/密钥、guest 路径校验、exec/upload/download
lib/vm/screen.js    PPM 解析与 PNG 编码（node:zlib）
lib/vm/input.js     坐标→usb-tablet 映射、qcode 表、点击/拖拽/滚动/按键原语
lib/vm/manager.js   VM 注册表、生命周期、快照/恢复、清理、状态汇总
tests/vm-*.test.js  mock QMP 服务端、argv 纯函数、坐标映射、PPM→PNG、护栏路径
index.js            实例化 manager、注册 windows_vm 工具、状态/清理钩子
cordis.patch.yml    deepsafe.config.vm 默认配置
```

不新增 npm 运行时依赖：QMP/SSH 走 Node 标准库 + 系统 `ssh`/`scp`，图像编码用 `node:zlib`。

## 7. 分阶段交付与验收

- **Phase 0 黄金镜像准备（人工/一次性）**：制作 Windows 11 ARM64 镜像，安装 virtio-win ARM64 驱动、OpenSSH Server、公钥、自动登录、固定分辨率/100% 缩放、关闭锁屏/睡眠/更新重启/BitLocker；安装 swtpm；确认 `qemu-system-aarch64` 来自 Homebrew 可用。
- **Phase 1 控制面（纯单测可验证）**：QMP 协议、QEMU argv、overlay 管理、PPM→PNG、坐标映射、按键映射、路径护栏；用 mock Unix socket 做单测。
- **Phase 2 工具闭环（需目标 Mac 实机验收）**：启动/停止/恢复、截图尺寸校验、鼠标点击、键盘输入、文本输入、SSH exec、upload/download、清理。
  - 验收 1：启动 Windows VM，等待 SSH 就绪，截图成功且尺寸与配置一致。
  - 验收 2：打开记事本，点击输入区，输入中英文文本，截图/`ui_tree` 断言。
  - 验收 3：`exec` 运行一条测试命令并下载报告到项目 `.deepsafe/vm/runs/`。
  - 验收 4：`restore` 后回到干净桌面，旧文件不存在。
  - 验收 5：`network: off` 时 guest 不能访问外网；开启后可访问。
- **Phase 3 混合自动化增强**：UIA helper 完善、失败自动截图/日志收集、可选 `run_test` 快捷动作；若 qemu-ga 在 Windows ARM64 验证可用，再增加 QGA adapter。

## 8. 风险与待实机确认项

1. `ramfb + -display none` 下 QMP `screendump` 是否稳定产出画面；否则回退 loopback VNC 抓帧。
2. Windows 11 ARM64 安装/激活与 virtio-win ARM64 驱动组合；镜像一旦做好应固化，不依赖在线更新。
3. 目标 Mac 上 QEMU HVF 性能与启动时间（冷启动慢，依赖 overlay 重建而非热恢复时测试编排需接受启动开销）。
4. guest OpenSSH 在自动登录桌面会话下的 UIA/桌面交互权限（服务会话 vs 用户桌面会话）；UIA helper 需在交互式用户会话中运行，可能需要计划任务或登录自启动，需实机验证。
5. 视觉模型是否可用决定纯视觉兜底是否成立；无视觉模型时只能走 `ui_tree`/UIA/OCR。
6. VM 逃逸与不可信软件：默认隔离网络、无宿主共享；高风险样本建议在独立 macOS 用户/独立网络下运行。

## 参考

- QEMU QMP `input-send-event` / `send-key` / `screendump`：<https://www.qemu.org/docs/master/interop/qemu-qmp-ref.html>
- QEMU 加速器（macOS HVF、Windows WHPX、Linux KVM）：<https://www.qemu.org/docs/master/system/introduction.html>
- QEMU Windows ARM64 virt 机器与 ramfb 说明：<https://qemu.readthedocs.io/en/v11.0.0/system/whpx.html>
- virtio-win Windows 11 ARM64 on QEMU：<https://virtio-win.github.io/Knowledge-Base/Windows-arm64-vm-using-qemu>
- QEMU user-mode networking（`restrict=on` / `hostfwd`）：<https://wiki.qemu.org/Documentation/Networking>
