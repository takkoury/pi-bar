# pi-bar

[Pi](https://pi.dev) 的双行状态栏与终端扩展集。状态栏集中显示 Git、模型、上下文用量和任务进度，布局随终端宽度自动调整。

![pi-bar 双行状态栏：第一行显示 Git 状态和模型，第二行显示上下文、用量、费用及任务指标。图中同时启用了 Fast 和 Persistent。](assets/pi-bar-persistent.png)

[安装](#安装) · [命令与快捷键](#命令与快捷键) · [状态栏](#状态栏) · [终端交互](#终端交互) · [Fast 与 Persistent](#fast-与-persistent) · [配置](#配置) · [开发指南](CONTRIBUTING.md)

## 安装

需要 Pi 和 Git，无需构建。若通过 Node.js 运行 Pi 1.10.0，需使用 Node.js 22.19 或更高版本。

```sh
pi install git:github.com/takkoury/pi-bar
```

重启 Pi，或在空闲时执行 `/reload`。默认加载全部六个扩展，也可以[按项目选择扩展](#选择扩展)。

- 仅安装到当前项目：`pi install --local git:github.com/takkoury/pi-bar`
- 临时试用，不写入配置：`pi -e git:github.com/takkoury/pi-bar`

## 命令与快捷键

| 功能                              | 操作                                     | 说明                                      |
| --------------------------------- | ---------------------------------------- | ----------------------------------------- |
| [双行状态栏](#状态栏)             | `/footer [on\|off]`                      | 在 pi-bar 和 Pi 默认状态栏之间切换        |
| [后台任务提醒](#后台任务提醒)     | `/notify [on\|off]`                      | 切换终端失焦时的任务结束提醒              |
| [本地文件链接](#本地文件链接)     | <kbd>Ctrl</kbd> + 单击                   | 用默认应用打开助手回复中的本地文件        |
| [编辑上一轮请求](#编辑上一轮请求) | <kbd>F2</kbd> 或 `/edit-last`            | 回到请求前的会话节点，将原文放回输入框    |
| [Codex Fast](#codex-fast)         | <kbd>F3</kbd> 或 `/fast on\|off`         | 切换 Fast，或使用 `/fast <提问>` 单次启用 |
| [Persistent](#persistent)         | <kbd>F4</kbd> 或 `/persistent [on\|off]` | 在 GPT-6.3 Astra 上切换 Persistent        |

`/footer`、`/notify` 和 `/persistent` 不带参数时切换当前状态。单独执行 `/fast` 显示用法。

## 状态栏

状态栏位于输入框下方。终端变窄时，优先保留 Git 警告、模型名和任务进度。

- **第一行**：左侧显示仓库、分支、文件改动和上游同步状态；右侧显示服务商、模型和 Thinking 等级。
- **第二行**：左侧显示上下文占用、Token 用量、缓存读取比例和费用；右侧显示任务状态、耗时和输出速度。

### Git 状态

`clean` 表示工作区无改动，`synced` 表示当前分支与上游指向同一提交。两者独立：截图中的 `9 modified · 5 untracked · synced` 表示提交已同步，本地仍有改动。窄屏下的 `dirty` 按文件去重。

- **本地**：每 5 秒检查一次，并在切换分支、工具执行结束和任务结束时刷新。
- **远端**：默认每 3 分钟执行一次后台 `git fetch`，只更新当前上游在 `refs/remotes/` 下的跟踪引用，不合并、不推送、不修改工作区。设置 `PI_OFFLINE=1` 可关闭抓取。
- **数据时效**：`remote cached` 表示使用本地缓存比较提交，`remote stale` 表示远端信息可能已过期。抓取失败后自动延长重试间隔。

### 用量与计时

| 指标     | 截图示例                    | 统计口径                                                            |
| -------- | --------------------------- | ------------------------------------------------------------------- |
| 上下文   | `62.6k` / `272k` · `23%`    | 当前占用量与窗口容量之比。达到 70% 时变黄，90% 时变红               |
| 会话用量 | `↑231.8k ↓12.4k` · `$2.711` | 累计输入、输出和费用，包含其他分支和辅助调用                        |
| 缓存读取 | `cache 100%`                | 最近一次主模型响应的 `cacheRead / (input + cacheRead + cacheWrite)` |
| 任务耗时 | `20s`                       | 从任务开始到结束的总时间，包含工具执行、等待和重试                  |
| 输出速度 | `15tk/s`                    | 输出 token 数除以模型请求耗时，不包含工具执行时间                   |

进行中显示最近一次响应的速度，完成后按总输出量和总请求时长计算平均速度。暂无数据、中止或出错时显示 `—`。

## 终端交互

### 编辑上一轮请求

当 Pi 空闲且没有排队消息时，在空输入框按 <kbd>F2</kbd> 或执行 `/edit-last`。Pi 会退回到当前分支最近一次用户请求之前，并将原文放回输入框。修改后手动发送即可创建新分支，原对话仍可通过 `/tree` 访问。

如果已有草稿，或上一轮请求含图片等附件，pi-bar 会保留输入内容和会话位置。

> [!IMPORTANT]
> 此操作只回退对话，不会撤销已执行的命令或文件修改。

### 本地文件链接

助手回复完成后，按住 <kbd>Ctrl</kbd> 单击路径即可打开文件。部分 macOS 终端使用 <kbd>Cmd</kbd>。

- Pi 1.11.0 起，标准 Markdown 文件链接由 Pi 处理。开启 `markdown.showLinkUrls` 时，可看到原始相对路径和行号。旧版 Pi 由 pi-bar 补全链接。
- pi-bar 还会链接正文和行内代码中的文件路径，并支持 `src/footer.ts:42:3`、`src/footer.ts:42-70` 和 `src/footer.ts#L42-L70` 等位置标注。点击时打开文件，不自动跳行。
- 相对路径以 Pi 的工作目录为基准。pi-bar 只链接实际存在的文件，不递归搜索，不改写代码块或工具日志。在 Windows Terminal 中使用 WSL 时，pi-bar 会将文件路径转换为 Windows 地址。
- 路径含空格时使用 Markdown 行内代码。终端需支持 OSC 8 并允许打开 `file://` 链接。

### 后台任务提醒

任务完成或出错时，如果终端仍在后台，pi-bar 发送一次响铃信号（BEL）。有重试或排队消息时，等整项任务结束再提醒。提前切回终端或主动中止任务时不提醒。

终端需支持焦点报告和响铃。声音、标签页标记或任务栏闪烁由终端配置决定。

## Fast 与 Persistent

**Fast** 提高模型请求的优先级，**Persistent** 为长任务提供时间预算。两者默认关闭，可独立启用，也可在 Codex 上同时使用。

开关设置从下一次模型请求起生效。切换到不支持的模型时，对应功能暂停，切回后恢复。新会话或 `/reload` 后两个开关均重置。

### Codex Fast

仅适用于 `openai-codex`。Fast 将请求的 `service_tier` 设为 `priority`，不改变模型或 Thinking 等级。实际可用性和额度消耗取决于模型和账户。

```text
/fast 检查最近一次提交，列出可能影响向后兼容性的改动。
```

- **本次提问**：使用 `/fast <提问>`，只支持文本。模型调用工具后继续回答时，仍使用 Fast。Pi 忙碌时提问会排队，不影响当前任务。
- **后续请求**：按 <kbd>F3</kbd> 或执行 `/fast on` 开启 Fast，支持带图片的提问。只有为后续请求开启 Fast 时，模型名前才会显示 ⚡。

<details>
<summary>排队、编辑与批量发送</summary>

Pi 会把从队列取回的提问与已有草稿合并。重发时，仅开头的 `/fast` 作为命令生效。如果没有通过 <kbd>F3</kbd> 或 `/fast on` 开启 Fast，删除前缀即可按普通方式发送。若剩余文本以 `/` 或 `!` 开头，请先调整开头，避免被 Pi 解释为命令。

当 `followUpMode` 为 `all` 时，多条排队提问可能共用一次请求。按次使用 Fast 时，整批提问都必须通过 `/fast` 发送，否则该请求按普通优先级处理。若在排队后切换到其他服务商，提问仍按原文发送，但不使用 Fast。

在 Pi 1.9.1 中，取回消息后立即撤销可能显示 `[pi-bar-fast-…]: <>` 队列标记。再次撤销即可恢复原草稿。

</details>

### Persistent

需要多轮执行、排错和验证时，可按 <kbd>F4</kbd> 或执行 `/persistent on` 启用 Persistent。仅支持以下两个模型：

- `openai-codex/gpt-6.3-astra`：pi-bar 在请求中加入适配 Pi 的 Persistent 指令和 24 小时预算。每满 12 小时，在下一次请求时刷新预算。无需安装 Codex CLI。
- `openai/gpt-6.3-astra`：使用 Responses API 原生的 [Persistent reasoning](https://developers.openai.com/api/docs/guides/persistent-reasoning) 和托管的 `clock` 工具，由服务端计时，时限设为 24 小时。

**推理等级**：Persistent 与固定 Thinking 等级互斥。开启期间锁定等级，暂停时解除锁定。关闭后恢复原等级，不改写 Pi 的默认设置。使用 `/thinking` 或默认快捷键 <kbd>Shift</kbd> + <kbd>Tab</kbd> 调整等级前，请先关闭 Persistent。

**状态标识**：Thinking 等级与 Pi 默认输入框边框同色。开启 Persistent 后，两处同步变蓝，`[persistent]` 替代固定等级。终端变窄时，先隐藏服务商，再将 `[persistent]` 缩为 `♾️`，最后才精简 Git 信息。同时开启 Fast 时，模型名会保留闪电标记，如 `⚡gpt-6.3-astra♾️`。

使用 Persistent 可能消耗更多额度。任务可提前完成，结束后不会自动重启。`/persistent off` 只关闭 Persistent；要中断当前任务，请按 <kbd>Esc</kbd>。

## 配置

### 选择扩展

运行 `pi config` 修改个人配置，或在项目目录运行 `pi config --local` 修改项目配置。在 pi-bar 的 **Extensions** 下选择要加载的扩展，保存后执行 `/reload`。

也可直接编辑 `.pi/settings.json`。以下配置在当前项目中仅启用状态栏和后台提醒：

```json
{
  "packages": [
    {
      "source": "git:github.com/takkoury/pi-bar",
      "extensions": ["src/footer.ts", "src/notify.ts"]
    }
  ]
}
```

如果已有 `packages` 数组，请合并对应条目。Pi 仅在受信任的项目中加载项目级配置。完整入口见 [package.json](package.json) 的 `pi.extensions`。

### 环境变量

在启动 Pi 前设置：

| 变量                           | 作用                                                   |
| ------------------------------ | ------------------------------------------------------ |
| `PI_OFFLINE=1`                 | 启用 Pi 离线模式，同时禁止状态栏在后台执行 `git fetch` |
| `PI_STATUSLINE_NO_ANIMATION=1` | 关闭任务状态符号的动画，保留计时器更新                 |
| `PI_HYPERLINKS=1`              | 终端支持 OSC 8 但 Pi 未自动识别时，手动启用超链接      |

### 兼容性

- **Windows Terminal / WSL**：Windows 与 WSL 的 Pi 安装相互独立。WSL 标签页通过 `wslpath` 转换文件路径。响铃方式可在 Windows Terminal 配置文件的「高级 → 铃声通知样式」中设置。
- **tmux**：使用后台提醒时需启用 `set -g focus-events on` 并允许响铃。
- **其他扩展**：关闭状态栏不影响其余五项功能。已有扩展接管输入框时，pi-bar 保留其边框和按键处理；Persistent 通过 Pi 的等级变更事件恢复原等级。

## 更新与卸载

- 更新：`pi update git:github.com/takkoury/pi-bar`
- 卸载：`pi remove git:github.com/takkoury/pi-bar`（项目级安装需加 `--local`）

操作后重启 Pi 或执行 `/reload`。从使用 `src/index.ts` 的旧版升级时，请重新检查扩展选择。旧命令 `/bar` 已更名为 `/footer`。

## 开发与贡献

在仓库根目录执行 `pi -ne -e .` 可单独加载本地源码。依赖配置、模块说明和测试流程见 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 许可

本项目采用 [MIT + NO CLAUDE（MITNC-1.0）](LICENSE) 许可。
