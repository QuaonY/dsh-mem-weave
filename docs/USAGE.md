# MemWeave 使用与配置

安装和选包见 [中文 README](../README.zh-CN.md)，数据去向见 [隐私与安全](./PRIVACY.md)，注入与检索原理见 [架构说明](./ARCHITECTURE.md)。下文路径从 MemWeave 面板开始。

**准备修改或分发插件？** 请先阅读 [MITNC-1.1 许可全文](../LICENSE)。转发安装包时请保留包内的完整许可正文和 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。另行下载的模型权重须按模型提供方的许可使用，不能仅凭插件许可决定是否可再分发。

## 1. 让 AI 记住、纠正或忘掉一件事

可以直接说「以后用中文回答」「我的默认编辑器是 Vim」或「Atlas 项目统一使用 pnpm」。自动记忆默认开启，识别简短、明确的偏好、喜好和部分事实，例如项目端口。它提取记忆条目，不把整轮对话当作一条记忆。**会话原文索引是另一项独立功能**，见第 2 节。

| 想做什么 | 去哪里 |
| --- | --- |
| 看运行状态、待办和健康检查 | 总览 |
| 搜索、编辑记忆，管理约定和纪念日 | 记忆 → 记忆管理 |
| 审核提案或裁决冲突 | 记忆 → 候选与冲突 |
| 查看、修正画像或修改 AI 的表达方式 | 人格 → 用户画像 / AI 人格 |
| 核对本轮注入内容、调整字符上限 | 治理 → 注入与预算 |
| 查操作记录、撤销近期更改 | 治理 → 治理与审计 |

- **不想自动记。** 将 `write.autoMemory` 设为 `false`，仍可用 `weave_remember` 等工具。严格模式或关闭低风险自动通过时，自动记忆会跳过，需审批的工具提案进入待审。轮后通知只在有符合条件的记录时显示，不是每轮都有。
- **记错了。** 同一层、项目和分区内，同一语义键只有一条有效且未冻结的普通记忆时，低风险纠正可原位更新。喜欢咖啡和喜欢茶可以并存；不能判断是否替换的普通同键写入可能被拒绝，旧记忆仍可用。已冻结的冲突需要人工裁决。
- **想撤回。** 例如「撤回我的回复风格偏好」只针对相应的自动偏好，不会撤回手动记录或项目约定。`weave_forget` 做的是归档，不是永久删除。可撤销操作的默认窗口为 24 小时；永久删除需人工确认。

## 2. 查记忆、查原话，还是查过去的版本？

### 按意思找记忆

新会话首轮也会根据当前问题检索。首轮快照（S2）和本轮增量、召回（S3）有各自的预算。时间衰减影响排名，不等于删除。找不到时先到「记忆管理」核对条目，再看「注入与预算」。

在「设置 → 高级设置 → 向量检索」查看来源、模型和后端状态：

1. **本地模型**：下载或离线导入兼容权重。启动时可复用已就绪的兼容模型，不会因缺少权重自动下载。
2. **外部服务**：包括本机 Ollama、LM Studio 和远程 OpenAI 兼容服务。先核对地址，再保存并测试。界面填写的 API Key 仅本次运行有效。旧配置提示「外部服务待确认」时，需手动核对并保存。
3. **仍无语义命中**：检查是否启用了语义检索、服务是否可用、后端是否启用、索引是否已建好。后端按 `sqlite-vec → vectra → builtin` 探测。语义检索不可用时仍可使用关键词和关联检索。关闭语义检索不删除已有向量。

### 找会话原话

「设置 → 高级设置 → 原文索引」**默认开启，默认 90 天**。保存设置后可点「立即同步」，也可等待自动增量同步。`weave_quote` 查询前也会尝试同步，最多返回 3 个命中。需要运行环境支持 zstd；暂停、只读或没有后台租约等情况会影响同步。

- `quote.indexDays` 可设 **1–3650 天**。同步和查询都按**会话文件最后修改时间**计算，不按单条消息时间。最近更新过的长会话可能包含更早的消息。
- 来源优先使用 `quote.sessionsDir`，其次是 `$DSH_HOME/sessions`；未设置 `DSH_HOME` 时使用数据目录的同级 `sessions` 目录。缩短窗口会限制查询，过期索引在同步时清理，不删除源文件。关闭功能停止同步和查询，不会立即清空已有索引。

### 查某个时点的事实

到「设置 → 备份与恢复」操作。历史版本按库管理，**默认关闭**，与撤销、原文索引相互独立。只读时不能切换记录状态。

| 操作 | 效果 |
| --- | --- |
| 启用历史版本 | 按提示输入 `ENABLE_HISTORY`，保存当前基线并记录后续变化，重启后仍有效；不补录更早的变化 |
| 停止记录历史版本 | 输入 `DISABLE_HISTORY`，停止新增版本；已有记录仍受保留规则约束，仍可导出，不影响撤销 |
| 重新启用历史版本 | 再次确认启用，以当时的数据建立新基线；停录期间留下缺口，不会补齐 |
| 导出历史版本 | 确认后下载 `memweave-history.json`；从未启用时不可导出。文件可能包含旧内容，不是可恢复整库的备份 |

