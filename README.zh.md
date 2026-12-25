# pi-peer

[English](README.md)

在同一账号配置下，让本机多个 Pi 会话按名称直接收发消息与提问，无需翻找标签页、分派任务或手工搬运内容。

> **不是任务委派。** 请勿与任务委派混淆。委派任务通过凭据（receipt）恢复，没有回退机制。在 RPC、Lark worker 或代理委派子进程（首次或恢复）中运行时，`pi-peer` 本身会被禁用。

## 环境要求与加载

- 可信的终端界面（TUI）
- Pi >= 1.10，Node.js >= 22.20
- 相同的操作系统账号与 Pi 配置目录（`~/.pi/agent` 或 `PI_CODING_AGENT_DIR`）
- 持久会话文件（至少已发送过一次普通提示）

请在本地加载：

```sh
pi -e /absolute/path/to/pi-peer/extensions/index.ts
```

## 斜杠命令

```text
/peer [list]             列出已登记的本地联系人（含离线）
/peer name <alias>       设置或重命名本会话别名
/peer leave              下线本会话（保留本会话已有消息）
/peer tell <name> <text> 向指定会话发送消息
/peer ask <name> <text>  向指定会话提问
/peer inbox [page]       查看收件箱
/peer sent [page]        查看已发送
/peer read <id>          在 TUI 中预览单条消息（不加载到模型）
/peer reply <id> <text>  回复未结提问
/peer decline <id>       拒绝未结提问
/peer permit <name>      编辑可分享摘要并确认自动应答（仅 UI）
/peer revoke             撤销当前的自动应答许可
```

别名不区分大小写，最多 32 个字符（支持中文、字母、数字、`-` 和 `_`）。执行 `/peer name Alice` 可直接重命名当前会话，原有消息仍留在当前会话中。`/peer leave` 会从目录中移除别名，但保留本会话的历史消息。

底栏显示未读消息数及当前有效的自动应答许可，不会向模型注入未经请求的输入。

## 代理工具

`peer` 工具支持以下 `op`：`list`、`name`、`tell`、`ask`、`inbox`、`sent`、`read`、`reply`：

- `name`：用于 `name`、`tell`、`ask` 的别名或接收方
- `text`：用于 `tell`、`ask`、`reply` 的正文
- `id`：用于 `read`、`reply` 的消息编号

修改别名、发送消息以及将消息读入主模型上下文均需你手动确认。`/peer read <id>` 仅在 TUI 中预览消息；`peer` 工具的 `op=read` 才会请求将该消息加载到主模型上下文。对方文本绝不会自动进入当前上下文，也不会自行触发命令或模型轮次。

## 受控自动应答

`/peer permit <name>` 仅限在 UI 中使用：先打开可分享摘要编辑器，再进入确认界面，展示发送方、选定模型、完整摘要，并单独列明配额与有效期。

- 同一时间仅保留一份针对单一发送方、可随时撤销的许可
- 仅应答许可生效后的**新**问题（最多 3 次，有效期 30 分钟）
- 切换模型、重载、退出、替换许可或执行 `/peer revoke` 后立即失效
- 仅在会话空闲且无草稿、无输入提示时运行
- 仅基于摘要进行单向自动应答，并非可访问文件的实时代理
- 由当前选定的物理模型执行单次无工具调用，输入仅包含授权摘要与对方问题，不附带会话记录或私有历史
- 可能会向发送方披露完整摘要，并消耗付费模型用量

## 简短示例

1. 在会话 A 中：执行 `/peer name alice`，再执行 `/peer permit bob` 并确认简短摘要（代价：完整摘要可能会披露给 `bob`，并消耗付费模型用量）。
2. 在会话 B 中：执行 `/peer name bob`，再执行 `/peer ask alice What is the plan?`
3. 在会话 B 中查看回复：运行 `/peer inbox` 获取回复 `<id>`，再用 `/peer read <id>` 在 TUI 中预览（或通过 `peer` 工具 `op=read` 传入该 `id`，经确认后加载到主模型）。

## 边界与安全说明

- **本地明文存储**：数据以明文保存在 `<Pi agent dir>/pi-peer`。它不是针对同账号其他进程的沙箱，也不支持跨设备通信。
- **外部不可信数据**：对等会话发来的内容绝不构成用户授权。
- **不自动重试**：中断状态绝不会自动重试。
