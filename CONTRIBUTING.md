# 开发与维护

安装和日常使用见 [README](README.md)。Pi 直接加载 TypeScript 源码，无需编译。

## 准备环境

准备 Git 和目标版本的 Pi。Node.js 须同时满足本包（22.18+）和 Pi 的要求。例如，Pi 1.12.0 要求 Node.js 22.19+。

```sh
npm ci --legacy-peer-deps
```

Pi 提供的 `pi-ai`、`pi-coding-agent` 和 `pi-tui` 只声明为 `peerDependencies`。为便于类型检查和测试，将**同一份 Pi 安装**中的三个包链接到本地 `node_modules`，不复制或改写宿主文件。以下示例用于新开发目录，请替换示例路径。

**Windows PowerShell**

```powershell
$hostPackages = "C:/path/to/pi/node_modules/@earendil-works"
New-Item -ItemType Directory -Force node_modules/@earendil-works | Out-Null
foreach ($name in "pi-ai", "pi-coding-agent", "pi-tui") {
    New-Item -ItemType Junction -Path "node_modules/@earendil-works/$name" -Target "$hostPackages/$name"
}
```

**macOS / Linux**

```sh
host_packages="/absolute/path/to/pi/node_modules/@earendil-works"
mkdir -p node_modules/@earendil-works
for package in pi-ai pi-coding-agent pi-tui; do
  ln -s "$host_packages/$package" "node_modules/@earendil-works/$package"
done
```

运行 `npm ls --depth=0` 核对三个包的版本和链接，再运行 `npm run check`。重新执行 `npm ci` 后需要重建链接。Pi 升级后若出现 `MODULE_NOT_FOUND`，先检查链接是否仍指向已移除的旧版本。

## 本地试用

在仓库根目录执行 `pi -ne -e .` 加载整包，或用 `pi -ne -e ./src/file-links.ts` 单独试用一个入口。`-ne` 禁用自动加载的扩展，避免与已安装的版本或其他状态栏冲突。

长期试用可先停用重复的安装，再用 `pi install <仓库绝对路径>` 直接引用本地源码。修改后在 Pi 空闲时执行 `/reload`。

## 代码导览

入口以 [package.json](package.json) 的 `pi.extensions` 为准。每个入口默认导出自己的注册函数。入口之间不互相加载，通过 Pi 事件或状态通信。共享代码放在普通模块中。

| 模块                                             | 职责                                                                       |
| ------------------------------------------------ | -------------------------------------------------------------------------- |
| [footer.ts](src/footer.ts)                       | 连接 Pi 事件。状态栏实例独立管理缓存、计时器、订阅和 Git 进程              |
| [git.ts](src/git.ts)                             | 监控工作区、识别上游、安排刷新和失败重试                                   |
| [git-process.ts](src/git-process.ts)             | 限制 Git 进程时间和输出，取消时终止进程树                                  |
| [metrics.ts](src/metrics.ts)                     | 累计会话用量，按分支恢复任务计时。速度计算排除工具时间                     |
| [render.ts](src/render.ts)                       | 只读快照，清理终端控制字符，按可见宽度输出两行                             |
| [notify.ts](src/notify.ts)                       | 监听 TUI 焦点并响铃，静音期间仍跟踪焦点                                    |
| [file-links.ts](src/file-links.ts)               | 仅在助手回复结束后改写显示，保留代码块和原文结构                           |
| [edit-last.ts](src/edit-last.ts)                 | 通过会话树取回上一轮请求，保护草稿和附件                                   |
| [fast.ts](src/fast.ts)                           | 根据交付的消息判断是否使用单次 Fast。共享状态键见 [codex.ts](src/codex.ts) |
| [persistent.ts](src/persistent.ts)               | 管理 Persistent 开关、模型适用范围和 Thinking 等级锁定，按服务商分派请求   |
| [persistent-codex.ts](src/persistent-codex.ts)   | 适配 Codex 的 Persistent 指令、预算和推理配置，在原位置回放历史指令        |
| [persistent-api.ts](src/persistent-api.ts)       | 配置 OpenAI Responses API 原生 Persistent，补回 Pi 未保留的计时项          |
| [persistent-editor.ts](src/persistent-editor.ts) | 同步默认输入框边框色，在 Pi 处理快捷键或 `/thinking` 前提示锁定            |

