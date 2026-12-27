# Quota Relay 操作手册

[返回项目首页](../README.md) · [下载插件](https://github.com/Raven49963/quota-relay/releases/latest) · [反馈问题](https://github.com/Raven49963/quota-relay/issues)

Quota Relay 每次处理一棒。你可以先查看下一棒的候选引擎，再启动执行。若要自动推进，需要自己启用定时任务。

## 1. 安装和首次打开

准备 Node.js 20 或更高版本、Git 和至少一个已登录的编程 CLI。看板需要能运行 MCP Apps 的 Antigravity。下载插件 ZIP 并解压，在含有 <code>plugin.json</code> 的目录中执行以下命令。

~~~sh
agy plugin validate --strict .
agy plugin install .
~~~

重新打开 Antigravity，在侧边栏选择 Quota Relay，或在对话中输入“打开 Quota Relay 看板”。顶部语言选择器支持简体中文、English、日本語、한국어、Español 和 Français，部分翻译缺失时使用英文。**操作手册** 页提供速查和本文档的入口。

## 2. 读懂额度卡片

**ChatGPT Pro 是否有 5 小时限制？** 请看当前账号的 CLI 返回值。工具不会按套餐名推断，也不会把没读到额度解释成无限。若你看到“未报告 5h 窗口”，请继续查看下方的周额度或共享计费说明。即使没有 5 小时窗口，服务商仍可能施加其他限制。

| 卡片内容 | 如何判断下一棒 |
| --- | --- |
| 5h 百分比，可附周进度条 | 普通任务默认要求 5h 剩余至少 20%，审查任务至少 10%。若还有周窗口，周剩余也须达到 5%。 |
| 未报告 5h 窗口，显示周剩余 | 主进度条表示周剩余。只检查周下限，重置倒计时指向周窗口。 |
| 共享或按量计费 | 探测返回共享池或可用点数信号。没有余额百分比，可能产生费用。可暂停该引擎。 |
| 被动模式 | Claude Code 和 OpenCode 默认不主动查询余额。执行时遇到限流会进入冷却。 |
| 额度未知或仍在探测 | 主动探测引擎不会被派发。检查 CLI 登录状态，点击刷新额度。 |

**混合额度示例**　如果 Gemini 的 5h 剩余 12%，Codex 只报告周剩余 82%，普通任务允许两者时，Gemini 低于下限，Codex 可以接手。若 Codex 周剩余降至 4%，它也会被跳过。没有可用引擎时队列等待，下一次试算或执行再判断。

默认按最早重置排序，也可以按最高剩余比例或固定顺序选择。任务指定的引擎偏好、模型归属、交叉审查和失败记录都会影响顺序。想让多个引擎接力时，保持模型自动选择，避免把任务限定到单个引擎。

## 3. 从任务到验收

1. **接入仓库**。使用可信、干净的独立 Git 工作区。点击“接入仓库”并填写绝对路径。在“宪法与决策锁”页填写目标、禁止改动的接口和验收条件。保存会更新项目规范的校验值。
2. **新增原子任务**。以“为重试逻辑补充超时测试”为例，允许路径可填 <code>tests/client/**</code>，验收命令可填 <code>npm test</code>。有前置依赖时填写对应任务编号。支持宿主消息的环境还可使用“AI 拆解需求”，请核对生成的命令。
3. **选择模型和推理强度**。日常文档、配置和小测试可从 Low 或 Medium 开始。复杂调试与审查可试 High。不同 CLI 的模型和强度支持范围不同，若指定模型无法启动，先恢复自动选择。
4. **试算路由**。检查下一棒预告、剩余额度和文件范围。试算可以读取本机 CLI 的额度信息，不启动编程任务。
5. **执行与验收**。点击“执行下一棒”。检查 Git 差异、测试结果和“交接审计”。启用交叉审查后，系统会优先选择不同供应商。设计冲突需要人工检查后再点“裁决放行”。

### 权限与数据

- 验收命令会在本机运行。允许路径是事后检查，不能隔离程序或阻止所有写入。受托 CLI 可能将代码和提示发送到对应服务商。
- 成功或部分完成的任务默认可能执行 <code>git add -A</code> 并提交整个工作区。若想先人工验收，使用命令行的 <code>--no-commit</code>。该选项只关闭接力程序的自动提交，仍会启动编程 CLI。
- 项目记录位于 <code>.relay/</code>，包括任务、提示、决策和交接日志。发布前检查其中是否包含私人信息。注册表和额度缓存在 <code>~/.gemini/antigravity/quota-relay-data/</code>。

## 4. 命令行速查

在插件目录执行。把示例路径换成目标仓库绝对路径，含空格时用引号包裹。

~~~sh
node bin/relay.mjs quotas --force
node bin/relay.mjs init /path/to/repo --name my-service --cross-review
node bin/relay.mjs add-task /path/to/repo --title "补充重试测试" --paths "tests/client/**" --verify "npm test" --effort high
node bin/relay.mjs tick /path/to/repo --dry-run
node bin/relay.mjs status /path/to/repo
~~~

确认后执行一棒，保留工作区供人工审核。

~~~sh
node bin/relay.mjs tick /path/to/repo --no-commit
~~~

## 5. 定时执行与排障

- **定时执行**。先手动通过一棒，再运行 <code>node bin/relay.mjs schedule-cmd --interval-min 15</code> 查看计划命令。它只打印示例，需自行注册。示例使用 <code>tick --all</code>，会按注册顺序检查多个项目，每次最多执行一棒。Windows 在任务计划程序中停用 AgentRelayTick，macOS 或 Linux 在 crontab 中删除对应条目。宿主自动化需在宿主内单独关闭。
- **中途限流或超时**。检查工作区和 <code>.relay/handoffs/</code> 下的交接单。命中限流时优先使用可用的重置时间，否则通常冷却 30 分钟。下一次执行再选择引擎。超时也会留下中断记录。检查未完成的修改再继续。
- **路径越界或测试失败**。核对 Git 差异，撤销无关改动或调整任务范围，修复失败原因后重置待办。先在目标仓库手动复现验收命令。
- **看板没有更新**。先刷新额度。更新插件后若仍显示旧界面，请重启 Antigravity 让它重新加载 MCP 服务。无法从面板打开文档时，可直接打开插件目录下的 <code>docs/USER_MANUAL.md</code>。
