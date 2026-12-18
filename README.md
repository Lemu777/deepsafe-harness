# DeepSafe Harness

> 更新日志：[CHANGELOG.md](CHANGELOG.md)

基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）的**组合包（bundle）插件**，不 fork、不改 dsh 核心，复用其现有子系统实现。**兼容 macOS / Linux / Windows**（宿主端跨平台；SSH 安全模式路径护栏同时适配 POSIX 与 Windows 远端）。

- **跨平台一键安装（两种模式）**：`install.sh` / `install.ps1` / `install.cmd` 调用同一个 Node 安装器（要求系统已有 Node.js ≥ 22）：`--mode bundled` 一键把 dsh 运行时 + 插件 + 启动器装进系统应用数据目录（不写工作/生活目录、不写全局 `node_modules`）；`--mode plugin` 复用已有 dsh，只复制插件并注册到现有 profile。所有自有状态（`DSH_HOME`、报告、撤销栈、缓存、日志）默认落应用数据目录：macOS `~/Library/Application Support/DeepSafeHarness`、Windows `%LOCALAPPDATA%\DeepSafeHarness`、Linux `$XDG_DATA_HOME/deepsafe-harness`（或 `~/.local/share/deepsafe-harness`）。
- **明确找到所有杂乱文件（只读扫描）**：新工具 `scan_clutter` 默认只读扫描 Desktop / Downloads / Documents（递归）与 home 顶层文件，按规则解释每个文件为何杂乱（根层散落、安装包、临时残留、陈旧下载、长期未动、超大文件、重复内容），报告与清单写入应用数据目录 `reports/`，**绝不在被扫描目录创建或修改任何东西**；确认整理再用 `organize_files` 移动并可撤销。
- **严格文件边界**：所有文件类工具只允许传入**项目内相对路径**；绝对路径、`~`、`..`、NUL、盘符、符号链接逃逸一律拒绝（`DEEPSAFE_PATH_DENIED`）。护栏挂在 `ctx.tools.guard`——最终否决层，任何审批都无法绕过。
- **项目制管理**：边界 = 当前会话的项目工作区（`ctx.sandboxPolicy.resolve({session}).workspaceRoot`）。复用 dsh 的工作目录/会话机制与官方桌面端的项目管理，切换项目即切换边界。
- **自动分门别类**：新工具 `organize_files`（`plan` / `apply` / `undo`），按 12 个英文类目目录（`Images` / `Documents` / `Spreadsheets` / `Presentations` / `Audio` / `Video` / `Archives` / `Code` / `Installers` / `Fonts` / `Data` / `Other`）整理项目目录第一层文件；目标已存在时支持 `conflict: rename|skip|fail`（默认自动改名 `name (1).ext`，`skip` 跳过冲突，`fail` 预检后整批拒绝、不移动任何文件）；撤销栈落盘在 `$DSH_HOME/deepsafe/organize-undo.json`；不碰隐藏文件与子目录。
- **四种执行模式**：
  - `local`：沿用 dsh 本机隔离（macOS Seatbelt / Linux bwrap·Landlock / Windows ACL），并把 `danger-full-access` 强制降回 `workspace-write`（可用 `allowEscalation: true` 放开）。
  - `docker`：Linux Docker 沙箱（macOS/Windows 使用 Docker Desktop 的 Linux containers 模式），只把**当前项目目录**挂载进容器，容器内看不到宿主项目外的文件；命令经 `docker exec -i -w <workdir> <cid> bash -c <command>` 执行。macOS/Linux 下按宿主同路径挂载；Windows 下因盘符冒号与 Docker 语法冲突，改用 `--mount type=bind,source=<宿主项目路径>,target=/workspace[,readonly]`，容器内工作目录映射为 `/workspace/...`。
  - `ssh-safe`（SSH 安全模式）：**所有文件工具与命令工具都在 SSH 主机上执行**；远端工作目录固定在隔离区（默认 `~/deepsafe-quarantine`），文件工具参数护栏只放行隔离区内相对路径，写入另由 dsh 远端 sandbox 策略（`workspace-write` 映射到远端 cwd）兜底。
  - `ssh-full`（SSH 完全模式）：**所有文件工具与命令工具都在 SSH 主机上执行**，授予该 SSH 机器完全访问权限（`danger-full-access`，默认工作目录为远端 home），文件护栏放行绝对路径。
