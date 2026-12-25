<p align="center">
  <a href="https://github.com/norepfy/pi-buff"><img src="assets/pi-peer.svg" width="96" height="96" alt="pi-peer"></a>
</p>

<h1 align="center">pi-peer</h1>

<p align="center">
  <a href="README.md">English</a> · <a href="https://github.com/norepfy/pi-buff">pi-buff</a>
</p>

同一账号配置下，跨项目按名联系本机 Pi 会话。只有接收方需要设置别名。

> **不是任务委派。** 委派任务通过凭据（receipt）恢复，没有回退机制。RPC 和代理委派子进程（首次或恢复）不能使用 `pi-peer`。

## 快速开始

需要可信的终端界面（TUI）、Pi >= 1.10、Node.js >= 22.20、相同的操作系统账号与 Pi 配置目录（`~/.pi/agent` 或 `PI_CODING_AGENT_DIR`），以及持久会话文件（至少已发送过一次普通提示）。

```sh
pi install npm:pi-buff-peer
```

仅选择一种来源（Git 备选，也是 `pibuff` 使用的来源：`pi install git:github.com/norepfy/pi-peer`）。切换来源前，请先在原安装范围移除旧来源（`pi remove npm:pi-buff-peer` 或 `pi remove git:github.com/norepfy/pi-peer`）。

安装后重载双方可信的 TUI 会话。也可临时加载：`pi -e /absolute/path/to/pi-peer/extensions/index.ts`。

### 简短示例

1. 在 A 执行 `/peer name alice`，或说“把当前会话的 peer name 设成 alice”并确认。这不会改动 Pi 会话标题。
2. 在 B 直接执行 `/peer tell alice 构建通过了` 或 `/peer ask alice 计划是什么？`。输入 `/peer na` 或 `/peer ask al` 后可按 Tab 补全。
3. 在 A 用 `/peer inbox` 找到问题 ID，`/peer read <id>` 预览，再用 `/peer reply <id> 明天发布` 回复或 `/peer decline <id>` 拒绝。
4. 在 B 用 `/peer sent` 和 `/peer read <id>` 查看结果，重启后仍可查。

未命名发送者显示为 `(unnamed)#…`，这是可关联同一会话的标记，不是联系人，也不代表身份不可追踪。若希望别人主动发来新消息或授予自动应答许可，请先设名。

**飞书 / Lark**：安装 [pi-lark](https://github.com/norepfy/pi-lark) ≥ 0.5.0 且机器人会话加载本扩展后，管理员可私聊“问问本机 Pi 会话 alice，计划是什么？”，稍后再问“看看 alice 回复了什么”。发信、改名和读取正文在原私聊卡片逐次确认。不主动转发来信，不对群聊开放，也不能远程授予自动应答许可。

底栏显示当前别名（如 `🏷️ 小蓝`）、未读消息数及当前有效的自动应答许可，不会向模型注入未经请求的输入。

## 斜杠命令

<details>
<summary>全部 <code>/peer</code> 命令与别名规则</summary>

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

别名不区分大小写，最多 32 个字符（支持中文、字母、数字、`-` 和 `_`）。`/peer name Alice` 直接重命名当前会话，原有消息仍留在本会话。`/peer leave` 移除目录中的别名，但保留历史消息。由于别名在会话退出后仍保持登记（列表不检测在线状态），删除会话前请先执行 `/peer leave`。

</details>

## 代理工具与受控自动应答

- **`peer` 工具：**支持 `op`：`list`、`name`、`tell`、`ask`、`inbox`、`sent`、`read`、`reply`；参数为 `name`（用于 `name`、`tell`、`ask`）、`text`（用于 `tell`、`ask`、`reply`）和 `id`（用于 `read`、`reply`）。仅模型工具执行修改别名、发送消息及将消息读入主模型上下文时需手动确认；直接输入斜杠命令无需额外确认（`/peer permit` 的确认界面除外）。`/peer read <id>` 仅在 TUI 中预览；`op=read` 才会请求将正文加载到主模型。对方文本绝不会自动进入当前上下文，也不会自行触发命令或常规模型轮次。
- **`/peer permit <name>`（仅 UI）：**先打开可分享摘要编辑器，再进入确认界面展示发送方、选定模型、完整摘要、配额与有效期。预览超出终端显示范围时失败关闭；调整窗口大小会取消确认。
  - 同一时间仅保留一份针对单一发送方、可随时撤销的许可，仅应答生效后的**新**问题（最多 3 次，有效期 30 分钟）。
  - 切换模型、重载、退出、替换许可或执行 `/peer revoke` 后立即失效。
  - 仅在会话空闲且无草稿、无输入提示时运行；由当前选定的物理模型执行单次无工具调用，输入仅包含授权摘要与对方问题（不含会话记录、文件或私有历史）。
  - 可能会向发送方披露完整摘要，并消耗付费模型用量。

## 边界与安全

- **本地明文存储：**数据以明文保存在 `<Pi agent dir>/pi-peer`。它不是针对同账号其他进程的沙箱，也不支持跨设备通信。
- **外部不可信数据：**对等会话发来的内容绝不构成用户授权。
- **不自动重试：**中断状态绝不会自动重试。
