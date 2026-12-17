# 开源项目借鉴清单

目标：为 DeepSafe Harness（尤其是 Windows VM + 混合 Computer Use）系统吸收成熟开源项目的交互协议、安全机制和测试编排经验。原则是**只拿机制、不搬整套运行时**：在 MIT 许可下用现有 JS/PowerShell 栈重新实现，保持 dsh 为唯一 harness、零新增 npm 运行时依赖、许可证边界清晰。

状态：调研与设计吸收已完成；部分机制已直接实现并单测——`lib/vm/observation.js`（联合观测协议、capture/elementToken、TTL/一次性、compact `ui_tree`、`effect`/`escalation`）、`lib/vm/action-guard.js`（`off|risky|all` 审批、高风险分类、中断/人工接管）、`lib/vm/events.js`（项目内 JSONL 事件日志与脱敏），以及整理器冲突策略 `rename|skip|fail`（本地与 SSH）。QEMU/HVF、Windows 实机、UIA helper 与规则化/watch 仍未实现。许可证信息核对日期：2026-12-17，最终以各仓库 LICENSE 为准。完整致谢名单见 [ACKNOWLEDGEMENTS.md](../ACKNOWLEDGEMENTS.md)。

## 1. 优先级总览

| 优先级 | 项目 | 许可证 | 拿来什么 |
| --- | --- | --- | --- |
| P0 | [Cua Driver / Cua](https://github.com/trycua/cua) | MIT（部分组件另有许可） | 树+截图联合观测、`element_token` / `capture_id` 绑定与过期拒绝、后台优先动作阶梯、`effect` / `verified` / `escalation`、交互式桌面会话与空闲清理 |
| P0 | [Microsoft Magentic-UI](https://github.com/microsoft/magentic-ui) | MIT | 人在回路：计划预览、动作审批/guard、随时中断与人工接管、隔离执行环境 |
| P0 | [Microsoft UFO / UFO³](https://github.com/microsoft/UFO) | MIT | HostAgent 编排 + AppAgent 单应用隔离、应用专属知识/配置、UIA 优先 + 视觉兜底 |
| P1 | [Microsoft OmniParser](https://github.com/microsoft/OmniParser) | 代码 MIT；模型权重分版本 | 截图转结构化元素；旧版 YOLO icon detector 为 AGPL，新 `icon_detect_v3` 为 MIT，按组件隔离 |
| P1 | [CursorTouch Windows-Use](https://github.com/CursorTouch/Windows-Use) | MIT | 纯 UIA 无视觉路线、精简控件文本摘要、坐标网格调试、任意 OpenAI 兼容模型 |
| P1 | [Microsoft WindowsAgentArena](https://github.com/microsoft/WindowsAgentArena) | MIT | Windows VM 任务生命周期、状态重置、评测脚本、并行运行与配置隔离 |
| P1 | [OpenHands](https://github.com/All-Hands-AI/OpenHands) | MIT | 每任务独立 runtime、action/observation 事件流与可审计日志、工作区挂载 |
| P1 | [Quickemu](https://github.com/wimpysworld/quickemu) | MIT | Windows QEMU 参数清单：UEFI/TPM/Secure Boot/virtio/驱动预装；仅作配置参考 |
| P1 | [dockur/windows](https://github.com/dockur/windows) | MIT（项目页面声明） | QEMU Windows 生命周期、Web VNC/RDP 备用显示、ballooning、可选网络模式；不搬 Docker 包装 |
| P2 | [organize-tool](https://github.com/tfeldmann/organize) | MIT（PyPI 声明） | 规则引擎式整理（过滤器/动作、YAML 配置）、dry-run、重复/内容规则 |
| P2 | [f2](https://github.com/ayoisaiah/f2) | MIT（npm 声明） | 批量改名的安全模式、dry-run、undo、冲突策略 |
| P2 | [fso-cli](https://github.com/mitacheto/fso) | MIT（PyPI 声明） | 自动整理、watch 模式、冲突处理、去重、可配置规则 |

## 2. P0 机制与落地

### 2.1 Cua Driver：观测与动作协议

来源：[How Cua Driver works](https://cua.ai/docs/cua-driver/concepts/how-cua-driver-works)

值得拿：
- **联合观测**：一次调用同时返回无障碍树（角色/标签/`element_token`）和截图；可传 `include_screenshot: false` 只重新索引树。
- **显式目标**：每个输入动作声明窗口或桌面目标，畸形/歧义目标在发送前拒绝。
- **后台优先动作阶梯**：元素语义动作 → 同截图像素动作 → 浏览器 CDP → 前台重试。只有语义回读能自证成功。
- **结果契约**：`effect: confirmed|unverifiable|suspected_noop|partial|refused`、`verified`（仅无障碍回读为 true）、`escalation` 建议；事件送达不等于状态已改变，未确认就重新观测。
- **截图绑定**：感知结果的动作必须带 `capture_id`；同一 capture 重用拒绝 `capture_not_found`，超过 60 秒拒绝 `capture_expired`，旧元素拒绝 `stale_element_token`。
- **会话与权限**：Windows 驱动必须在交互式用户会话运行，不能在 Session 0；空闲 5 分钟清理会话并使旧 token 失效；权限固定在传输层之下，模型不能扩权。
- **可选本地感知**：截图解析成本地可选扩展，包含 OmniParser icon detector（AGPL-3.0-only）与 PP-OCR（Apache-2.0），不随核心 MIT 仓库分发。

不拿：Cua 的 Rust 运行时、MCP/SDK 进程模型、整段 agent loop、Cua Sandbox。DeepSafe 只把这些机制重实现为 `windows_vm` 工具原语与纯函数。

落地：架构文档 3.4、4.1、4.2、5；**已实现** `lib/vm/observation.js`（capture/elementToken/TTL/一次性、`formatUiTree`、`classifyEffect`、`nextEscalation`）与单测 `tests/vm-observation.test.js`；`lib/vm/input.js`、`lib/vm/guest.js` 待 QEMU 实机集成。

### 2.2 Magentic-UI：人在回路

来源：[microsoft/magentic-ui](https://github.com/microsoft/magentic-ui)

值得拿：co-planning（先看计划再执行）、co-tasking（人工接管）、action guards / action approval、随时中断、网站/资源白名单、Docker 隔离浏览器与代码执行、结果校验。

不拿：Orchestrator/WebSurfer/Coder 多代理框架、Web UI、任务记忆实现；DeepSafe 不内置第二个代理编排器。

落地：架构文档 4.3、5；**已实现** `lib/vm/action-guard.js`（`requireApproval: off|risky|all`、默认高风险动作 `restore/snapshot/network` 与 `risky/admin` 标记、`approval_required`、`createActionGuard` 中断与人工接管状态）与单测 `tests/vm-action-guard.test.js`；人工接管后调用 `observation.invalidate()/endSession()` 强制重新观测；白名单网络放在 P1，默认保持 `network: off`，VM 实机接入待完成。

### 2.3 UFO / UFO³：应用级知识

来源：[microsoft/UFO](https://github.com/microsoft/UFO)

值得拿：HostAgent 负责拆解，AppAgent 隔离到单个应用；为每个应用沉淀应用专属 API、控件语义、常见弹窗/等待策略；UIA 为主、视觉检测兜底。

不拿：UFO 的宿主/代理框架与 OmniParser 默认集成方式。DeepSafe 把应用知识降级为**建议性配置** `vm.appProfiles`，不改变安全护栏。

落地：架构文档 4.1、5；`appProfiles` 按可执行文件名或窗口标题匹配，提供 `notes`、`preferredPatterns`、`waitAfterActionMs` 等提示。

## 3. P1 机制与落地

- **OmniParser**：借鉴“截图 → 带标签区域”的接口，但默认走 dsh 视觉模型 + `read_image`。若用户自装本地感知，作为独立外部进程运行，不把 AGPL 代码/权重打包进 MIT 仓库；旧的 Ultralytics 系 icon detector 仍受 AGPL 约束，只有 `icon_detect_v3` 及其 MIT 权重可按 MIT 处理（仍需核对具体发布包）。
- **Windows-Use**：借鉴无视觉依赖的纯 UIA 路径、`ui_tree` 的 compact 文本摘要（把大量控件压缩成短行，降低上下文）、可选坐标网格截图调试；不采用其 Agent 类/记忆/语音功能。
- **WindowsAgentArena**：借鉴任务配置、干净状态启动、执行、评测、重置的任务生命周期；借鉴本地/并行运行与结果目录隔离。不搬其 Docker 容器化 Windows 与 Flask bridge（macOS Apple Silicon 用 QEMU/HVF 直接管理 VM）。
- **OpenHands**：借鉴每任务独立 runtime、action/observation 事件流、工作区挂载与可审计事件日志；不搬其完整 agent 应用。DeepSafe 事件日志写入项目 `.deepsafe/vm/runs/<run-id>/events.jsonl`，敏感字段（SSH 密钥、token、密码）脱敏；**已实现** `lib/vm/events.js` 与单测 `tests/vm-events.test.js`（runId/file 白名单、项目内路径校验、JSONL 追加与脱敏），尚未接入 VM 工具生命周期。
- **Quickemu**：借鉴 Windows 11 的 QEMU 选项清单与黄金镜像思路（UEFI、TPM、virtio 驱动预装、guest agent 可选）；Quickemu 主要面向 Linux/KVM，不能直接在 macOS Apple Silicon 上运行，因此只取配置经验。
- **dockur/windows**：借鉴 Web VNC/RDP 作为显示兜底、ballooning、安装/运行生命周期配置；默认仍不开启宿主共享与 Web 端口，避免扩大攻击面。不复制其 QEMU 启动脚本。

## 4. P2 现有整理器借鉴项（冲突策略已实现，其余候选）

当前 `lib/organize.js` 已具备 12 类目 + 其他、plan/apply/undo、隐藏文件/子目录跳过，并**已实现**从 f2/fso-cli 借鉴的冲突策略 `conflict: rename|skip|fail`（默认 `rename`；`fail` 在任何移动前全量预检，`skip` 保留已存在目标并计入 `skipped`；`lib/ssh.js` 远端自包含实现同步支持，`tests/organize.test.js`、`tests/ssh.test.js`、`tests/plugin.test.js` 覆盖）。后续候选：
- 从 organize-tool/fso-cli 借鉴可配置规则（项目级规则文件、扩展名/正则/内容过滤），保留纯扩展名默认表，规则只做显式覆盖。
- 更细的撤销记录（按项记录冲突/跳过的元数据）与可选 `watch` 模式（默认关闭，避免后台常驻进程与隐藏行为）。
- 去重（内容哈希）与 EXIF/内容规则暂不做：超出“自动分门别类”的当前边界，且需额外确认删除/合并语义。

## 5. 机制到代码落点

| 机制 | 来源 | 状态 | 落点 |
| --- | --- | --- | --- |
| 联合观测 + `elementToken` + `captureId` TTL/一次性 | Cua | 已实现（纯原语） | `lib/vm/observation.js`、`tests/vm-observation.test.js` |
| 动作阶梯 + `effect/verified/escalation` + 拒绝码 | Cua | 已实现（效果分类/升级建议）；动作执行待实机 | `lib/vm/observation.js`（`classifyEffect`/`nextEscalation`）；`lib/vm/input.js`、`lib/vm/guest.js` 待做 |
| 审批/中断/人工接管 | Magentic-UI | 已实现（纯原语） | `lib/vm/action-guard.js`、`tests/vm-action-guard.test.js` |
| 事件日志与脱敏 | OpenHands | 已实现（纯原语） | `lib/vm/events.js`、`tests/vm-events.test.js` |
| 精简 `ui_tree` 文本 | Windows-Use | 已实现 | `lib/vm/observation.js`（`formatUiTree` compact/actionableOnly/maxElements） |
| 会话空闲清理 + 权限固定在配置层 | Cua | 部分（`invalidate`/`endSession`/`prune` 已有，空闲计时器待接入） | 5；`lib/vm/observation.js`、`lib/vm/manager.js` 待做 |
| 应用知识配置 | UFO | 已入设计 | 4.1、5；`vm.appProfiles`（待实现） |
| 任务生命周期/并行/评测 | WindowsAgentArena | 已入设计 | 4.3、5；`lib/vm/manager.js`（待实现） |
| QEMU Windows 参数清单 | Quickemu、dockur/windows | 已入设计 | 3.1、3.2；`lib/vm/qemu.js`（待实现） |
| 可选本地视觉感知 | OmniParser、Cua | 约束 | 8；外部可选进程，不打包 |
| 冲突策略 `rename|skip|fail` | f2、fso-cli | 已实现（本地 + SSH） | `lib/organize.js`、`lib/ssh.js`、`index.js`（`organize_files`） |
| 规则化整理/watch | organize-tool、fso-cli | 候选 P2（未实现） | `lib/organize.js` |

## 6. 许可证与供应链边界

- 本项目为 MIT。借鉴机制一律在 JS/PowerShell 中重新实现；若未来直接复制某项目代码，必须保留其版权与许可声明并更新 `LICENSE`/NOTICE。
- 不打包 AGPL 组件（包括旧版 Ultralytics icon detector 代码与权重）；本地感知仅作为用户自装外部进程，且不默认启用。
- 不引入 Cua、UFO、Magentic-UI、OpenHands 等整套依赖；不新增 npm 运行时依赖。
- 许可证以各仓库当前 LICENSE 为准：Cua 主仓库 MIT 但子目录/组件另有许可；OmniParser 代码 MIT 但模型权重分版本；Magentic-UI 仓库可能随上游更名/调整，引用前复核。

## 参考链接

- Cua：<https://github.com/trycua/cua>、<https://cua.ai/docs/cua-driver/concepts/how-cua-driver-works>
- Magentic-UI：<https://github.com/microsoft/magentic-ui>
- UFO：<https://github.com/microsoft/UFO>
- OmniParser：<https://github.com/microsoft/OmniParser>
- Windows-Use：<https://github.com/CursorTouch/Windows-Use>
- WindowsAgentArena：<https://github.com/microsoft/WindowsAgentArena>
- OpenHands：<https://github.com/All-Hands-AI/OpenHands>
- Quickemu：<https://github.com/wimpysworld/quickemu>
- dockur/windows：<https://github.com/dockur/windows>
- organize-tool：<https://github.com/tfeldmann/organize>
- f2：<https://github.com/ayoisaiah/f2>
- fso-cli：<https://github.com/mitacheto/fso>
