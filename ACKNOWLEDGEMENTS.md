# 致谢 / Acknowledgements

DeepSafe Harness 站在许多优秀开源项目的肩膀上。我们**只借鉴设计思想、协议与安全机制，并在本仓库用 JavaScript / PowerShell 独立重实现**，不复制上游源码、不引入其运行时依赖；截止本版本未包含任何上游代码，因此不触发额外代码归属义务（若未来直接复制代码，将保留版权声明并更新 `LICENSE` / `NOTICE`）。

许可证信息核对日期：2026-12-17，最终以各仓库当前 LICENSE 为准。

## 直接落地的借鉴

| 项目 | 许可证 | 借鉴的机制 | 本仓库落点 |
| --- | --- | --- | --- |
| [Cua Driver / Cua](https://github.com/trycua/cua) | MIT（部分组件/子目录另有许可） | 树+截图联合观测、`captureId` / `elementToken` 绑定与 60s TTL、一次动作消费一个 capture、过期/重用/旧 token 结构化拒绝、后台优先动作阶梯、`effect: confirmed\|unverifiable\|suspected_noop\|partial\|refused`、`verified` 仅无障碍回读、`escalation` 建议、人工接管/会话清理后失效 | [`lib/vm/observation.js`](./lib/vm/observation.js)、[`tests/vm-observation.test.js`](./tests/vm-observation.test.js) |
| [Microsoft Magentic-UI](https://github.com/microsoft/magentic-ui) | MIT | action guards / action approval、`requireApproval: off\|risky\|all`、`approval_required` 结构化拒绝、中断与人工接管状态、审批策略固定在配置层 | [`lib/vm/action-guard.js`](./lib/vm/action-guard.js)、[`tests/vm-action-guard.test.js`](./tests/vm-action-guard.test.js) |
| [CursorTouch Windows-Use](https://github.com/CursorTouch/Windows-Use) | MIT | 纯 UIA 路线、`ui_tree` 精简控件文本摘要（`compact`）、`actionableOnly`、`maxElements` 截断 | [`lib/vm/observation.js`](./lib/vm/observation.js)（`formatUiTree`） |
| [OpenHands](https://github.com/All-Hands-AI/OpenHands) | MIT | action/observation 追加式事件流、项目内 `runs/<run-id>/events.jsonl` 审计日志、敏感字段（token/密码/密钥/Cookie）脱敏 | [`lib/vm/events.js`](./lib/vm/events.js)、[`tests/vm-events.test.js`](./tests/vm-events.test.js) |
| [f2](https://github.com/ayoisaiah/f2) / [fso-cli](https://github.com/mitacheto/fso) | MIT（npm / PyPI 声明） | 冲突策略 `rename \| skip \| fail`（默认 `rename`；`fail` 预检后整批拒绝不半执行；`skip` 保留目标并记录） | [`lib/organize.js`](./lib/organize.js)、[`lib/ssh.js`](./lib/ssh.js)、[`index.js`](./index.js)（`organize_files`） |

## 架构与协议参考（尚未接入或仅作约束）

| 项目 | 许可证 | 借鉴内容 | 状态 |
| --- | --- | --- | --- |
| [Microsoft UFO / UFO³](https://github.com/microsoft/UFO) | MIT | HostAgent 编排 + AppAgent 单应用隔离、应用专属知识配置（`vm.appProfiles`，仅建议不放宽护栏） | 已入设计，待实现 |
| [Microsoft OmniParser](https://github.com/microsoft/OmniParser) | 代码 MIT；模型权重分版本 | 截图转结构化元素；旧版 YOLO icon detector 为 AGPL，`icon_detect_v3` 为 MIT | 仅预留外部可选进程，不打包 AGPL 组件 |
| [Microsoft WindowsAgentArena](https://github.com/microsoft/WindowsAgentArena) | MIT | VM 任务生命周期（restore → upload → exec → 断言 → download → stop/restore）、runDir/overlay 隔离、并行上限 | 已入设计，待实现 |
| [Quickemu](https://github.com/wimpysworld/quickemu) | MIT | Windows 11 QEMU 参数清单（UEFI/TPM/Secure Boot/virtio/驱动预装） | 仅配置参考 |
| [dockur/windows](https://github.com/dockur/windows) | MIT（项目页面声明） | QEMU Windows 生命周期、VNC/RDP 显示兜底、ballooning、可选网络模式 | 仅配置参考，不搬 Docker 包装 |
| [organize-tool](https://github.com/tfeldmann/organize) | MIT（PyPI 声明） | 规则化整理（过滤器/动作）、dry-run、内容/重复规则 | 候选，未实现 |

## 可选端云协作模型与运行时（不随仓库分发）

- [MiraAgent](https://github.com/Lemu777/MiraAgent)（9B GGUF 权重，发布版本 v1.0.0）：许可证 **CC BY-NC-ND 4.0**。DeepSafe 不内置权重，仅由用户在本地控制台按需下载分卷、校验 MD5 合并后保存到 `<appDir>/on-device/models/ondevice-9b.gguf`，不改动权重；产品界面称“端云协作模型/DeepSafe 端云协作模型”，但保留 `on-device/licenses/NOTICE.txt` 中的 MiraAgent 署名与许可说明。禁止商业使用、禁止分发修改后的权重、不得移除署名。对应实现：[`lib/ondevice.js`](./lib/ondevice.js)、[`tests/ondevice.test.js`](./tests/ondevice.test.js)。
- [llama.cpp](https://github.com/ggml-org/llama.cpp)（MIT License）：端云协作模型运行时，由用户下载到 `<appDir>/on-device/runtime/`，仅保留 `llama-server` 与共享库；不随仓库分发二进制。

## 基础平台

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）：DeepSafe Harness 作为其组合包（bundle）插件运行，复用其工具注册、护栏、sandbox policy 与执行主机体系。
- 上述项目的作者与维护者，以及所有在 issue、文档和实现中提供反馈的贡献者。

更多设计细节见 [Windows VM 架构设计](./docs/windows-vm-architecture.md) 与 [开源项目借鉴清单](./docs/open-source-adaptation.md)。
