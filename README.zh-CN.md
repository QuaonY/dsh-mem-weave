# 忆织 MemWeave

中文 · [English](./README.md)

面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的记忆与人格插件 · [MITNC-1.1](./LICENSE) · 源码可见

忆织是给 DSH 装上记忆的插件。你习惯什么样的回答、你们在做什么项目、上次踩过什么坑、它答应过你什么事，都可以留到下一次对话。开新会话，不用再从头介绍自己。

## 界面截图

<p align="center">
  <img src="./docs/images/overview.png" width="32%" alt="总览：记忆数量、待处理事项与分层统计">
  <img src="./docs/images/persona.png" width="32%" alt="AI 人格：会话覆盖、自称、用户称呼与立场设定">
  <img src="./docs/images/advanced.png" width="32%" alt="高级设置：召回权重、相似度与自动关联">
</p>

## 亮点

- **换个会话，接着聊**：新会话的第一句话就能找回相关记忆，不必先聊几轮让 AI 想起来。
- **每轮只带用得上的记忆**：开场带一份快照，后面补上变化和当前问题需要的内容，不把整个记忆库塞进每一次对话。
- **像人一样遗忘**：不常用的慢慢淡出，常用的越记越牢。时间衰减改变排序，不会删掉原文。
- **分得清你和你的项目**：回复习惯可以跨会话沿用，项目约定则按范围查找。两个项目用了不同的包管理器，不必二选一。
- **记错了，改得回来**：明确的低风险纠正可以直接更新。有歧义的留给你判断，近期操作有审计记录，支持撤销的操作默认可在 24 小时内回退。
- **记得约定和日子**：临近到期的约定、生日、纪念日和农历节日，都可以在对话里提前提醒。
- **有自己的说话方式**：称呼、语气、形象和相处契约都能调整，也能只给某个会话换一套人格。
- **数据留在本机**：记忆保存在 SQLite 中，支持备份、校验和加密。安装包自带本地推理组件，使用本地语义模型时再下载或导入权重。

## 它是怎么做到的

### 什么值得记住

「以后用中文回复」和「这次用中文回复」只差两个字，意思却不同。忆织默认用本地规则识别简短、明确的中文陈述，区分长期偏好和临时要求。对话结束后，还会补查像「请记住：以后用中文回复；以后回复简洁」这样的多条请求，不会为每一轮对话另开一次模型调用。

记忆按用途分成七层：人格与关系、用户信息、规则、项目、事实、经验教训和话题。人格决定它怎么和你说话，记忆则提供这次回答用得上的背景。

### 像人一样遗忘

不同的记忆，淡忘的速度也不同。话题的默认半衰期是 30 天，事实 90 天，项目 180 天，用户信息、关系和经验教训 365 天，规则不随时间衰减。**半衰期不是保质期。**

经常用到的记忆会得到加强。短时间里反复出现的相似内容会适当让位，给其他线索留出空间。后台整理可以把零散记录归纳成摘要；如果摘要不足以覆盖原意，默认保留原条目。

### 换个说法，也能找回来

比如你曾经说「Atlas 项目统一使用 pnpm」，下次问「这个项目怎么装依赖？」时，问题里没有 `pnpm`，但项目范围、语义相似度和关联记录都能帮助找到那条约定。

```text
全文初选（FTS5） → 关键词评分（BM25）┐
语义相似度、关联记忆、日历和检索词 ──┴→ 排名融合（RRF）→ 时间衰减与去重 → 按预算注入
```

语义检索优先使用本机已有的兼容模型。没有可用模型时，关键词和关联检索仍然可用。想知道 AI 这次究竟看到了什么，可以在「治理 → 注入与预算」查看对应会话的注入明细。

## 安装

