# Changelog

All notable changes to DeepSafe Harness are recorded here.

## [0.9.0] - 2026-12-18

### Added

- **会话右键菜单**新增「删除会话及新建文件」：先预览并确认（列出本会话新建文件），确认后删除会话存储、工作区归属、投影缓存，以及本会话新建的文件。
- 新增 `deepsafe_session_cleanup` 工具（preview/delete）与 `POST /deepsafe/session-cleanup` 接口（两步：preview → delete）。
- 新建文件识别优先用 `workspaceChanges` 的 before/after 差异（只删 before=false、after=true 的文件）；无摘要时用 write/edit/apply_patch Add/交付文件兜底。
- 固定使用 `~/.dsh` 作为会话存储根，不依赖 Host 进程里没有的 DSH_HOME 环境变量。

## [0.8.1] - 2026-12-18

### Changed

- 人味改写后增加**宿主模型语义保真度复核**：逐项核对原稿的事实、数字、单位、日期、名称、引文、否定/条件/因果/比较关系、指代和原意。
- 若改写稿不够保真，要求做**最小语义修复**：只在改写稿上改必要的词/短语/标点/句子，尽量保持原句式、句型、句长分布、段落结构、语序与口吻（句式统计学规律改变最小），不整篇重写、不再调用 humanizer；修完再复核一次。
- `deepsafe_humanize` 的说明与系统提示同步更新。

## [0.8.0] - 2026-12-18

### Added

- **人味改写（Humanizer 12B）**：模型菜单里端云协作下方新增独立的「人味改写」开启/关闭项；开启后最终提交的文本类成果（尤其是论文、文章）必须经 `deepsafe_humanize` 工具改写后再提交。
- `deepsafe_humanize` 工具：接受 `text` 或项目内 `file_path`，按官方 prompt format（指纹 `cc51d66b4c593fbe`）调用 Humanizer 12B；自动按段落切块并保留代码围栏，8192 上下文、单并发、官方采样参数。
- Humanizer 量化目录：IQ2_XS-QAT / Q3-QAT / Q4_K_M / Q6_K / Q8_0 / bf16，含字节数、sha256、所需内存；按总内存自动选择（16GB→Q6_K，32GB→Q8_0），也可在设置页手动选择。
- Settings → DeepSafe Harness 新增「人味改写 · Humanizer 12B」卡片：完整量化列表、大小、内存要求、推荐项、下载按钮；模型默认不下载，下载后才能在模型菜单开启。
- Humanizer 独立目录 `<appDir>/on-device/humanizer/`（models / logs / state.json / run.json / tmp），复用现有 llama.cpp 运行时；新增 `/deepsafe/humanizer` GET/POST 接口。

## [0.7.0] - 2026-12-18

### Added

- **端云协作多模型**：新增 MiraAgent v1.0.0 的 `Mira-E2B-v2`、`Mira-4B`、`Mira-9B`（Q4_K_M）模型目录，含大小、分卷 MD5、整文件 MD5 与各自上下文上限（E2B 131072，4B/9B 262144）。
- **按内存自动选模型**：`≥48GB → 9B`、`≥24GB → 4B`、其余 `→ E2B`（16GB 自动选 E2B）。Settings → DeepSafe Harness 的「端云协作 · 本地模型」卡片可手动切换；未下载的模型可点击下载。另可用 `deepsafe_ondevice action=model|download model=e2b|4b|9b`。
- **E2B 多模态**：加载官方 `ggml-org/gemma-4-E2B-it-GGUF` 的多模态投影文件 `mmproj-gemma-4-E2B-it-Q8_0.gguf`（557 MB，sha256 校验，保存为 `models/mmproj-gemma-4-e2b-Q8_0.gguf`）。`llama-server --mmproj` 加载后同时具备 vision + audio 编码器；overlay 为 E2B 声明 `input: [text, image]`，图片可直接随 chat 消息输入。
- **模型菜单里的模型选项**：端云协作的「开启/关闭」按钮改为模型选项面板，只列出已下载的本地模型（带上下文长度与单选标记）外加一个「关闭」选项；选模型会自动开启并重启本地服务。
- **音频转写工具 `deepsafe_transcribe_audio`**：传入项目内 `.wav` 路径，用 E2B 的 `input_audio` 接口转写（DSH 的模型输入模态没有 audio，故用工具暴露音频能力）。
- **动态上下文长度**：按「总内存 − 模型大小 − 系统预留」与每 token KV 字节数，为每个模型算出尽可能大的上下文并封顶在 GGUF `context_length`；16GB 本机：E2B→131072、4B→106496、9B→81920。`DEEPSAFE_ONDEVICE_CONTEXT_SIZE` 可覆盖，`status`/`run.json` 会返回。
- 关闭 Qwen thinking（`--chat-template-kwargs {"enable_thinking":false}`），避免长输出时 8192 个 token 全被 reasoning 循环吃掉。

### Changed

- **端云协作改成“小任务自动派发”**：开启时只把当前端侧模型加入 `subagentModelSelection.allowedModels`，不设置 `defaultModel`，也不改 Agent 预设/默认 preset；系统提示要求云端模型把简单、不重要、容错率高的小任务（分类、提关键词、格式转换、短摘要、简单翻译、小起草）用 `subagent` 指定 `deepsafe-ondevice/<当前模型>` 处理，复杂/重要任务仍由云端处理。
- 并发与 Metal：按内存自动 `--parallel`（16GB→1），超量请求只在服务端排队；`--n-gpu-layers all --flash-attn on --cache-type-k q8_0 --cache-type-v q8_0`。
- 模型选择不改变已绑定的 Agent 预设；`端云协作` 不再作为 Agent 预设出现在选择器里。

### Fixed

- 修复切换端云协作时修改 `agent-preset-registry.default` 触发 preset 注册表重启、导致新会话 `dsh-scope: scope key is already bound to a parent` 与活跃会话丢工具的问题（改用 volatile `selectedDefault` 后又改为不碰默认 preset）。
- 修复 llama-server 默认 4 个 slot 共享 32768 KV 被并发 prompt 挤爆（`Context size has been exceeded`）和 16GB 机器内存紧张的问题。
- 修复新增 preset 缺必填 config 导致新会话 `agent-preset/invalid` 的问题（`sampleOverCapGlobResults`、`allowParallelInProgress`；后因不再用 preset 而已移除这些内部 preset）。
- 之前：补全 9B 模型分卷文件名/字节数/MD5 校验。

## [0.6.0] - 2026-12-17

- 把「端侧模型」更名为「端云协作」；新增 Settings → DeepSafe Harness 设置页与只读 `/deepsafe/status` 接口。
- 接入本地 9B（llama.cpp b13415，macOS arm64 Metal）与 `consult_cloud`，新增 `deepsafe_sandbox` / `organize_files` / `scan_clutter` 工具。
- 端云协作安全边界：本地模型子智能体强制 `workspace-write`，禁止提权/切换沙箱/改宿主配置，超出隔离交给 `consult_cloud`。
- 模型菜单里的「端云协作」开关（后续版本已改为小任务自动派发的叠加开关）。
