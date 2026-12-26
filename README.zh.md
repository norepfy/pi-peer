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

启动后即可联系，无需先发提示。别名与 Pi 的 `--name` 标题无关；启动参数不会在重载或切换会话时重复应用。

只有在线会话占用名字。退出或崩溃后名字自动释放，重载时保留。重开原会话会尝试恢复上次的名字；重名时提示并保持匿名，不抢占。离线时不能发起新消息，已送达的请求和后续答复只回原会话，不会交给新的同名会话。若 Pi 尚未保存会话就退出，则无法重开它。

### 发消息

在接收方执行 `/peer name main`，或说“把当前会话的 peer 名字设为 main”，核对后确认。底栏显示别名。在另一个会话说“问问 main 现在还有正在运行的任务吗？”，无需给自己设名，也不必切换会话。

**设名意味着接受同账号下其他 Pi 会话发来的任务。** 来信就是输入：接收方的主模型使用自己的上下文、工具、权限和原有审批流程，可能执行操作并产生费用。答复会自动发回原会话。请只在彼此信任的环境中使用。消息保存在 Pi 会话记录和 `<Pi agent dir>/pi-peer` 本地明文数据库中。升级时请一并重启同一配置目录下的会话。不兼容的旧数据库不会自动迁移。

- 忙时排队，不打断任务、草稿或弹窗。空闲后按顺序一次传入全部来信，界面显示同一条输入。处理期间的新消息归入下一批。
- 单条请求直接回送主模型的最终文字。混合批次由主模型用 `peer reply` 按 `replyTo` 分别答复，不广播整批结果。进展和反问不会结束原请求，最终回复不会触发互答。
- 处理中断、输出不完整或未明确分送的请求标记为 `interrupted`，不会自动重跑。需要补答时可在对话中说明要回复哪条消息。送达不代表已完成。
- 不依赖其他扩展。搭配兼容入口（如 pi-lark 管理员私聊）时，只有匹配的最终答复返回原入口；本地输入和进展不会转发。

### 命令

```text
/peer                 查看在线联系人
/peer name <别名>     设名或改名
/peer leave           释放并忘记名字，保留原消息
```

Tab 补全命令。别名不区分大小写，最多 32 个字符（字母、中文、数字、`-`、`_`）。发消息、追问和回复直接用自然语言。匿名会话在消息标题中显示为 `unnamed peer #…`，只能沿原话题联系。
