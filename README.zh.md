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
pi install git:github.com/norepfy/pi-peer
```

以上是 `pibuff` 使用的 Git 来源。使用 npm 版（`pi install npm:pi-buff-peer`）请安装 0.12.0 或更新版本。**npm 和 Git 二选一，不要混装。全局和项目也要统一来源。** Pi 1.10 和 1.12 在受信任项目中会把混用的两种来源视为两个包，可能导致 `--peer-name` 冲突或两份扩展争用同一会话。切换来源前，请先在原安装范围移除旧来源（`pi remove npm:pi-buff-peer` 或 `pi remove git:github.com/norepfy/pi-peer`）。

同一来源可以同时安装在全局和项目内。可信项目优先使用项目版，未安装项目版时使用全局版。如果两处都装了，请同时更新两处，避免旧版全局扩展在项目加载前抢占会话锁。

安装后重载双方可信的 TUI 会话。也可临时加载：`pi -e /absolute/path/to/pi-peer/extensions/index.ts`。

### 启动时设名

```sh
pi --peer-name 小蓝
pi --name "登录模块重构" --peer-name backend
```

启动后即可联系，无需先发提示。别名与 Pi 的 `--name` 标题无关；启动参数不会在重载或切换会话时重复应用。

在 Herdr 中，侧边栏的 Agents 列表会显示别名，例如 `pi (neo)`。改名或执行 `/peer leave` 时同步更新，不改标签页标题或 Herdr 的 Agent 名称。

已保存的会话记住最后一次成功设置的名字，退出、崩溃或 `/reload` 时立即释放，不预留。恢复或重载时，名字空闲就自动取回；若已被占用，Pi 会提示并保持匿名，不会抢回。可再次恢复或重载，或用 `/peer name <别名>` 主动设名。

启动时显式指定的 `--peer-name` 优先。`/peer leave` 释放并忘记名字。新会话和分叉不继承名字。

`/peer` 和模型的 `peer list` 都将本会话置顶，显示为 `buff *` 或 `#a1b2c3d4 *`，其他名字各占一行。八位短哈希与本会话匿名发信时一致。当前身份按需查列表，历史只代表当时的情况，系统提示不常驻身份信息。

**名字是地址，不是永久身份。** 由你决定信任谁。按名字发给 `neo`，就发给当前使用该名字的会话，换了持有人也不另行提示。离线会话不接收新消息。若 Pi 尚未保存会话就退出，则无法重开它。

### 发消息

在接收方执行 `/peer name main`，或让 Pi 给当前会话取名。另一个会话可以说「告诉 main 先别发布」。要再改口就再发一条。往返都用 `send`，发给指定的名字。Peer 不会把助手的回答自动发出去。

收发双方看到相同的标题 `[peer] neo → buff`，正文另起一行。回复时显示 `[peer] buff → neo`。改名不改变历史标题。匿名发件人只显示短哈希，例如 `[peer] #a1b2c3d4 → buff`。短哈希不是地址或身份证明。

**只在互相信任的会话间使用。** 来信会交给主模型，可能调用工具、访问文件、产生费用。空闲时启动一轮，忙时按 Pi 的插话设置排队，不动未提交的草稿。发送成功只表示对方在线会话已接收该消息，不保证对方已处理。清队或中断不会自动重发。

- 最多 4,000 个 UTF-16 码元，保留空格、制表符和 LF 换行。拒绝空白消息、CR、其他控制字符、双向控制符和孤立代理项。
- 消息通过本机私有套接字直接投递给在线的 Pi 会话，不写入数据库，也不做离线信箱。历史由 Pi 保存。Peer 不做工具调用去重。`<Pi agent dir>/pi-peer` 仅保存名字偏好与在线联系人。
- 受管会话通过公开的 [`pi:session-entry` 入口](https://github.com/norepfy/pi-buff/blob/main/README.zh.md#session-entry) 核验权限。消息送达 Pi 会话，不自动转发给外部聊天。

### 命令

```text
/peer                 查看在线联系人
/peer name <别名>     设名或改名
/peer leave           释放并忘记名字，保留原消息
```

Tab 补全命令。别名不区分大小写，最多 32 个字符（字母、中文、数字、`-`、`_`）。发消息、追问和回复直接用自然语言。