- **SSH 复用 dsh 原生执行主机**：由 `dsh-exec-host` + `dsh-exec-host-ssh` + `dsh-tool-exec-host`（`style: switch`、`allowHostSwitch: false`）三件套路由，`read`/`write`/`edit`/`glob`/`grep`/`apply_patch`/`bash` 以及 `organize_files` 全部在远端执行，不另造 SSH 文件系统。
- **Linux 沙箱默认完整联网，可主动关闭**：
  - 默认走 Docker bridge（**不加** `--network`），容器内可正常 `curl` / `pip` / `npm` 访问网络。
  - 关闭方式：配置 `network: false`，或让模型执行 `deepsafe_sandbox action=network enabled=false`（此时才加 `--network none`，并重建容器生效）。
- **轻量 + 兼容 + GPU**：默认镜像 `python:3.12-slim`（体积小、glibc，兼容 manylinux / CUDA wheel）；`gpu: auto|on|off`，`auto` 自动检测 nvidia runtime，开启时加 `--gpus all -e NVIDIA_VISIBLE_DEVICES=all`。容器加固：`--cap-drop ALL`、`no-new-privileges`、`--tmpfs /tmp`、`--pids-limit 512`、POSIX 以宿主 `uid:gid` 运行（Windows 不传 `--user`）。

## 安装

前置：系统已有 **Node.js ≥ 22**（安装器不自动下载 Node）。首次 bundled 安装需联网下载 dsh 运行时；plugin 模式需已有 DeepSeek Harness ≥ `0.3.0-rc.3`。

### 方式 A：一键安装 dsh + 插件（`bundled`，默认）

macOS / Linux：

```bash
./install.sh                 # 等价于 --mode bundled
./install.sh --dry-run       # 只看计划，不写文件、不执行 npm/dsh
./install.sh --profile desktop   # 指定 profile，默认 web
```

Windows（双击 `install.cmd`，或在 PowerShell 中）：

```powershell
.\install.ps1 -Mode bundled -DryRun   # 或直接双击 install.cmd
```

安装器把 dsh 运行时、插件副本、`DSH_HOME`、启动器装进应用数据目录 `.../DeepSafeHarness/`（运行时 `runtime/`、插件 `app/`、状态 `dsh-home/`、启动器 `bin/deepsafe[.cmd]`、报告 `reports/`），不写工作/生活目录与全局 `node_modules`。之后直接运行 `bin/deepsafe`（或 `deepsafe.cmd`）即可启动已带插件的 dsh；移除应用数据目录即卸载。

### 方式 B：已有 dsh，仅安装插件（`plugin`）

```bash
./install.sh --mode plugin                  # 使用 PATH 中的 dsh，沿用现有 DSH_HOME
./install.sh --mode plugin --dsh-bin /path/to/dsh-or/lib/bin.js --profile desktop
```

Windows：`.\install.ps1 -Mode plugin`（或 `install.cmd --mode plugin`）。该模式不下载 dsh 运行时，只把插件副本放到应用数据目录 `app/` 并向现有 dsh 的 profile 注册（写入现有 `DSH_HOME`，默认 `~/.dsh`，不覆盖）；启动器 `deepsafe` 直接转发给你现有的 dsh。卸载：移除应用数据目录并执行 `dsh plugin --profile <profile> remove deepsafe-harness`。

### 手动安装（最小化）

```bash
# Web/CLI 配置档
dsh plugin --profile web add ./deepsafe-harness   # 本地目录；发布到 npm/GitHub 后可用包名或仓库地址

# 桌面端（首次启动后，profile 名为 desktop）
dsh plugin --profile desktop add ./deepsafe-harness

# 验证组合包 patch 已生效（应看到 bash-sandbox disabled 与本包两行）
dsh web --dump-config | grep -A3 -E "deepsafe|bash-sandbox"
```

