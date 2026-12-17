# Deepsafe Harness

基于 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）的**组合包（bundle）插件**，不 fork、不改 dsh 核心，复用其现有子系统实现：

- **严格文件边界**：所有文件类工具只允许传入**项目内相对路径**；绝对路径、`~`、`..`、NUL、盘符、符号链接逃逸一律拒绝（`DEEPSAFE_PATH_DENIED`）。护栏挂在 `ctx.tools.guard`——最终否决层，任何审批都无法绕过。
- **项目制管理**：边界 = 当前会话的项目工作区（`ctx.sandboxPolicy.resolve({session}).workspaceRoot`）。复用 dsh 的工作目录/会话机制与官方桌面端的项目管理，切换项目即切换边界。
- **自动分门别类**：新工具 `organize_files`（`plan` / `apply` / `undo`），按 12 类目（图片/文档/表格/演示文稿/音频/视频/压缩包/代码/安装包/字体/数据/其他）整理项目目录第一层文件；重名自动改名 `name (1).ext`；撤销栈落盘在 `$DSH_HOME/deepsafe/organize-undo.json`；不碰隐藏文件与子目录。
- **双执行模式**：
  - `local`：沿用 dsh 本机隔离（macOS Seatbelt / Linux bwrap·Landlock），并把 `danger-full-access` 强制降回 `workspace-write`（可用 `allowEscalation: true` 放开）。
  - `docker`：Linux Docker 沙箱，只把**当前项目目录**按宿主同路径挂载进容器，容器内看不到宿主项目外的文件；命令经 `docker exec -i -w <workdir> <cid> bash -c <command>` 执行，路径语义与宿主一致。
- **Linux 沙箱默认完整联网，可主动关闭**：
  - 默认走 Docker bridge（**不加** `--network`），容器内可正常 `curl` / `pip` / `npm` 访问网络。
  - 关闭方式：配置 `network: false`，或让模型执行 `deepsafe_sandbox action=network enabled=false`（此时才加 `--network none`，并重建容器生效）。
- **轻量 + 兼容 + GPU**：默认镜像 `python:3.12-slim`（体积小、glibc，兼容 manylinux / CUDA wheel）；`gpu: auto|on|off`，`auto` 自动检测 nvidia runtime，开启时加 `--gpus all -e NVIDIA_VISIBLE_DEVICES=all`。容器加固：`--cap-drop ALL`、`no-new-privileges`、`--tmpfs /tmp`、`--pids-limit 512`、以宿主 `uid:gid` 运行。

## 安装

前置：DeepSeek Harness ≥ `0.3.0-rc.3`（CLI 或桌面端）。

```bash
# Web/CLI 配置档
dsh plugin --profile web add ./deepsafe-harness   # 本地目录；发布到 npm/GitHub 后可用包名或仓库地址

# 桌面端（首次启动后，profile 名为 desktop）
dsh plugin --profile desktop add ./deepsafe-harness

# 验证组合包 patch 已生效（应看到 bash-sandbox disabled 与本包两行）
dsh web --dump-config | grep -A3 -E "deepsafe|bash-sandbox"
```

组合包通过 `cordis.patch.yml` 生效：停用原 `bash-sandbox` 行，插入 `deepsafe-harness`（主插件）与 `deepsafe-harness/bash`（`SandboxBashExecutor` 子类，接管 `ctx.shell`）。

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

## 工具

### `organize_files`
- `action: plan`：只预览，不移动。
- `action: apply`：按类目移动（目标目录如 `图片/`、`文档/`、`代码/`、`其他/`）。
- `action: undo`：撤销当前项目最近一次 `apply`。
- `dir`：项目内相对目录（可选，默认项目根）。

### `deepsafe_sandbox`
- `action: status`：查看执行模式、Docker 可用性、联网、GPU、运行中容器、项目目录。
- `action: start`：启动当前项目的 Linux 沙箱并切到 `docker` 模式。
- `action: stop`：停止当前项目沙箱并切回 `local`。
- `action: use` + `mode: local|docker`：只切换模式（`docker` 模式首次执行命令时自动启动容器）。
- `action: network` + `enabled: true|false`：开关 Linux 沙箱联网（变化时重建容器）。

## 安全边界与已知限制

- **文件护栏范围**：拦截 `read` / `write` / `edit` / `read_image` / `str_replace_editor` / `glob` / `grep` / `apply_patch` / `bash.workdir` / `organize_files.dir` 的路径参数；`bash` 命令体内的任意路径访问由执行层隔离兜底。
- **本机模式**：写边界由 dsh sandbox-local 强制（macOS Seatbelt / Linux bwrap·Landlock），沿用 dsh 的 `workspace-write` 语义（允许写项目根、`/tmp` 与额外白名单目录）。要最强隔离请用 `docker` 模式。
- **Docker 模式**：容器只挂载当前项目目录（只读策略下以 `:ro` 挂载并使用独立 `-ro` 容器），看不到宿主其它文件；宿主机上的 `docker` 命令本身仍以当前用户权限运行。
- **GPU**：macOS 的 Docker Desktop 不支持 GPU 直通，`auto` 会自动退化为 CPU；Linux 需安装 NVIDIA Container Toolkit（nvidia runtime）。GPU 启动失败时错误信息会给出降级提示。
- **联网**：默认完整联网，隔离依赖容器边界；需要断网时用配置或 `deepsafe_sandbox action=network enabled=false` 关闭。
- **测试环境**：本仓库单测不依赖真实 Docker（用注入的 `execFile` 验证 argv、容器生命周期与联网/GPU 参数）；`docker` 执行路径另以真实 dsh `0.3.0-rc.3` profile 加载、`--dump-config` 与启动验证通过，但未在带 Docker 的机器上做端到端实跑。

## 开发与测试

```bash
npm test          # node --test tests/*.test.js（无需真实 docker）
```

```
index.js          插件入口：guard + organize_files + deepsafe_sandbox
bash.js           DeepsafeBashExecutor：local 收紧 / docker exec 执行
lib/paths.js      相对路径校验与 realpath 包含检查
lib/guard.js      ctx.tools.guard 护栏与 workspaceRoot 解析
lib/organize.js   分类、计划、执行、撤销栈
lib/docker.js     Docker 沙箱生命周期与 docker run/exec argv
cordis.patch.yml  组合包 patch 层
tests/            单元测试（node:test）
```

## License

[MIT](./LICENSE)