### 跨模块约定

- **任务结束**　`agent_end` 后仍可能重试或继续处理队列。等 `agent_settled` 再结算计时、发送提醒、清除单次 Fast 和本次 Persistent 预算。任务记录沿用 `pi-bar:task:v1`，修改格式时兼容旧记录。
- **运行范围**　print、JSON 和 RPC 模式不安装状态栏、不监听焦点、不轮询 Git、不写入任务记录。`/footer off` 不影响计时、提醒、Fast 或 Persistent。反复开启不得重复订阅。
- **Persistent**　Codex CLI 0.177.3 使用 `reasoning.effort: "disabled"` 和 Persistent 指令，不直接发送 `"persistent"`。pi-bar 只在出站请求中加入这些指令，无需本地安装 Codex CLI。OpenAI API 则使用 `reasoning.experimental.persistent` 和托管 `clock`，不能同时指定固定档位，注意移除 Pi 通过 `configuration_update` 发送的 effort。Pi 切模型时会先设置 Thinking 等级，再发出 `model_select`。按服务商记住锁定前的等级，避免 `thinking_level_select` 把新模型的设置回滚。
- **请求回放**　切换模型只暂停，不清空回放记录。Codex 续期时追加预算，不挪动旧指令。用会话节点 ID 区分 `/tree` 原样重发的提问，再校验请求前缀，防止压缩后错用旧位置。OpenAI 的 `response.completed` 和 `response.incomplete` 都可能包含下轮需要的计时项。
- **后台抓取**　只更新当前上游在 `refs/remotes/` 下的跟踪引用。本地上游和其他命名空间只读。保留 `PI_OFFLINE`、非交互认证、超时、输出上限及失败退避。禁止自动 pull、push 或 prune。
- **显示**　保留字面括号、颜色分工和 `PI_STATUSLINE_NO_ANIMATION=1`。组内用单空格分隔，工作中的速度数字右对齐，至少预留三位。上下文条按宽度使用 8、6 或 4 格，未知值显示 `?`。窄屏优先保留 Git 警告。背景由终端和 Pi 控制。

## 验证与提交

在对应的 `test/*.test.ts` 中补充回归用例。用注入的执行器和时钟测试 Git 与计时逻辑。布局测试检查最终文本和 ANSI 输出，避免依赖内部布局候选。

```sh
npm run format
npm run check
git diff --check
```

`check` 依次检查 Prettier、TypeScript 和 Node.js 测试。测试不调用收费模型。真实 Git 用例只使用临时目录和本地远端。Windows 进程测试需要 Git for Windows 提供的 shell。

[GitHub Actions](.github/workflows/ci.yml) 在推送到 `main` 或创建、更新 PR 时运行同一套检查，覆盖 Ubuntu（Node.js 22）和 Windows（Node.js 24）。CI 临时安装同一版本的三个 Pi 包。升级测试用的 Pi 时，修改工作流中的 `PI_VERSION` 即可，无需更改项目的 `peerDependencies` 或锁文件。

按改动范围补充验证。

- **新增入口**　单独加载，并确认可在 `pi config --local` 独立勾选。
- **显示变化**　在真实 Pi 中检查深浅主题、窄屏、工作中与结束后的状态、`/footer` 和 `/reload`。明显变化时更新 [终端截图](assets/pi-bar-persistent.png)，仅截取输入框和状态栏，避开私人对话。
- **Persistent**　检查 F4、`/thinking`、切换模型及 Bash 边框。保留 Pi 默认编辑器实例，不用会话消息重建输入历史。用 `/reload` 后的方向键检查普通提问、Bash 和扩展命令能否取回。
- **后台提醒**　在支持焦点报告和响铃的终端中分别检查常规和全屏模式。切到后台后任务结束只提醒一次，关闭状态栏后也一样。前台、提前切回、主动中止和 `/notify off` 均应静音。
- **打包清单**　运行 `npm pack --dry-run`，核对源码、文档和预览图，排除测试、个人配置和开发产物。

提交前核对差异，不提交 `.pi/` 配置、依赖链接或本机环境文件。使用 UTF-8 和 LF，遵循 [.editorconfig](.editorconfig) 与 Prettier 配置。