组合包通过 `cordis.patch.yml` 生效：停用原 `bash-sandbox` 行，插入 `deepsafe-harness`（主插件）、`deepsafe-harness/bash`（`SandboxBashExecutor` 子类，接管 `ctx.shell`），以及 dsh 原生 SSH 执行主机三件套 `exec-host` / `exec-host-ssh` / `tool-exec-host`。

### SSH 主机配置

SSH provider 的 `host` 取环境变量 `DEEPSAFE_SSH_HOST`（默认 `deepsafe-ssh`，即 `~/.ssh/config` 里的别名，或 `user@host`）：

```bash
export DEEPSAFE_SSH_HOST=myserver          # 或 user@192.168.1.10
export DEEPSAFE_KNOWN_HOSTS="$HOME/.ssh/known_hosts"  # 可选，默认按当前用户 home 解析为 ~/.ssh/known_hosts
DSH_HOME=... dsh web
```

- 客户端兼容：macOS / Linux 用系统 OpenSSH；Windows 建议启用系统自带 OpenSSH Client（或 Git 附带的 `ssh`），`cordis.patch.yml` 里的默认 `known_hosts` 路径由 `node:os.homedir()` 生成，不依赖 `/root` 等 POSIX 路径；也可用 `DEEPSAFE_KNOWN_HOSTS` 显式覆盖（PowerShell: `$env:DEEPSAFE_KNOWN_HOSTS="C:\Users\me\.ssh\known_hosts"`）。
- 仍严格执行 host key 校验：若主机使用非默认端口或别名，请先在 `~/.ssh/config` 配置好（含 `HostName`/`User`/`Port`/`IdentityFile`），并确认 `ssh <别名> true` 可免交互登录（建议使用密钥 + ssh-agent；Windows 可用 `ssh-agent` 服务）。
- 远端要求：有可用的 POSIX shell（`sh`/`bash`）与 Node.js；dsh 的 SSH provider 会在首次连接时自动向远端引导守护进程（缺失 Node 时会尝试安装）。`ssh-safe` 的文件护栏与远端函数已按远端 home 形态自动选择 POSIX / Windows 路径规则（盘符、UNC、`~\`、长路径 `\\?\` 前缀、大小写不敏感根比较）；但 dsh 原生 SSH provider 的守护进程引导依赖 POSIX shell，**Windows 远端主机**是否能完整跑通命令工具取决于远端 OpenSSH 默认 shell 配置，文件工具护栏逻辑本身已覆盖。
- 在会话中让模型调用 `deepsafe_sandbox action=use mode=ssh-safe` 或 `mode=ssh-full` 进入 SSH 模式（按会话记录，切换回 `local`/`docker` 时自动取消远端选择并恢复原 sandbox 模式）。`ssh-safe` 首次进入会自动创建远端隔离区（默认 `~/deepsafe-quarantine`）。

## Web 界面

组合包自带一个 Web Client 插件，在 DSH 的 **Settings（设置）→ DeepSafe Harness** 注册页面；Plugins 中 **DeepSafe Harness** 的详情页也会显示同一个页面。

- **运行状态**：调用 Host 注册的只读接口 `GET /deepsafe/status`（仅已认证的本机页面可访问），显示最近一次切换的执行模式、Docker 是否可用、Docker 联网、GPU、SSH 执行主机与可选组件状态。点击“刷新状态”只会重新读取快照。
- **三个工具**：展示 `organize_files`、`scan_clutter`、`deepsafe_sandbox` 的用途，以及可以直接对助手说的示例。
- **注意**：列出相对路径护栏、Docker 前置步骤与 SSH 会话语义。页面本身不执行命令、不改配置。

模型菜单（输入框的模型按钮 → 模型 / 推理等级 / 智能体团队协作）里还有一行 **端云协作** 选项：显示当前选中的本地模型或「关闭」。点击展开选项面板，只列出已下载好的本地模型，再加一个「关闭」选项。开启时会启动本地 `llama-server`，把当前选中的端侧模型加入 `subagentModelSelection.allowedModels`（不设 `defaultModel`、不改 Agent 预设），并在系统提示里要求云端模型把**简单、不重要、容错率高**的小任务自动用 `subagent` 指定本地 provider/model 来节约 token；复杂、重要、需要准确的任务继续由云端模型处理；关闭会停止本地服务并移除本地路由与提示词。

**会话清理**：左侧会话列表右键 → 「删除会话及新建文件」。先弹出确认并列出本会话新建的文件（最多显示 8 个），确认后删除该会话的存储记录、工作区归属与投影缓存，并删除本会话**新建**的文件（由 `workspaceChanges` 的 before/after 判定；只删新建文件，不动原本就存在、被修改过的旧文件）。也有 `deepsafe_session_cleanup` 工具（action=preview|delete）与 `POST /deepsafe/session-cleanup` 接口。

端云协作不再作为 Agent 预设出现（overlay 只声明 provider，不注册 `ondevice` / `ondevice-worker` preset，也不覆盖 `agent-preset-registry` 的默认值）；模型选项在模型菜单里（已下载模型 + 关闭），Settings → DeepSafe Harness 的「端云协作 · 本地模型」卡片还列出未下载的模型（可点击下载）与完整信息。

## 配置

在 profile 的 `cordis.patch.yml`（或插件包内 `cordis.patch.yml`）里覆盖 `id: deepsafe` 一行的 `config`：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `mode` | `local` | `local` = 本机隔离；`docker` = 启动时进入 Linux Docker 沙箱 |
| `network` | `true` | Linux 沙箱联网；`false` → `--network none` |
| `gpu` | `auto` | `auto` 检测 nvidia runtime；`on` 强制 `--gpus all`；`off` 关闭 |
| `image` | `python:3.12-slim` | 沙箱镜像 |
| `docker` | `docker` | docker 可执行文件路径 |
| `allowEscalation` | `false` | 是否允许 bash 升级到 `danger-full-access`（本机模式默认强制 `workspace-write`） |
| `sshHandle` | `deepsafe-ssh` | SSH 执行主机 handle（须与 `exec-host-ssh` 的 `handle` 一致） |
| `sshQuarantine` | `~/deepsafe-quarantine` | `ssh-safe` 远端隔离区（`~` 为远端 home） |
| `sshCwd` | `~` | `ssh-full` 远端工作目录 |
| `scan` | — | 受信任的扫描配置（可覆盖 `homedir`、`roots`、`appDir`、`staleDownloadDays`、`staleDays`、`largeFileBytes`、`maxFiles` 等；模型工具参数不能传任意路径） |

### 端云协作（可选，默认不下载）

在 DeepSafe 本地控制台（`deepsafe console` / 桌面端）的“端云协作”卡片按需下载并开启；默认不随包分发任何权重或二进制。所有文件固定在 `<appDir>/on-device/`。可用模型（均来自 MiraAgent v1.0.0 的 Q4_K_M，CC BY-NC-ND 4.0，保留 `licenses/NOTICE.txt` 署名，不可商用，下载走分卷 + 逐卷 MD5 + 合并后 MD5）：

- `models/ondevice-e2b.gguf`：Mira-E2B-v2 q4_k_m，约 3.0 GB，上下文上限 131072；**16GB 机器自动推荐 E2B**；支持图像 + 音频（另需官方 mmproj 投影文件）
- `models/ondevice-4b.gguf`：Mira-4B q4_k_m，约 2.7 GB，上下文上限 262144；24GB+ 自动推荐
- `models/ondevice-9b.gguf`：Mira-9B q4_k_m，约 5.7 GB，上下文上限 262144；48GB+ 自动推荐

- `runtime/`：llama.cpp `llama-server` 及共享库（仅保留运行所需文件，日志在 `logs/`，临时文件在 `tmp/` 且结束即清理）。控制台支持“一键安装运行时”与“一键清理运行时”（清理只删除 `runtime/` 并关闭端云协作，保留模型权重与许可说明）。macOS Apple Silicon 使用官方 `macos-arm64` 包（含 dylib 链接解析）；macOS Intel 暂无官方包，需先 `brew install llama.cpp`（或通过 `DEEPSAFE_LLAMA_SERVER` 指定 `llama-server` 路径），模型仍下载到固定目录，系统 `llama-server` 不会被清理删除
- `state.json` / `run.json` / `dsh-mode.patch.yml`：状态、本地服务 PID/端口与自动生成的 dsh overlay

开启后，`deepsafe` 启动 dsh 时自动注入 overlay 并确保本地 `llama-server` 运行（仅监听 `127.0.0.1`，占位 API key 经 `DEEPSAFE_ONDEVICE_API_KEY` 提供）。Agent 预设保持你选择的那一个（标准 / 聊天 / PTC…）不变。端云协作现在的用途是**把小任务自动派发到端侧以节约 token**：系统提示要求云端模型在遇到简单、不重要、容错率高的任务时，用 `subagent` 并显式指定 provider `deepsafe-ondevice` 和当前端侧模型；不设 `defaultModel`，所以普通子智能体仍继承云端。另有全局 `consult_cloud` 工具：本地子智能体遇到复杂或不确定时，可自动咨询云端模型；未单独配置时直接使用宿主会话当前选中的云端模型，也可通过环境变量 `DEEPSAFE_CONSULT_PROVIDER` / `DEEPSAFE_CONSULT_MODEL` 单独指定。关闭端云协作会停止本地服务、移除本地路由并让提示词失效。

**并发、上下文与 Metal**：启动 `llama-server` 时按本机内存自动决定 `--parallel`（16GB→1，20–40GB→2，40–64GB→3，64GB+→4，可用 `DEEPSAFE_ONDEVICE_MAX_PARALLEL` 覆盖），超出的请求只在服务端排队。上下文不是固定值：按「总内存 − 模型大小 − 系统预留」与每 token KV 字节数计算，并封顶在各 GGUF 的 `context_length`（16GB 时 E2B→131072、4B→106496、9B→81920；`DEEPSAFE_ONDEVICE_CONTEXT_SIZE` 可覆盖）。KV 用 q8_0 量化、`--flash-attn on`；`--chat-template-kwargs` 关闭 Qwen thinking，避免 8192 输出预算被 reasoning 吃光；Apple Silicon 显式传 `--n-gpu-layers all`（线程数为 CPU 可用核数的一半）。`run.json` 与 `status` 返回 `contextSize` / `maxParallel` / `selectedModel` / `models`（含推荐）。

**E2B 多模态**：E2B 的 MiraAgent GGUF 是文本权重，另配官方 `ggml-org/gemma-4-E2B-it-GGUF` 的 `mmproj-gemma-4-E2B-it-Q8_0.gguf`（557 MB，sha256 校验，存为 `models/mmproj-gemma-4-e2b-Q8_0.gguf`）。`llama-server --mmproj` 加载后同时具备 vision/audio 编码器（`/props` 的 `modalities`：vision、video、audio）；overlay 给 E2B 声明 `input: [text, image]`，图片可直接随消息输入。DSH 没有 audio 输入模态，所以音频用 `deepsafe_transcribe_audio` 工具：传项目内 `.wav` 文件，内部以 OpenAI `input_audio` 发给 E2B 转写。E2B 的下载按钮会同时下载 mmproj。

**人味改写（Humanizer 12B，可选）**：模型菜单里端云协作下面另有「人味改写」开关；开启后，最终提交给用户的文本类成果（尤其是论文、文章、报告、邮件）会先经 `deepsafe_humanize` 工具改写再提交，`deepsafe_humanize` 也接受项目内文本文件路径。该开关独立于端云协作、模型选择和 Agent 预设，可同时开启。模型来自 Hugging Face `jialinyyzz/humanizer`（Apache-2.0，Gemma 4 12B 微调，中英文）；**默认不下载**，到 Settings → DeepSafe Harness 的「人味改写 · Humanizer 12B」卡片下载。量化按本机内存自动测量：8GB→IQ2_XS-QAT、12→Q3-QAT、14→Q4_K_M、16→Q6_K、32→Q8_0、48GB+→bf16（也可手动改选）。文件在 `<appDir>/on-device/humanizer/models/`，日志与状态在同目录，运行时复用 `on-device/runtime/llama-server`；上下文 8192、单并发，采样参数照官方推荐（temperature 1.0 / top_p 0.95 / top_k 0 / min_p 0）。 改写完成后由**宿主（云端）模型做语义保真度复核**：逐项核对事实、数字、单位、日期、名称、引文、否定/条件/因果/比较关系、指代和原意；若不够保真，不整篇重写，只在改写稿上做最小语义修复，尽量保持句式、句型、句长分布、段落结构与语序（句式统计学规律改动最小），修完再复核一次后才提交。

**安全边界**：本地子智能体只允许在 `workspace-write` 项目隔离区内工作。它（以 `deepsafe-ondevice` provider 运行即视为本地子智能体）创建时若宿主会话是 `danger-full-access`，会被强制降回 `workspace-write`；它不能通过 `sandbox_permissions` 提权，也不能调用会改变执行模式的 `deepsafe_sandbox`（`status` 除外）、`plugin_manager`、`cua_run_code`、`workflow`、子代理或调度类工具。凡超出隔离范围的操作，子智能体必须调用 `consult_cloud` 请宿主云端模型处理或明确批准；宿主云端模型（当前预设）自带 bash 与文件工具，可以直接完成这类操作。

## 工具

### `scan_clutter`（只读扫描，先看清再整理）
- 默认范围：`desktop` / `downloads` / `documents` 递归，`home` 仅顶层文件；Windows 下若存在 `OneDrive/Desktop`、`OneDrive/Documents` 会优先扫 OneDrive。跳过隐藏项、符号链接、系统/依赖目录（`node_modules`、`.git`、`Library`、`AppData`、`.deepsafe` 等）与自身应用数据目录。
- 规则原因：`loose_at_root`（根层散落文件）、`installer`（dmg/pkg/exe/msi/deb/rpm/appimage/apk/iso/img）、`temp_leftover`（tmp/part/crdownload/bak/old/swp 等）、`stale_download`（Downloads 根 ≥30 天）、`stale_file`（其他 ≥180 天）、`large_file`（≥1 GiB）、`duplicate`（同大小文件流式 sha256 相同）。
- 参数：`roots`（可选，逗号分隔子集 `desktop,downloads,documents,home`）、`report`（默认 `true`，写报告到应用数据目录 `reports/scan-*/report.md` 与 `inventory.json`）。
- 返回：`summary`（路径/原因摘要）、`reportPath`、`inventoryPath`、`totalFiles`、`clutterCount`、`clutterBytes`、`truncated`。扫描过程只读，不移动/修改/新建任何被扫描文件；确认后继续用 `organize_files`（先 `plan` 再 `apply`，可 `undo`）。

### `organize_files`
- `action: plan`：只预览，不移动。
- `action: apply`：按类目移动（目标目录如 `Images/`、`Documents/`、`Code/`、`Other/`）。
- `action: undo`：撤销当前项目最近一次 `apply`。
- `dir`：项目内相对目录（可选，默认项目根）。
- `conflict`：目标已存在时的策略：`rename`（默认，改名 `name (1).ext`）、`skip`（跳过冲突并保留原文件）、`fail`（预检发现冲突即报错，不移动任何文件）；本地与 SSH 模式一致。

### `deepsafe_sandbox`
- `action: status`：查看执行模式、SSH 主机/当前远端目录、Docker 可用性、联网、GPU、运行中容器、项目目录。
- `action: start`：启动当前项目的 Linux 沙箱并切到 `docker` 模式。
- `action: stop`：停止当前项目沙箱、退出 SSH 模式并切回 `local`。
- `action: use` + `mode: local|docker|ssh-safe|ssh-full`：切换执行模式（`docker` 模式首次执行命令时自动启动容器；`ssh-*` 模式按会话建立远端选择）。
- `action: network` + `enabled: true|false`：开关 Linux 沙箱联网（变化时重建容器）。

## 安全边界与已知限制

- **文件护栏范围**：拦截 `read` / `write` / `edit` / `read_image` / `str_replace_editor` / `glob` / `grep` / `apply_patch` / `bash.workdir` / `organize_files.dir` 的路径参数；`bash` 命令体内的任意路径访问由执行层隔离兜底。Windows 特有逃逸形式（盘符绝对/相对路径 `C:\...`、`C:relative`、UNC `\\server\share`、设备路径 `\\?\...`、`//...`）均在护栏中拒绝；`realpath` 返回的 `\\?\` / `\\?\UNC\` 前缀会被规范化后再做包含判断。
- **本机模式**：写边界由 dsh sandbox-local 强制（macOS Seatbelt / Linux bwrap·Landlock / Windows ACL），沿用 dsh 的 `workspace-write` 语义（允许写项目根、`/tmp` 与额外白名单目录）。要最强隔离请用 `docker` 模式。
- **Docker 模式**：容器只挂载当前项目目录（只读策略下以只读 bind mount 挂载并使用独立 `-ro` 容器），看不到宿主其它文件；宿主机上的 `docker` 命令本身仍以当前用户权限运行。Windows 下项目目录挂进容器 `/workspace`，容器内命令看到的是 `/workspace/...` 而非 `C:\...` 宿主路径；macOS/Linux 保持宿主同路径。
- **GPU**：macOS 的 Docker Desktop 不支持 GPU 直通，`auto` 会自动退化为 CPU；Linux 需安装 NVIDIA Container Toolkit（nvidia runtime）；Windows 需 Docker Desktop + WSL2 后端与 NVIDIA 驱动，`auto` 检测不到时自动退化为 CPU。GPU 启动失败时错误信息会给出降级提示。
- **联网**：默认完整联网，隔离依赖容器边界；需要断网时用配置或 `deepsafe_sandbox action=network enabled=false` 关闭。
- **SSH 安全模式**：文件工具参数按远端隔离区做词法校验并拒绝绝对路径、`~`、`..`；写入由远端 dsh sandbox（`workspace-write` → 隔离区）与 realpath fence 兜底；`sshOrganize` 远端函数自身也会 canonical 校验目标仍在隔离区内并跳过符号链接。读取护栏为词法层，隔离区内若人为放置指向外部的符号链接，读取可能跟随（与 dsh `workspace-write` 的读语义一致）；远端 bash 需要远端 Linux 具备 bwrap/Landlock 等沙箱执行器，否则 dsh 会 fail-closed 拒绝命令（macOS 远端仅文件工具可用隔离区限制）。升级 `danger-full-access` 仍需 dsh 审批确认，审批通过后可越出隔离区。切换回 `local`/`docker` 或 `action=stop` 会取消远端选择并恢复进入前的 sandbox 模式。
- **SSH 完全模式**：护栏放行所有路径，模型可直接读写 SSH 主机任意文件并执行任意命令；请仅在受信任主机使用。`organize_files` 仍只在当前远端工作目录（`sshCwd`，默认远端 home）内整理。
- **SSH 模式下本地 shell fail-closed**：若命令因路由异常回落到本机 `ctx.shell`，会直接拒绝而不是在本机执行。
- **安装与目录隔离**：bundled 模式只写应用数据目录（`DEEPSAFE_APP_DIR` 可覆盖）；`DSH_HOME` 默认改为应用数据目录 `dsh-home/`（显式设置 `DSH_HOME` 时仍优先），撤销栈随之落在应用数据目录。plugin 模式沿用现有 dsh 的 `DSH_HOME`（默认 `~/.dsh`，这是 dsh 自身配置目录）。`scan_clutter` 只读且报告只写应用数据目录；不会解决/移动文件，真正移动必须由用户确认后调用 `organize_files`。
- **热切换注意事项**：在 Plugins 里关闭再启用本组合包时，若 `deepsafe-bash` 行报 `service "shell" has been registered at <SandboxBashExecutor>`，在 Plugins → DeepSafe Harness 的行列表里把该行关闭再打开一次（让旧 `shell` 服务先完全释放）即可；重启 DSH 后组合包会按正确顺序直接加载。
- **测试环境**：本仓库单测不依赖真实 Docker/SSH（SSH 远程函数用本地 fs 模拟远端 env，验证远端护栏、远端整理与模式切换；Windows/macOS/Linux 差异通过向 `buildDockerRunArgs` / `containerWorkdirFor` / 路径函数显式传入 `platform` 做参数化验证）；VM 控制面原语（`lib/vm/observation.js`、`action-guard.js`、`events.js`）以纯函数单测验证，**未接 QEMU、未做 Windows 实机验证**；组合包另以真实 dsh `0.3.0-rc.3` web profile 在 Linux 上完成 `--dump-config` 与启动验证。**尚未实跑**：真实 Windows/macOS 宿主端到端、真实 Docker 容器（本机无 Docker daemon）、真实 SSH 主机连接（本机无 sshd）、QEMU/HVF Windows 虚拟机；这些属于环境限制，逻辑层单测已覆盖但不等价于实机 E2E。

