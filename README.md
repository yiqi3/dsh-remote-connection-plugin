# dsh-remote-client

DeepSeek Harness 远程连接插件：在桌面端里读取 `~/.ssh/config` 的主机列表，按需通过 SSH 连接，检查或安装远端 DSH，启动远端 Web 服务，再把远端界面渲染到面板里，或通过同一条隧道接管整个桌面窗口。

- 不修改客户端任何文件（不改 `app.asar`），只作为 profile 插件安装。
- 不自带主机，也不注册 agent 工具；主机来自你自己的 `~/.ssh/config`。
- 需要 DSH 桌面端与远端 DSH **同一版本**（前端 bundle 仍是本地那份）。
- 兼容 DSH 0.2.2-rc.x 到 0.3.x 桌面端：0.2.2-rc.x 的壳用 `authenticatedUrl` 生成 `ready.url`，本插件已为它补上控制面回退与自检回退（见下文「兼容 0.2.2-rc.x 桌面端」）。

[English](#english) · [中文](#中文)

---

## 中文

### 它解决什么问题

你有一台跑着 DSH 的服务器（会话、模型配置、插件都在上面），但想直接在本机桌面端里用那套环境。本插件把本机桌面端窗口变成远端 DSH 的界面：会话、消息、模型配置和服务器上的插件全部来自远端，本机只留下一个壳。

实现上，它不导航窗口（客户端把 `dsh-app://app` 写死了），而是让本机 Host 替远端 Host 回答渲染页的请求，并把渲染页的插件表替换成远端那张。原理见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

### 前置条件

- DeepSeek Harness 桌面端，且已初始化 profile（下文用 `<profile>` 代指 profile 名）。
- 本机能 `ssh <别名>` 免密登录远端（公钥认证），远端是 POSIX shell。
- 远端已安装 `dsh`；没有的话，面板里的「安装」按钮会自行检查并安装。
- 远端与本地桌面端 DSH 版本一致（默认拒绝远端更新的版本接管）。

### 安装

推荐从 npm 安装（包名 `@yiqirq/dsh-remote-client`；`dsh-remote-client` 这个名字已被别人占用）：

```sh
dsh plugin --profile <profile> add @yiqirq/dsh-remote-client
```

也可以在桌面端插件页里搜索 `@yiqirq/dsh-remote-client` 安装，或从 Git / 本地目录 / 压缩包安装：

- Git：`dsh plugin --profile <profile> add git+https://github.com/yiqi3/dsh-remote-connection-plugin.git`（能装，但插件市场检测不到更新）。
- 本地目录（开发用）：`dsh plugin --profile <profile> add link:<仓库路径>`，插件页会显示「本地开发」。
- 压缩包：`npm pack` 后用 `add ./<包名>.tgz`，离线可用，更新需重新打包。

装好后重启或刷新 profile，从侧边栏打开「DSH 远程连接」面板，能看到 SSH 主机列表即生效。装有本地 `link:` 版的话先卸载它，否则插件页仍显示「本地开发」。

### 使用

1. 从侧边栏进入 **DSH 远程连接** 面板，面板会列出 `~/.ssh/config` 里的主机（`别名 · host:port · 用户`）。
2. 从下拉框选一台主机，点 **接管整个桌面端**。
3. 插件会检查接管条件：SSH 连通性、远端是否有 `dsh`（没有会询问是否安装）、`dsh web` 是否在运行（没运行会启动它并从日志里抓取带 token 的 URL），然后建立临时隧道、认证远端 Host、比对远端与本地的 DSH 版本。
4. 校验通过后弹出确认框，点 **接管并重启**；桌面端重启一次，重启后整个窗口就是远端界面（远端全部插件与配置）。如果远端与本地版本不一致，确认框里会给出结论：默认拒绝远端更新的版本，需要时可在 `cordis.patch.yml` 里设置 `allowNewerRemote: true`。

特殊情况：远端已经有一个 `dsh web` 在运行、但它的启动 token 已无法取回（token 只在内存里打印一次）时，面板会询问是否 **停止并重启远端**；确认后插件会停掉那个进程、重新启动并取得新 token。

接管期间：

- 顶栏右侧有「退出远程接管」按钮，点击后可选 **退出并停止远端**（默认）或 **退出，保留远端**（保留远端 server，下次接管走热启动，约几秒）；退出会让桌面端重启回本地模式。
- 顶栏退出按钮旁有「接管 xx s ✓」耗时芯片，点开可看每个阶段的耗时与开机自检结果。
- 接管后本地面板不可见（窗口里跑的是远端界面），要改配置请先退出接管；面板里的「退出接管」「退出（保留远端）」也可以手动切回本地模式。

### 配置

持久选择保存在 `~/.dsh/remote-client.json`：

```json
{"takeover":"<ssh 别名>","allowNewerRemote":false,"remotePort":3080,"startedByUs":"<pid>"}
```

插件配置（`cordis.yml` 行参数）：

- `host`：默认接管的 SSH 别名（也可在 `cordis.patch.yml` 里设置，强制指定启动时接管的主机）。
- `allowNewerRemote`：是否允许远端 DSH 版本高于本地（默认 `false`）。

环境变量：

| 变量 | 说明 |
| --- | --- |
| `DSH_REMOTE_PORT` | 覆盖默认的远端端口 `3080` |
| `DSH_REMOTE_BOOT_TIMEOUT_MS` | 启动接管超时，默认 `120000`（冷启动要现起 `dsh web` 并加载服务端全部插件） |
| `DSH_REMOTE_CLIENT_TEST=1` | 测试模式，日志写到单独的 `remote-client.test.log` |

### 日志与排查

日志在 `~/.dsh/logs/remote-client.log`（JSONL，一行一个事件）。一次正常接管的日志应依次出现：

```json
{"scope":"takeover","event":"boot-table","patched":true,"injectSeam":"collector","localPort":51423,"shim":true}
{"scope":"takeover","event":"self-check","ok":true,"status":200,"injectSeam":"collector"}
{"scope":"proxy","event":"first-request","path":"/plugins/…"}
{"scope":"tunnel","event":"restored"}
```

- `self-check` 的 `ok:false` 表示数据面没有接通：`status:404` 多为壳的水闸或协议处理器变了，`reason` 带 `ECONNREFUSED` 多为本地 Host 端口变了。
- 若 `pass-local` 里出现 `/api`、`/sidebar/…` 或插件自定义路由，说明有渲染页请求被误判成壳主进程的请求、交给了本地 Host。
- 完整事件表见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 第 7 节。

### 常见问题

**接管后个别页面 401 / 空白？** 直连隧道的请求会被认证前端补上远端 cookie；仍失败的通常有两种：一是插件自己监听的额外端口，二是远端插件自身的准入代码要求宿主提供已不存在的 API（需升级服务端 DSH）。详见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 第 9、13、14 节。

**冷启动要 30 秒以上？** 大部分时间花在远端自己加载全部插件并打印 token 上，插件无法缩短。退出时选「退出，保留远端」，下次接管约需几秒（复用已运行的 server）。

**远端在接管途中重启？** 插件包 rev 变化，窗口需要重新打开（重开即重新读表）。

**接管后点「接管耗时」报「读取失败：Failed to execute 'json' on 'Response': Unexpected end of JSON input」？** 这是 0.2.2-rc.x 桌面端的兼容问题，已在本版本修复。原因：那一代壳用 `connection.authenticatedUrl()` 生成 `ready.url`，而插件接管时把它改写成了远端地址，于是窗口里所有请求（包括顶栏「退出远程接管」/「接管耗时」发出的 `/remote-dsh/api`）都被桌面壳转发到远端 `dsh web`；远端没有这条控制面路由，对 POST 回 `405` 且响应体为空，前端 `response.json()` 就抛出这个错误。现在控制面脚本先走同源相对路径，失败后回退到「本地 Host 绝对地址 + 每进程随机 token」；插件自己应答 CORS 预检，不再经过壳的准入闸门。自检也兼容了这一代壳（本地探测 404 时改用远端基址 + cookie 探测，日志里会带 `road:"remote-direct"`）。

**接管后页面/WebSocket 异常？** 0.2.2-rc.x 的窗口直接连远端 authority（经认证前端），所以此时不再把 WebSocket URL 改写到本地 Host 端口（否则会连到本地 dsh 的 `/api/remote.mux`）。0.3.x 保持原行为不变。

**没有 Mac/Linux 版的桌面端？** 当前测试环境是 Windows 桌面端 + POSIX 远端，其他平台未验证。

### 开发

- 模块清单、启动时序与关键设计见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。
- 测试：`npm test`（Node 内置 test runner，使用 `.env.test` 写独立日志，不会污染真实日志）。
- 仓库结构：`lib/` 插件实现；`locale/` 界面文案；`cordis.patch.yml` 是 `dsh.bundle` 的插入清单；`test/` 测试。

### 已知限制

- 前端 bundle 仍是本地的，远端与本地 DSH 版本必须一致（默认拒绝远端更新的版本）。
- 0.2.2-rc.x 桌面端没有 `webserver/request` / `webserver/upgrade` 事件，本地代理装不上；窗口走的是「壳把请求转发到远端」这条路，控制面靠本地 Host 绝对地址 + token 回退。
- 接管后本地面板不可见，这期间无法在面板里改配置。
- 复用的既有 SSH 隧道不受插件监管，断了不会自动重连。
- 远端插件自身的准入错误无法由本插件修复，只能升级服务端 DSH。
- 非主端口（如 9230）上的绝对 URL 不经过 loopback shim 改写，需要鉴权的会 401。

### 许可

AGPL-3.0-only，见 [LICENSE](LICENSE)。

---

## English

DeepSeek Harness remote connection plugin: lists hosts from `~/.ssh/config`, connects over SSH on request, checks or installs DSH on the remote, launches the remote web server, and renders it in a pane or takes over the whole desktop shell through the same tunnel. It ships no built-in host and registers no agent tool.

- Does not modify any client file (`app.asar`); installed as a profile plugin.
- Requires the DSH desktop client and the remote DSH to be the **same version** (the front-end bundle stays local).

### Requirements

- DeepSeek Harness desktop client with an initialized profile.
- Passwordless SSH (`ssh <alias>`) to a POSIX remote.
- `dsh` on the remote (the pane can check and install it).
- Local and remote DSH versions must match; a newer remote is rejected by default.

### Install

```sh
dsh plugin --profile <profile> add @yiqirq/dsh-remote-client
```

Or install from Git (`git+https://github.com/yiqi3/dsh-remote-connection-plugin.git`), a local directory (`link:<path>`, for development), or a packed `.tgz`. Restart or refresh the profile; the host list appears in the **DSH Remote Connection** pane in the sidebar.

### Usage

1. Open **DSH Remote Connection** from the sidebar; the pane lists the hosts from `~/.ssh/config`.
2. Pick a host and click **Take over whole desktop** (接管整个桌面端).
3. The plugin checks SSH, finds `dsh` (offers to install it if missing), starts `dsh web` if needed, opens a tunnel, authenticates the remote host and compares the remote and local DSH versions.
4. Confirm with **Take over and restart** (接管并重启); the desktop client restarts once and the whole window becomes the remote UI.

If a `dsh web` is already running on the remote but its one-time startup token can no longer be recovered, the pane asks whether to **stop and restart the remote**; confirm to have the plugin stop that process, start a new one and obtain a fresh token.

While taken over, use **Exit remote takeover** at the top-right of the title bar and choose **Exit and stop remote** (default) or **Exit, keep remote** (keeps the remote server running so the next takeover starts in a few seconds); exiting restarts the client back into local mode. A timing chip next to the button shows per-stage durations and the self-check result.

### Configuration

- Persistent choice: `~/.dsh/remote-client.json` (`takeover`, `allowNewerRemote`, `remotePort`, `startedByUs`).
- Plugin options: `host` (default SSH alias) and `allowNewerRemote`.
- Environment: `DSH_REMOTE_PORT`, `DSH_REMOTE_BOOT_TIMEOUT_MS` (default 120000), `DSH_REMOTE_CLIENT_TEST=1`.

### Logs and troubleshooting

Logs are JSONL at `~/.dsh/logs/remote-client.log`. A healthy takeover logs `takeover/boot-table` with `patched:true` and `takeover/self-check` with `ok:true`, followed by `proxy/first-request`. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) sections 7, 9, 13 and 14 for the full event list and known failure modes (401s on direct-tunnel requests, remote plugin admission errors, slow cold starts).

### Development

- Tests: `npm test`.
- Architecture, startup sequence and design notes: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

### License

AGPL-3.0-only, see [LICENSE](LICENSE).