查询窗口为最近 **30 天**。例如「截至 2026-12-25T12:00:00Z 项目端口是多少？现在呢？」使用时请换成窗口内的时间和具体主题。只写日期按 UTC 零点计算。历史和当前证据分开提供，没有可靠版本时不以当前值代替。

## 3. 备份、换电脑或更换存储位置

入口为「设置 → 备份与恢复」。先按目的选择操作：

| 目的 | 操作与限制 |
| --- | --- |
| 给当前库留恢复点 | 创建普通或加密备份。默认开启手动备份，手动创建后按 `backup.maxBackups` 清理旧备份，默认保留 10 份。加密密钥请另存 |
| 回到某个恢复点 | 在当前库的备份列表中校验、恢复，加密备份另需密钥。默认恢复前创建安全备份。恢复会替换数据库内容，不是合并；不能在此任意选取外来的 `.db` 或 `.enc` 文件 |
| 跨设备合并记忆 | 导出 `memweave-export.json`，在目标库导入前先扫描、核对冲突和跳过项。普通 JSON 不是加密备份，不包含版本台账；会排除检测到的敏感记忆及来源不全的派生摘要。导入回滚可能只完成一部分，请核对结果 |
| 搬迁整个数据目录 | 完全退出使用该库的 DSH 进程后再复制整个目录，避免只拷贝运行中的 `memweave.db`。在目标环境指定新位置并核对。旧备份登记的是文件路径，换机器或路径后不保证可直接恢复 |

### 在当前设备切换目录

在「设置 → 备份与恢复 → 存储位置」检查当前目录和下次启动位置。显式配置了 `dataDir` 时界面锁定，需修改插件配置；AI 不能代为切换。

- **复制当前库**：先停止写入，选择空目录。只复制此刻的数据库快照和已有的 `settings.json`、`update-settings.json`。目标已有数据库、相关辅助文件或设置文件时会拒绝覆盖。备份文件和备份登记不带过去，模型、镜像、日志等目录也不复制。
- **使用目标目录里的库**：不搬运、不合并；目标没有库时会新建空库。

**确认后立即重启 DSH。** 重启前仍写旧目录，复制后的新增记忆和设置不会同步过去。原目录不会自动删除。重启后核对位置、记忆和模型状态，再为新库创建备份。

## 4. 检查与安装更新

在「设置 → 更新设置」选择自动来源或指定 GitHub、CNB。自动检查默认开启，启动时检查，随后每 12 小时检查一次。关闭后可手动检查。检查不等于安装：先保存工作、备份记忆库，确认后才下载、校验并安装，重启 DSH 生效。

## 5. 配置速查

默认库为 `$DSH_HOME/memweave/memweave.db`。未设置 `DSH_HOME` 时，宿主目录默认为用户主目录下的 `.dsh`。

- **定位数据库**：插件显式 `dataDir` → `$DSH_HOME/memweave-location.json` 指向的位置 → 默认目录。不能在 `settings.json` 中改 `dataDir`。
- **普通设置**：内置默认值 → Cordis 插件 `config` → 当前数据目录的 `settings.json`，后者覆盖前者。「恢复默认」以插件配置和内置默认值为准。更新偏好另存于 `update-settings.json`。若界面提示仅内存生效，重启会丢失本次修改。
- **向量来源**：不会跨来源拼接地址和密钥。插件显式关闭优先；历史自动发现的配置不应视为对远程服务的授权。详见 [隐私与安全](./PRIVACY.md)。

以下是当前库 `settings.json` 的局部示例，合并到已有设置即可。插件配置结构见 [cordis.patch.yml](../cordis.patch.yml)，内置默认值见 [defaultConfig()](../src/host/service.ts)。

```json
{
  "write": { "autoMemory": false },
  "quote": { "enabled": false, "indexDays": 90 },
  "privacy": { "recallPolicy": "filter" }
}
```

### 常用键