## 开发与测试

```bash
npm test          # node --test（跨平台自动发现 tests/*.test.js，无需真实 docker）
```

```
index.js          插件入口：guard + organize_files + scan_clutter + deepsafe_sandbox
bash.js           DeepSafeBashExecutor：local 收紧 / docker exec 执行
client.js         Web Client：Settings → DeepSafe 设置页（状态、工具说明与示例）
lib/status.js     设置页读取的只读运行状态快照（/deepsafe/status）
lib/appdirs.js    跨平台应用数据目录与路径规划
lib/scan.js       只读杂乱文件扫描器、Markdown/JSON 报告与摘要
lib/paths.js      相对路径校验与 realpath 包含检查
lib/guard.js      ctx.tools.guard 护栏与 workspaceRoot 解析
lib/organize.js   分类、计划、执行、撤销栈
lib/docker.js     Docker 沙箱生命周期与 docker run/exec argv
lib/ssh.js        SSH 模式：远端路径护栏 + prepare/organize 远程函数
lib/vm/           Windows VM 控制面原语：observation / action-guard / events
lib/state.js      跨插件共享运行态（含按会话 SSH 状态）
bin/install.mjs   安装器（bundled 一键装 dsh+插件 / plugin 复用已有 dsh）
bin/deepsafe.mjs  启动器（bundled 模式隔离 DSH_HOME 并调用 dsh runCli）
install.sh / install.ps1 / install.cmd  跨平台入口脚本
cordis.patch.yml  组合包 patch 层（含 SSH 执行主机三件套）
tests/            单元测试（node:test）
```