从 [GitHub Releases](https://github.com/QuaonY/dsh-mem-weave/releases) 或 [CNB 发行页](https://cnb.cool/QuaonY/dsh-mem-weave/-/releases) 下载安装包。DSH 桌面版自带 Node.js，兼容要求见 [package.json](./package.json) 的 `engines` 字段。

将示例路径换成下载的 `.tgz` 完整路径，安装后重启 DSH：

```powershell
dsh plugin --profile desktop add "file:D:/Downloads/dsh-mem-weave.tgz"
```

`desktop` 是桌面端常用的配置环境，使用其他环境时请替换为对应的 profile。卸载使用 `dsh plugin --profile desktop remove dsh-mem-weave`。

## 用起来

试着告诉 AI「我的默认编辑器是 Vim」，然后新开一个会话问「我平时用哪个编辑器？」。点击输入框下方的记忆状态栏，可以看到最近注入了几条记忆、用了多少字、检索花了多久。

### 常用功能

- **总览**：查看各层记忆、待处理事项和后台队列。
- **人格**：选择小满（傲娇、话多）或林禾·夜班修理铺（安静、话少），也可以自己编辑、预览、回滚人格。用户画像可以查看依据，单独决定是否在首轮注入。
- **记忆**：搜索、编辑、归档记忆，处理待审候选与冲突。
- **治理**：查看审计与撤销记录，对照实际注入明细调整预算。
- **设置**：管理备份、存储位置、检索和更新。默认在启动时及之后每 12 小时检查稳定版，下载和安装需要你确认。

对话中可以直接输入 `/weave status` 查看状态，或用 `/weave dream` 触发整理。AI 还可以通过 `weave_*` 工具记忆、查找和归纳信息。完整命令和配置见[使用指南](./docs/USAGE.md)。

## 安全与隐私

- 主库默认位于 `$DSH_HOME/memweave/memweave.db`。迁移前建议先备份并校验；复制后到重启前的新写入仍留在原库。
- 自动记忆、会话原文索引和事实版本历史相互独立。原文索引默认开启，窗口为 90 天；事实历史需要主动启用，不能补录启用前或停用期间的变化。
- 插件会检查敏感信息。被注入的内容会进入 DSH 的模型上下文；若配置外部向量服务，查询和记忆正文可能发送到该服务。界面填写的 API Key 仅本次运行使用。
- 备份可用 AES-256-GCM 加密，密钥由你保管。检查更新和下载模型需要联网。更多细节见[隐私与安全](./docs/PRIVACY.md)。

## 开发

```bash
pnpm install --frozen-lockfile
pnpm build          # 构建宿主、客户端和随包运行库
pnpm typecheck
pnpm test:coverage  # 全量测试与覆盖率检查
pnpm test:scale     # 规模基准
pnpm conformance    # 空库注入一致性检查
npm pack            # 生成本地安装包
```

`src/core` 负责渲染与评分，`src/store` 负责存储和索引，`src/host` 对接 DSH，`src/client` 提供界面。测试和召回基准位于 `test/`，随包依赖版本见 [vendor-pins.mjs](./scripts/vendor-pins.mjs)。

## 文档

[文档索引](./docs/README.md) · [使用与配置](./docs/USAGE.md) · [架构与工作机制](./docs/ARCHITECTURE.md) · [隐私与安全](./docs/PRIVACY.md) · [更新日志](./CHANGELOG.md) · [第三方许可](./THIRD_PARTY_NOTICES.md)

## 相关链接

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) · [GitHub](https://github.com/QuaonY/dsh-mem-weave) · [CNB 镜像](https://cnb.cool/QuaonY/dsh-mem-weave) · [问题反馈](https://github.com/QuaonY/dsh-mem-weave/issues)

## 许可

忆织自有代码和文档采用 [MIT + No Capture License（MITNC-1.1）](./LICENSE)。这是**源码可见许可**，不是标准 MIT，也不属于 OSI 定义的开源许可。

**能否商用？** NC 指 No Capture，不是 NonCommercial。未被第 2 节排除的使用者可在遵守条款的前提下使用、修改、分发和销售本项目。

**分发修改版时要保留什么？** 按第 1 节保留版权声明、完整许可正文、`LicenseRef-MITNC-1.1` 和相关署名及权利管理标识。受许可约束的修改版在再分发或再许可时仍受原条款约束。

此前按 MIT 分发的副本仍适用 MIT。[第三方组件](./THIRD_PARTY_NOTICES.md)沿用各自的许可证。有关 AI 服务和衍生产物的适用范围，以[完整许可正文](./LICENSE)为准。

版权所有 © 2026 Quaon