| 键 | 默认值 | 用途 |
| --- | --- | --- |
| `promptLang` | `zh` | 提示词与界面语言，可选 `en` |
| `strict` / `write.autoMemory` | `false` / `true` | 严格审批 / 自动记忆 |
| `persona.enabled` / `persona.applyNextSession` / `persona.order` | `true` / `true` / `auto` | 人格注入、下次会话生效、排列策略 |
| `profile.injectToS2` | `true` | 首轮快照加入画像摘要 |
| `budget.snapshotMaxChars` / `budget.deltaMaxChars` / `budget.recallMaxChars` | `6000` / `1800` / `2000` | 快照、增量、召回字符预算 |
| `memory.hitTopK` / `budget.recallMaxItems` | `8` / `8` | 检索条数与注入条数上限，召回注入取较小值 |
| `budget.totalWarnChars` / `budget.personaWarnOnly` | `10000` / `true` | 总量告警阈值、人格超限只告警 |
| `recall.routes` / `recall.rrfK` | `[keyword, link, semantic]` / `60` | 召回路径与排名融合常数；列出语义路不代表模型已就绪 |
| `recall.weights.keyword` / `.semantic` / `.link` | `1.0` / `0.8` / `0.5` | 关键词、语义、关联权重 |
| `recall.semanticMinScore` / `recall.synonymsFile` | `0.42` / 空 | 语义相似度下限、同义词 JSON 路径 |
| `embedding.enabled` | 未显式关闭 | `false` 关闭语义检索；HTTP 服务需 `embedding.baseUrl`、`embedding.model`、`embedding.dimensions` |
| `lifecycle.decayFloor` / `lifecycle.coldMemoryMonths` | `0.1` / `6` | 衰减下限、冷记忆月数 |
| `emotion.enabled` / `emotion.residue.enabled` | `true` / `true` | 情绪标记与强情绪残响 |
| `promise.enabled` / `promise.affectRelation` | `true` / `true` | 约定提醒与结算后的关系联动 |
| `dream.enabled` / `dream.idleMinutes` | `true` / `180` | 空闲整理及等待分钟数 |
| `dream.timezone` / `dream.peakHours` | `Asia/Shanghai` / `[[9,12],[14,18]]` | 整理避开的活跃时段及其时区 |
| `governance.autoAcceptLowRisk` / `governance.undoWindowHours` | `true` / `24` | 低风险自动通过、撤销窗口（小时） |
| `governance.requireConfirmFor` | `[rules, soul, persona, delete]` | 需人工确认的类别，不会给 AI 额外权限 |
| `governance.turnNotice.enabled` | `true` | 本会话轮后通知 |
| `privacy.recallPolicy` | `redact` | 召回脱敏；`filter` 排除敏感条目 |
| `mirror.enabled` / `mirror.rebuildDebounceMs` / `mirror.maxFileKb` | `true` / `60000` / `25` | Markdown 镜像、重建防抖、单文件大小上限 |

`lifecycle.halfLifeDays` 以天为单位：`topic` 30、`fact` 90、`project` 180、`user` / `soul` / `lesson` 365、`rules` 0（不衰减）。

### 环境变量

| 变量 | 用途 |
| --- | --- |
| `MEMWEAVE_VECTOR_BACKEND=off` | 禁用向量后端 |
| `MEMWEAVE_SQLITE_VEC_PATH` | 指定可信的 sqlite-vec 扩展文件 |
| `MEMWEAVE_EMBEDDING_DISCOVERY` | 启动自动探测默认关闭，设 `1` 可在满足条件时探测回环服务；显式 `0` 也会阻止手动重新探测 |
| `MEMWEAVE_EMBEDDING_BASE_URL` / `MEMWEAVE_EMBEDDING_MODEL` / `MEMWEAVE_EMBEDDING_DIMENSIONS` | 指定探测用的回环地址、模型和维度，不用于自动发现远程服务 |
| `MEMWEAVE_EMBEDDING_LOCAL_URLS` / `MEMWEAVE_OLLAMA_URL` / `MEMWEAVE_LMSTUDIO_URL` | 自定义本机探测候选地址 |
| `MEMWEAVE_EMBEDDING_API_KEY` / `OPENAI_API_KEY` | 有条件使用的服务凭据，不会仅凭密钥自动连接云端，见隐私说明 |
| `MEMWEAVE_MODEL_ENDPOINT` | 自定义本地模型下载源 |
| `MEMWEAVE_DATA` | 运维脚本 `weave.mjs` 的数据目录，不是插件的目录开关 |

## 6. AI 工具与命令行

| 用途 | 工具 |
| --- | --- |
| 写入 | `weave_remember`、`weave_extract`、`weave_promise`、`weave_annotate` |
| 检索 | `weave_recall`、`weave_read`、`weave_similar`、`weave_quote` |
| 整理 | `weave_backlog`、`weave_distill`、`weave_consolidate` |
| 治理 | `weave_pending`、`weave_resolve`、`weave_restore`、`weave_forget`、`weave_revise`、`weave_audit` |
| 人格与画像 | `weave_persona`、`weave_preset`、`weave_profile`、`weave_user_profile` |
| 查看数据位置 | `weave_home` |

工具名不代表 AI 有权执行所有操作。`weave_extract` 需要宿主提供 LLM，不可用时可改用 `weave_remember`。`weave_distill` 归纳覆盖不足时默认保留原条目；需要审批时转为候选。

在对话中直接输入命令，例如 `/weave status`。其他子命令：`reload`、`preset <id>`、`strict on`、`strict off`、`dream`。

在源码仓库中运行以下脚本。可用 `--data <dir>` 指定数据目录；`lib/` 不存在时会先自动构建。先用 `status` 核对目标库，`render` 会打印注入正文，勿直接公开输出。

```bash
node scripts/weave.mjs status
node scripts/weave.mjs render
node scripts/weave.mjs persona show
node scripts/weave.mjs persona diff
node scripts/weave.mjs persona restore <version>
node scripts/weave.mjs reset  # 需手输 RESET，重置前先备份
```