## 路线图（进行中，欢迎共建）

- **Windows 虚拟机 + 混合 Computer Use（控制面原语已实现，QEMU 实机集成待完成）**：在 macOS Apple Silicon 上用 QEMU/HVF 运行 Windows 11 ARM64 虚拟机，通过 QMP 注入键鼠/抓屏、SSH 进入 guest 执行确定性 UIA 自动化，视觉 computer-use 作为兜底。当前已实现并单测 `lib/vm/observation.js`（capture/elementToken/TTL/一次性、compact `ui_tree`、`effect`/`escalation`）、`lib/vm/action-guard.js`（`off|risky|all` 审批、中断/人工接管）、`lib/vm/events.js`（项目内 JSONL 事件日志与脱敏）；`manager.js`/`qemu.js`/`screen.js`/`input.js`/`guest.js` 与 Windows 实机待目标 Mac 完成。详见 [docs/windows-vm-architecture.md](./docs/windows-vm-architecture.md)；开源项目借鉴清单见 [docs/open-source-adaptation.md](./docs/open-source-adaptation.md)，致谢见 [ACKNOWLEDGEMENTS.md](./ACKNOWLEDGEMENTS.md)。
- 跨平台实机验证（Windows / macOS / Docker / SSH）与社区适配仍在进行，欢迎提交 Issue / PR 一起维护。

## 致谢与 License

开源项目借鉴与致谢名单见 [ACKNOWLEDGEMENTS.md](./ACKNOWLEDGEMENTS.md)。本项目以 [MIT](./LICENSE) 许可发布。
