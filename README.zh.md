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

需要可信的终端界面（TUI）、Pi >= 1.10、Node.js >= 22.20、相同的操作系统账号与 Pi 配置目录（`~/.pi/agent` 或 `PI_CODING_AGENT_DIR`），并启用会话保存（不要使用 `--no-session`）。

```sh
pi install npm:pi-buff-peer
```

仅选择一种来源（Git 备选，也是 `pibuff` 使用的来源：`pi install git:github.com/norepfy/pi-peer`）。切换来源前，请先在原安装范围移除旧来源（`pi remove npm:pi-buff-peer` 或 `pi remove git:github.com/norepfy/pi-peer`）。

安装后重载双方可信的 TUI 会话。也可临时加载：`pi -e /absolute/path/to/pi-peer/extensions/index.ts`。

### 启动时设名

```sh
pi --peer-name 小蓝
pi --name "登录模块重构" --peer-name backend
```

无需发送第一条提示，其他会话就能按名字联系你。别名与 Pi 的 `--name` 标题互不影响，只在启动时设置一次，重载或切换会话不会重复设置。遇到重名时双方均保留原名。若在 Pi 保存会话前退出，名字会释放；保存后离线仍可收消息。未保存的匿名会话同样无法在退出后恢复：如需稍后收答复，请先发一条普通提示让 Pi 保存会话。重载期间临时名字最多保留 30 秒。

### 简短示例

1. 在 A 执行 `/peer name alice`，或说“把当前会话的 peer name 设成 alice”并确认。这不会改动 Pi 会话标题。
2. 在 B 直接执行 `/peer tell alice 构建通过了` 或 `/peer ask alice 计划是什么？`。输入 `/peer na` 或 `/peer ask al` 后可按 Tab 补全。
3. 问题直接出现在 A 的对话里。用 `/peer tell . 正在查` 报进度、`/peer ask . 哪个版本？` 追问。这里的 `.` 表示沿已有话题交流，即使 B 未命名也可送达。
4. B 用 `/peer reply v2` 答复追问。A 再用 `/peer reply 明天发版` 答复原问题。多条消息待答时选择对应的那条即可；进度和追问不会结束原问题的等待。选择器按提问优先排列，可翻页；即使只剩一条告知，也需选中才会回复。

未命名发送者显示为 `(unnamed)#…`，这是可关联同一会话的标记，不是联系人，也不代表身份不可追踪。若希望别人主动发来新消息或授予自动应答许可，请先设名。

**飞书 / Lark**：安装 [pi-lark](https://github.com/norepfy/pi-lark) ≥ 0.5.0 且机器人会话加载本扩展后，管理员可私聊“问问本机 Pi 会话 alice，计划是什么？”，稍后再问“看看 alice 回复了什么”。发信、改名和读取正文在原私聊卡片逐次确认。不主动转发来信，不对群聊开放，也不能远程授予自动应答许可。

底栏显示当前别名（如 `😎 小蓝`）和有效许可。普通消息直接展示在本地会话，不会触发模型或混入提示词；离线消息在恢复原会话后显示。展开消息可看 ID，历史查询仍可用。

### 让 AI 参与

- **处理提问**：接收方执行 `/peer handle` 并确认本次问题。也可在双方都有名字时，提前用 `/peer allow alice` 允许 alice 的下一个新提问唤起当前会话一次。若已手动回复或拒绝，许可不会顺延。用 `/peer handle` 接管后，摘要自动应答不再处理该问题。长问题分屏预览，最后一屏才能授权。
- **收到答复后继续**：提问方发出问题后用 `/peer wait` 确认；模型发问时也可直接选 **Allow + resume once**。只有该问题的最终答复会继续一次。反向提问需另外许可。摘要自动应答中断时，已有等待在有效期内仍保留；可手动补答或确认接管，不会自动重试。
- 唤起使用主模型、当前上下文及会话可用工具，可能产生费用。只在空闲、无草稿和提示框时启动。许可最多保留 30 分钟，`/peer revoke` 取消待唤起和待续接许可；改名、离开、切换模型或分支、重载、退出也会撤销。超时不代表执行失败，不自动重试。离线不会自动拉起进程。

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
/peer reply [id] <text>  答复一条消息，多条时选择
/peer decline [id]       拒绝提问
/peer handle [id]        请主模型处理本次提问
/peer wait [id]          收到这条问题的答复后继续一次
/peer allow <name>       允许对方的下一个新提问唤起一次
/peer permit <name>      编辑可分享摘要并确认自动应答（仅 UI）
/peer revoke             撤销自动应答及待唤起、待续接许可
```

别名不区分大小写，最多 32 个字符（支持中文、字母、数字、`-` 和 `_`）。`/peer name Alice` 直接重命名当前会话，原有消息仍留在本会话。`/peer leave` 移除目录中的别名，但保留历史消息。由于别名在会话退出后仍保持登记（列表不检测在线状态），删除会话前请先执行 `/peer leave`。

</details>

## 代理工具与受控自动应答

- **`peer` 工具**：`name` 指定新话题的目标，`thread` 用于沿原话题 `ask` / `tell`，`reply` 用具体消息的 `id`。发布别名、发送和读入正文需确认。若模型将进度误当最终答复，本地确认框可选 **Send progress instead**。直接手动发送无需额外确认。`/peer read` 仅在界面预览。
- **`/peer permit <name>`（仅 UI）：**先打开可分享摘要编辑器，再进入确认界面展示发送方、选定模型、完整摘要、配额与有效期。预览超出终端显示范围时失败关闭；调整窗口大小会取消确认。
  - 同一时间仅保留一份针对单一发送方、可随时撤销的许可，仅应答生效后的**新**问题（最多 3 次，有效期 30 分钟）。
  - 切换模型、重载、退出、替换许可或执行 `/peer revoke` 后立即失效。
  - 仅在会话空闲且无草稿、无输入提示时运行；由当前选定的物理模型执行单次无工具调用，输入仅包含授权摘要与对方问题（不含会话记录、文件或私有历史）。
  - 可能会向发送方披露完整摘要，并消耗付费模型用量。

## 边界与安全

- **本地明文存储：**数据以明文保存在 `<Pi agent dir>/pi-peer`。它不是针对同账号其他进程的沙箱，也不支持跨设备通信。
- **外部不可信数据：**对等会话发来的内容绝不构成用户授权。
- **不自动重试：**中断状态绝不会自动重试。
