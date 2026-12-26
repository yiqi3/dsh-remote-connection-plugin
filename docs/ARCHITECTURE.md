# 架构与实现说明

> 本文记录 `@yiqirq/dsh-remote-client` 的内部原理、关键判据、踩坑记录与适配边界。
> 面向使用者的安装与使用说明见仓库根目录的 [README](../README.md)。

## 0. 一句话

让 **DeepSeek Harness 桌面端**在**不修改客户端任何文件**的前提下，整个窗口跑你自己服务器上的那套 DSH：会话、消息、模型配置、插件（包括服务器独有的插件）全部来自远端，本地只留下"壳"。

一句话：**本地 Host 冒充远端 Host 回答渲染页，再把渲染页的插件表换成远端那张。**

---
## 1. 硬约束与由此推出的路线

约束：不能改 `E:\dsh\resources\app.asar`（客户端），只能改这个插件（profile 里的 `@yiqirq/dsh-remote-client`）。

把 asar 逆向之后，壳的行为是确定的：

| 事实 | 位置 |
| --- | --- |
| 主窗口只加载 `dsh-app://app/`，`navigateMain()` 的入参是常量 | `lib/main.js:26000`、`26205`、`26236` |
| `will-navigate` 只放行 `dsh-app:` 或同源 http，导航到 `http://127.0.0.1:3080` 会被丢给系统浏览器 | `lib/main.js:25879` |
| `dsh-app://app` 的 `/`、`/index.html`、`/assets/*` 由**本地** dist 提供，其余路径 `forwardWebRequest(request, hostUrl, hostCookie)` 转给 Host | `lib/main.js:26362`、`21472` |
| 窗口 URL 由 Host 侧拼出：`${ctx.webServer.protocol}//127.0.0.1:${ctx.webServer.port}/` | `dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js:888` |
| boot 注入表同样来自 Host：`ctx.webServer.collectIndexInjections(peer)` → `{type:"ready", url, injections}` | 同上 `:889` |
| 壳把 `ready.injections` 存下，再经 `dsh-desktop:boot` 交给渲染页；渲染页据此加载 `__DSH_BOOT__` 里的插件图 | `lib/main.js:26092`、`26382` |

由此得到三条结论：

1. **页面的 HTML/JS 外壳永远是本地的**（`dsh-app://app` 白名单写死在 `protocol.handle` 里），想把窗口"导航"到远端是不可能的。
2. 但页面发出的**每一个非静态请求**都经过 Host，而 Host 就是本插件运行的那个进程 → 插件可以把这些请求整体改道。
3. **"窗口里有哪个插件"不是 HTTP 决定的，是 `injections` 决定的**；而 `collectIndexInjections` 正是插件能接的 `webserver/index-inject` 水闸。

所以路线是：**代理层 + 注入表替换**，而不是改窗口地址。

---
## 2. 三层结构

```
┌─ 渲染页 (dsh-app://app, 本地 dist) ───────────────────────────────┐
│  document: 本地 index.html + 本地 assets/index-*.js              │
│  boot 表:  ← 远端 index.html 解析出来的那 14 行（含 __DSH_BOOT__）│
│  子资源:  /plugins/??…&rev=…、/api/…、ws /api/remote.mux         │
└───────────────┬──────────────────────────────────────────────────┘
                │ dsh-app 协议 → forwardWebRequest(hostUrl=本地 Host)
┌───────────────▼──────────────────────────────────────────────────┐
│ 本地 Host（插件运行处）                                          │
│  webserver/request + webserver/upgrade 水闸：                    │
│    渲染页请求 → 127.0.0.1:3080（SSH 隧道）＋换成远端 cookie      │
│    壳主进程请求 → next()（本地路由，绝不出网）                   │
└───────────────┬──────────────────────────────────────────────────┘
                │ ssh -N -L 3080:127.0.0.1:3080 -L 9230:127.0.0.1:9230
┌───────────────▼──────────────────────────────────────────────────┐
│ 远端 Host: dsh web --no-open --port 3080（用户的服务器）         │
└──────────────────────────────────────────────────────────────────┘
```

三层各自解决一个问题：

- **隧道层**（`forward.js`）：把远端 3080 映射到**本机同一个端口**。远端把会话 cookie 签在 authority（`host:port`）上，本地端口一旦不同，隧道里的 cookie 就会 401。
- **代理层**（`proxy.js`）：把渲染页对 Host 的请求整体送到远端，并替换 cookie（壳的 `dsh-desktop-session` 是本地专属的）。
- **注入表层**（`index-html.js` + `takeover.js`）：把远端首页里的启动行解析成 `injections` 行，替换本地那张表，于是窗口加载的是**远端插件图**，其 `plugins/??…&rev=` 由代理层从远端取，rev 天然对得上。

三层缺一不可：

- 只有代理没有注入表 → 界面是本地那套插件，只是数据来自远端（早期的状态）。
- 只有注入表没有代理 → `plugins/…` 打本地 Host，rev 不匹配全部 404，白屏。

---
## 3. 启动时序

`apply(ctx)` 是插件的入口。它必须 **await** 接管准备，因为 Host 在 `await application` 之后立刻发出一次性的 `ready`，晚了就来不及。

1. `readState()` 读 `~/.dsh/remote-client.json`，有 `takeover` 字段就进入接管流程。
2. `prepare(alias)`：
   - `findDsh(alias)`：远端有没有 `dsh`；
   - `ensureUrl(alias)`：远端有没有在跑 `dsh web`；没跑就用 `dsh web --no-open --port 3080` 起一个，并扫日志拿 token URL；端口被非 dsh 进程占用直接报 `port-busy`；
   - `ownedPorts()` 取远端 dsh 进程自己监听的所有端口（例如 9230）；
   - `openForward(alias, 3080, extraPorts)`：**一次**带全部 `-L`，等待端口可连接；
   - `authenticate(base, token)`：`GET /?token=…`，期望 303 + `set-cookie`；401 说明 token 已失效（`token-stale`，面板会问是否重启远端）；
   - `fetchIndex(base, cookie)` → `rowsFromIndexHtml()`：拿到远端启动行与 `release` 版本；
   - `versionVerdict()`：远端比本地新时默认拒绝（可由 `allowNewerRemote` 放行），因为前端 bundle 是本地那份。
3. `installTakeover(ctx, state, exitScript)`：
   - 替换 `connection.authenticatedUrl`（只影响"用浏览器打开"的入口地址）；
   - 替换 `webServer.collectIndexInjections` 返回远端行 + 退出按钮行（冻结时退回 `webserver/index-inject` 水闸，清空本地行再推远端行）；
   - `installDataProxy()` 挂 `webserver/request` / `webserver/upgrade`。
4. 壳自己 `ready` → 开窗 → 渲染页 `dsh-desktop:boot` → 拿到远端表 → 加载远端插件图 → 所有请求经代理打到远端。

退出路径：窗口**顶部状态栏右侧**（与「应用 / 编辑」同一条 40px 带，避开右侧窗口按钮）的「退出远程接管」→ 同源相对请求 `/remote-dsh/api` 的 `leave`（关隧道、**停掉远端的 dsh web**、清掉选择）→ `restart-shell`（新进程先起、再杀旧进程）→ 下次启动回到本地模式。

按钮为什么在顶栏：那条 40px 是壳自己的窗口带（Windows 下 `titleBarStyle:hidden` + `titleBarOverlay` 高 40），浮在右下角像个外来浮层；放进顶栏才像窗口自身的一部分。`right:150px` 是给三个 46px 的系统按钮让位，`-webkit-app-region:no-drag` 保证可点。

`leave` 带 `forceStop: true`：常态下接管只停「本次启动」的远端进程（借来的服务器不该被顺手杀掉），但退出按钮的含义就是「服务器上别留东西在跑」，所以它会重新在远端查出 pid 再停——**旧版本只停自己启动的进程，服务器上原本在跑的那个一直活着，于是服务端的插件更新永远不生效**：`dsh web` 是进程内加载插件，不重启进程就一直服务旧代码。

这条控制请求必须走**相对路径**：文档始终是 `dsh-app://app/`，相对请求同源、由 app 协议处理器转给本地 Host（并补上 Host 自己的 cookie），代理又恰好放过 `/remote-dsh/**`。改成 `http://127.0.0.1:<port>/remote-dsh/api` 加自定义头，就是跨源 POST：Chromium 先发不带 cookie 的 OPTIONS 预检，Host 的准入闸门在路由的 CORS 头生效之前就拒了，前端只能看到 `Failed to fetch`。

---
## 4. 关键判据：哪些请求可以出网

同一个端口上混着两个客户端，失败模式正好相反：

| 客户端 | 特征 | 处理 |
| --- | --- | --- |
| 渲染页（Chromium） | `sec-ch-ua` 存在、或 `sec-fetch-dest` 存在（undici 从不发）、或 `referer: dsh-app://app/`、或 UA 含 `Chrome/`/`Electron/` | 送远端 |
| 壳主进程（Node fetch / undici） | UA `node`，其余一律不带 | `next()`，留在本地 |

**注意**：不能用 `sec-fetch-mode` 判断。实测 undici 也会发 `sec-fetch-mode: cors`，用它判断会把壳自己的 welcome RPC 送去远端，远端对本地专属接口（`productAnalytics/enabled`、`account/describe`）回 404/401，壳立刻致命退出：`desktop welcome: Web request failed`。

**也不能再要求带桌面 cookie**。Chromium 在 `crossorigin` 子资源和 `credentials:'omit'` 的请求上不发 cookie，用它当必要条件会把渲染页请求推给本地 Host，于是远端独有的功能用**本地 profile**的数据渲染（或 404）——这正是"浏览器正常、桌面端缺东西"的典型成因。cookie 出网时本来就会被换成远端的。

同理，代理也不做"远端 404 就回退本地"的猜测：出网只由上面的身份判据决定，路径本身不限（`/api`、`/plugins/??…`、插件自定义路由 `/sidebar/api/…`、`/dsh-whale/…` 全都走远端），唯一例外是插件自己的控制面 `/remote-dsh/**`。

---
## 5. 模块清单

| 文件 | 职责 |
| --- | --- |
| `lib/index.js` | 插件入口、`/remote-dsh/api` 路由表、面板方法分发、启动时触发接管 |
| `lib/sshconfig.js` / `lib/ssh.js` | 解析 `~/.ssh/config`、跑系统 `ssh`（不走第三方库） |
| `lib/remote.js` | 找 `dsh`、判断是否在跑、启动、停进程、从多份日志里抓 token URL |
| `lib/ensure-url.js` | 没有在跑时启动并等 URL；固定端口选择（`3080`，`DSH_REMOTE_PORT` 可覆盖）与占用检查 |
| `lib/auth-url.js` | token URL 的候选来源与逐个校验 |
| `lib/forward.js` | 隧道：同端口 `-L`、附加端口、复用检测、等端口就绪 |
| `lib/auth-front.js` | 本机 3080 上的认证前端：把远端 cookie 注入每一条直连隧道的请求（含 WebSocket 升级），解决 401 |
| `lib/port-reclaim.js` | 从上次遗留的、确属自己的隧道手里收回 3080（三重判据，误杀风险为零） |
| `lib/takeover.js` | `prepare` / `installTakeover` / `exitTakeover`，注入表替换与代理接线 |
| `lib/proxy.js` | HTTP + WebSocket 反向代理、身份判据、cookie/authority 改写、诊断日志 |
| `lib/loopback-shim.js` | 注入页面的绝对 URL 改写（`http://127.0.0.1:<端口>` → 同源相对、`ws://…` → 本地 Host 端口），并把次数报进日志 |
| `lib/index-html.js` | 远端 `index.html` → 注入行；版本比较与本地版本识别 |
| `lib/startup.js` | 启动期接管，超时/失败一律回退本地并上报问题 |
| `lib/exit-overlay.js` | 注入到窗口里的退出按钮（**同源相对路径** `/remote-dsh/api`，无预检）+ 接管耗时芯片（点开是分阶段明细与自检结果） |
| `lib/progress.js` | 一次接管的阶段计时记录：`stage()` 关阶段时算时长并写日志，`snapshot()` 供面板与芯片读取 |
| `lib/shell-restart.js` | 重启桌面壳：按父进程定位主进程；用 explorer 拉起 VBS 守望者，等旧进程消失后再启动新进程 |
| `lib/api.js` | 控制面 HTTP 处理（CORS、token、同源校验） |
| `lib/state.js` / `lib/probe-cache.js` | 持久选择、探测结果短缓存 |
| `lib/official.js` | 官方"远程连接"入口信息（只读） |
| `lib/shell-url.js` | 只读诊断：壳此刻会拿到的窗口 URL |
| `lib/log.js` | JSONL 日志与脱敏 |

---
## 6. 踩过的坑（都是真机日志定位的）

| 症状 | 根因 | 处理 |
| --- | --- | --- |
| 冷启动接管 45s 超时回退本地 | 远端要现起 `dsh web` + 抓一次性 token + 加载全部插件，45s 不够；超时后迟到的 state 还攥着一条 ssh 隧道 | 默认放宽到 120s，且超时后迟到的 state 会被 `close()` |
| 换行后白屏，`plugins/…` 全 404 | 注入表用了远端 rev，但 bundle 仍由本地 Host 提供，rev 不匹配 | 注入表只在代理生效时替换；代理覆盖 `/plugins/**` |
| `desktop welcome: Web request failed` 致命退出 | `sec-fetch-mode` 判据把 undici 当渲染页，壳自己的 RPC 被送去远端 | 判据改为 `sec-ch-ua` / `dsh-app` referer / Chrome-Electron UA |
| 同一次启动里所有代理请求 502 | 先开 3080 隧道、再关掉重开加 9230，复用检测看到的是将死的旧 socket，新 ssh 没起来 | 端口集合在开洞前已知，一次 `-L` 全带上 |
| 远端插件即使注入也不显示 | 插件表来自本地 `collectIndexInjections`，远端独有插件不在表里 | 替换收集器，返回远端行（顺序无关，避免后激活插件追加本地 rev 行） |
| cookie 401 | 远端按 authority 签 cookie，本地端口与远端不同 | 隧道强制同端口 |
| 退出后不自动重开，只能手动打开 | 新实例在旧实例还活着时启动，Electron 单实例锁让第二个进程把 argv 转给旧实例后自己退出，随后旧实例被杀 → 一个都不剩 | 改成「先等旧进程退出再启动」：写一个 VBS 守望者交给 explorer 执行（脱离本进程树），它轮询旧 pid，消失后 `sh.Run` 启动 |
| 冷启动接管偶发 `SSH 连接失败: TIMEOUT` 回退本地 | 远端刚停过插件密集的 `dsh web`，`bash -lc` 加载 profile 超过 20s 预算 | 探针超时放宽到 30s 并重试一次 |
| 退出后服务器上的 `dsh web` 还在跑，服务端插件更新不生效 | 旧逻辑只停「本次启动」的进程，服务器上原本就在跑的那个从未被重启 | 退出按钮发 `forceStop`，在远端重新查 pid 再停 |
| 点退出弹「退出失败：Failed to fetch」 | 退出按钮用了绝对地址 + 自定义头，跨源 POST 的预检不带 cookie，被 Host 准入拒绝 | 改回同源相对路径 `/remote-dsh/api`，`text/plain` 简单请求，无预检无 token |

---
## 7. 日志与自查

日志：`~/.dsh/logs/remote-client.log`（测试模式写 `remote-client.test.log`），JSONL，一行一个事件。

| 事件 | 含义 |
| --- | --- |
| `takeover/authenticate` | token 换 cookie 的结果（`status`、`hasCookie`） |
| `takeover/forwarded-ports` | 除主端口外还转发了哪些端口 |
| `takeover/ready` | 远端版本、启动的 pid |
| `takeover/boot-table` | `rows` 行数 + `patched` 是否成功替换收集器 + `injectSeam`（`collector`/`waterfall`/`none`）+ `localPort`（shim 是否拿到本地 Host 端口） |
| `takeover/self-check` | 行为级自检：`ok`/`status`/`reason`/`injectSeam`/`probe`。`ok:false` = 壳不再"答得像远端"，这是插件自己修不了的那种坏 |
| `takeover/no-browser-url` | `authenticatedUrl` 不可写，只有"用浏览器打开"受影响 |
| `takeover/no-inject-seam` | 收集器与水闸都不可用，窗口将渲染本地插件图 |
| `proxy/pass-local` | **每一条**被本地 Host 回答的路径（去重，上限 400 条）：远端独有的功能显示成本地数据或 404，都从这里看 |
| `proxy/trace` | 前 12 条请求的判据（`agent`/`mode`/`chua`/`dest`/`referer`/`cookie`）与去向 |
| `proxy/status` | 代理请求的返回码，按 `(path, status)` 去重：前 3 条 + 每第 100 条带 `n` |
| `proxy/first-request`、`first-upgrade` | 渲染页第一条 HTTP / WebSocket 已经走远端 |
| `client/rewrite` | 页面里的 shim 改写了多少绝对 URL（`http`/`ws` 计数 + 前 8 条样例） |
| `tunnel/reused` | 复用了本进程之外的隧道 —— 该隧道**不受监管**，断了不会自愈 |
| `tunnel/lost` / `tunnel/restored` / `tunnel/retry-failed` / `tunnel/gave-up` | 隧道掉线、重连成功、重连失败、重试 10 次后放弃 |
| `shell/restart-*` | 重启壳的定位与结果 |
| `progress/stage` | 每个阶段关闭时记一条：`name` + `ms` + `detail`。想知道"慢在哪一步"，看这一串 |
| `progress/finish` | 整轮接管的总时长与结果（`ok`/`totalMs`） |
| `front/ready` | 认证前端已接管 `127.0.0.1:3080`，隧道退到内部端口 `tunnel` |
| `front/skipped` | 3080 已被占用（通常是上次遗留的隧道），本次回退成同端口直连，直连请求仍会 401 |
| `front/reclaimed` | 3080 被上次遗留的自己的隧道占着，已按"别名 + `-N` + 精确 `-L 3080:127.0.0.1:`"三重判据认出并结束它（`killed` 是 pid 列表），随后前端正常绑定 |
| `proxy/probe-local` | 一个没有 Chromium 标记的请求先问了远端，远端也不认（401/403/404/405），交回本地 Host 回答 |
| `takeover/exit` | 退出：`force`（停远端）/ `keep`（保留远端，下次热启）|

一次成功的接管，日志里应该是：`boot-table rows:N patched:true localPort:…` → `pass-local`（壳主进程，`renderer:false`，只有那几条 welcome RPC）→ `first-request /plugins/??…`（`renderer:true`）→ `first-upgrade /api/remote.mux` → 大量 `status 200`。**如果 `pass-local` 里出现 `/api`、`/sidebar/…`、插件自定义路由，就说明有渲染页请求被漏判到本地了**。

---
## 8. 配置与环境变量

- 持久选择：`~/.dsh/remote-client.json` = `{"takeover":"<ssh 别名>","allowNewerRemote":false,"remotePort":3080,"startedByUs":"<pid>"}`
- 插件配置（`cordis.yml` 行参数）：`host` 默认接管的别名、`allowNewerRemote` 是否允许远端版本高于本地。
- 环境变量：`DSH_REMOTE_PORT` 覆盖默认 3080、`DSH_REMOTE_BOOT_TIMEOUT_MS` 覆盖启动接管超时（默认 120s；冷启动要现起 `dsh web` 并加载服务端全部插件，45s 会在远端还没就绪时误判超时）、`DSH_INSTALL_DIR` 本地安装目录（由壳注入）、`DSH_REMOTE_CLIENT_TEST=1` 让测试写独立日志。

---
## 9. 已知限制

- **前端 bundle 仍是本地的**。远端与本地版本必须一致（默认拒绝远端更新），否则渲染页与远端插件图的 rev/API 会对不上。真机比对过：本地 `app.asar` 的 `index-DhwETCdw.js` / `index-B-Ft6Qw2.css` 与远端首页引用的是同一对指纹，所以"同一版本 = 同一份前端"成立。
- **接管后本地面板不可见**（窗口里跑的是远端 UI），唯一入口是顶栏右侧的退出按钮；退出会重启桌面壳。
- **远端在接管途中重启**会换掉全部 rev，窗口需要重新打开（重开即是重新读表）。
- **远端插件自己的准入代码坏了，插件层修不了**。实测 dsh 0.3.0-rc.1 已经没有 `connection.requestRejection`：`dsh-plugin-yanyan-subagent` 的 `guard()` 直接调用它且没有 try/catch → 抛异常 → `dsh-host-webserver` 的兜底 `writeHead(400); end()`（**空响应体**）→ `/__dsh-plugin-yanyan-subagent/{running,purge,list,config}` 全灭；`dsh-plugin-yanyan-toolkit` 包了 try/catch，所以是 403。这两类**在浏览器里同样失败**，只是客户端 `.catch()` 把错误吞了。修法是服务端那两处 guard 换成 `whale-balance` 那种降级写法，插件这侧无解。
- **非主端口上的绝对 URL 仍然裸露**。shim 只改写隧道主端口（`3080`）：`/scene-frame` 之类如果由插件自己监听的另一个端口（如 `9230`）提供，请求仍由浏览器直连隧道、不带远端 cookie。隧道已把那类端口一并转发，但需要鉴权的会 401。
- **复用的隧道不可监管**。启动时本地端口上已有隧道，会直接复用（`tunnel/reused`），它的 ssh 进程不在本进程里，断了不会重连，只能重开桌面端。
- 代理在隧道断开时回 502（`remote Host unreachable`），不会静默改用本地数据 —— 免得把"本地旧数据"误当成远端。
## 10. 三处只靠插件就能补的缺口（0.3.1）

| 缺口 | 症状 | 现在怎么做 |
| --- | --- | --- |
| 判据要求"渲染页 **且** 带桌面 cookie" | `crossorigin` 图片/媒体、`credentials:'omit'` 的请求不带 cookie → 被判成本地 → 本地 Host 用**本地 profile** 回答（或 404）→ 远端独有功能显示错数据 | 判据只看"是不是渲染页"（新增 `sec-fetch-dest` 标记，undici 从不发、Chromium 必发）；cookie 出去时本来就被换成远端的 |
| 绝对 URL 绕开 Host | `http://127.0.0.1:3080/…` 跨源直连隧道，不带远端 cookie，**且完全不进日志**（请求没到 Host） | 注入 `loopback-shim.js`：主端口的绝对 URL 变同源相对、`ws://` 指回本地 Host 端口、CSS `url()` 一并改写；改写了多少报进 `client/rewrite` |
| 隧道死了没人管 | ssh 子进程退出后每个请求都 502，直到重开桌面端 | `openForward` 监管子进程，指数退避重连（上限 10 次），`tunnel/lost|restored|gave-up` |
## 11. 适配性：到底依赖谁，变了会怎样

改不了 asar、也改不了服务器，所以"完全不依赖"是不可能的 —— 窗口只加载 `dsh-app://app` 这件事写在壳里，**只要窗口还是本地文档，就必须靠本地 Host 冒充远端**。能控制的是三件事：依赖点有多少、坏了能不能看见、坏了会不会把人锁死。
### 依赖点清单

| # | 依赖 | 具体形态 | 变了会怎样 | 我们的处理 |
| --- | --- | --- | --- | --- |
| 1 | `ctx.get('connection')` / `webServer` | cordis 服务名 | 服务改名 → 接管直接抛错 | 抛错进 `startup` 的 `fallback-local`，窗口回本地模式并在面板上报原因；错误里点名缺哪个服务 |
| 2 | `connection.authenticatedUrl` 可写 | 只影响"用浏览器打开"的入口地址 | 变成只读 → 该入口指向本地 | **独立 try/catch**，失败只记 `takeover/no-browser-url`，接管照常成立 |
| 3 | `webServer.collectIndexInjections()` | 注入表收集器 | 改名/删除 → 窗口加载本地插件图（远端数据 + 本地 UI） | 一级降级 `webserver/index-inject` 水闸清表重推（`injectSeam:waterfall`）；再不行记 `no-inject-seam`，并由自检把它抓出来 |
| 4 | `webserver/request`、`webserver/upgrade` 水闸 + `next()` 语义 | 全部数据面 | 改名 → 所有请求回本地 Host，窗口是"本地壳" | 无法静态探测事件名，**靠行为自检**（见下）在启动时抓出来，`selfCheck.ok:false` |
| 5 | `dsh-app://app` 协议处理器把非静态路径转给本地 Host 并补 Host cookie | 壳内 `lib/main.js` | 换成别的 scheme/别的转发规则 → 相对路径不再进 Host | 同上，自检报 `status`；这是唯一不能"绕过"的依赖 |
| 6 | 注入行 `{kind: global|script|script-src|script-preload|style, placement}` | 渲染页按行应用 | 新增/改名字段 → 新增行可能被忽略 | 远端表的行**原样透传**，不解析、不改写；我们只额外加两行已知形状（shim/退出按钮），被忽略也只是少了改写和退出入口 |
| 7 | `__DSH_BOOT__` 的内部字段 | `{rev, release:{version}, entries[]}` | 结构变化 | 整块原样透传；只读 `release.version`（可选），读不到就是 `verdict:unknown`，不阻断 |
| 8 | `dsh web --no-open --port N` 与启动日志里的 `?token=` | CLI flag + 日志文本 | flag 改名 → 起不来；日志不再打印 URL → 拿不到 token | token 是**正则抓任何** `https?://…?token=…`（console log + 最近 8 份日志），不依赖具体句子；拿不到时面板直显远端日志尾部，并报 `token-stale` 让你决定是否重启远端 |
| 9 | 远端 POSIX 工具：`ps -eo pid,args`、`ss -ltnp` | 进程/监听表 | 无 `ss` | 已有降级：组合查询失败退回纯 `ps` 判断"是否在跑" |
| 10 | 远端 dsh 运行时版本 | `release.version` 比对 | 远端更新到更高版本 | 默认**拒绝接管**（`allowNewerRemote` 可放行），因为前端 bundle 是本地那份 |
### 故意不依赖的东西（这一版专门拆掉的）

- **不再依赖 `dsh-desktop-session` 这个 cookie 名**：判据只看"是不是渲染页"，cookie 只写进日志。
- **不再依赖 `sec-fetch-mode`**：undici 会发同一个值，用它判会把壳自己的 RPC 送去远端。
- **不依赖 UA 的确切形态**：`sec-ch-ua` / `sec-fetch-dest` / `dsh-app` referer / `Chrome|Electron` 任一命中即算渲染页。
- **不依赖任何远端插件的路由、UI 或内部接口**：yanyan 那几个 400/403 只写进文档，代码里一行都没引用它们的路径；插件更新换接口对我们没有影响，请求只是流过代理。
- **不依赖插件 bundle 的 rev 语义**：只用"远端能不能回 200"当判据，不解析 rev 格式。
- **不依赖注入表的行数与顺序**：整表透传，`rows` 只是计数。
### 三道防线

1. **行为级自检**（每次接管启动时自动跑）：拿远端注入表里**第一条 `plugins/…&rev=…`**，以渲染页身份向本地 Host 请求，期望 200。
   - `ok:true` → 数据面确实在冒充远端；
   - `ok:false` → 记录 `takeover/self-check` 的 `status`/`reason`，并出现在 `/remote-dsh/api` 的 `takeover-state.selfCheck` 里。
   它不认接口名，只认效果，所以**壳怎么改名都能测出来**。
2. **分步降级**：入口地址、注入表、代理三层各自 try/catch 或独立装配，一层坏不至于全盘失效；注入表还有"收集器 → 水闸 → 无"三级。
3. **失败即回退本地**：开机接管总超时（默认 120s，`DSH_REMOTE_BOOT_TIMEOUT_MS` 可调），任何异常都走 `fallback-local`，窗口回到本地模式并在面板上报问题 —— 不会出现"黑窗口没法自救"。
### 桌面端更新后怎么判断还能不能用

看一次启动日志的三行就够：

```json
{"scope":"takeover","event":"boot-table","patched":true,"injectSeam":"collector","localPort":51423,"shim":true}
{"scope":"takeover","event":"self-check","ok":true,"status":200,"injectSeam":"collector"}
{"scope":"tunnel","event":"restored"}
```

`self-check ok:false` 且 `status:404` ⇒ 数据面断了（水闸或协议处理器改了）；`reason` 里带 `ECONNREFUSED` ⇒ 本地 Host 端口变了。把这一行发给我就能定位，不用你猜。

---
## 12. 慢在哪：计时、面板与已经砍掉的开销（0.3.2）
### 为什么接管期间看不到实时进度

开机接管发生在**窗口存在之前**：壳要等 Host 回答 `ready` 才建窗，而 `ready` 就是在等本插件把接管做完。所以"连接上了 → 检查端口 → 正在启动"这种实时刷屏在开机路径上物理上做不到 —— 没有文档可画。能做的只有两件事，都做了：

- 全过程按阶段记时（`progress/stage` + `progress/finish`），**窗口一出现就把明细摆出来**：顶栏退出按钮左边多了一个"接管 31s ✓"芯片，点开是每阶段耗时条、最慢那一步、以及开机自检结果；
- 面板里（本地模式下）实时轮询 `progress`，连接/接管过程中逐阶段显示，不用等结束。

也就是说：慢的时候你看到的不是空白，而是"现在卡在哪一步、已经等了多久"。
### 实测数字（本机 → root192.168.2.4）

| 场景 | 总时长 | 说明 |
| --- | --- | --- |
| 冷启（远端没有 dsh web） | 31–39s | 其中 **~26s 是远端自己加载 120 个插件**后才打印 token，插件无法缩短 |
| 复用已运行的 server | 5.6–6.1s | 全部是插件这侧的开销（ssh 往返 + 认证 + 读首页） |

79 次 ssh 调用共 37.7s，其中 `bash -lc 'command -v dsh'` 单次约 1.9s。
### 这一版砍掉的开销

1. **复用时不再定位 dsh 二进制**：`findDsh` 只在真的要起进程时调用，热路径省约 2s（`ensureUrl('', …)` 传空串，由 ensure-url 按需解析）。
2. **轮询合并成一次往返**：起进程后等 token 的那一轮，原来每 tick 跑两条 ssh（grep token + grep fatal，各约 350ms），现在合成一条、用 `===FATAL===` 分隔；间隔从固定 2s 改为 2s 起、×1.8 递增、封顶 2.5s，30s 的冷启从 ~15 次降到 ~7 次。
3. **停止进程不再本地轮询**：`stopPid` 原来从本地 `ps` 轮询 10 次（约 3.6s 纯 ssh 握手），现在 kill 后由远端 shell 自己等（0.2s × 最多 25 次），一次往返拿到 `GONE` / `FORCED`。
4. **查询不再用登录 shell**：`isRunning` 的 `bash -lc` 改成 `sh -c`（这条命令不需要 profile 里的任何东西）。实测 shell 本身不是瓶颈（两种写法都 0.36s），但少一个变量。
### 一次真实的热启动（0.3.3，笔记本 → root192.168.2.4）

```
确认远端实例                  0ms
检查远端 web 进程         19293ms   ← 本轮唯一的异常值：进程内第一次 ssh
读取已运行实例的 token      2141ms
挂认证前端                    9ms
建立 SSH 隧道               349ms
交换 token 取 cookie        153ms
读取远端首页                 72ms
比对版本                      5ms
安装接管                      3ms
自检（请求一个远端插件包）   1540ms
------------------------------------------------
合计                      23.5s
```

那个 19.3s 是**这次开机进程里的第一条 ssh**：同一台机器、同一条命令，之后每次都是 0.36–0.37s。已经确认不是 `bash -lc`、不是远端负载（复用已运行的 server，没有重载插件）。要啃它就得查出 Windows 上首个 ssh 子进程为什么慢（Defender 首次扫描／进程启动／密钥交换），那是另一个问题，先记在这。
### 还能再快，但要你拍板

Windows 的 OpenSSH **不支持 ControlMaster**（没有 Unix socket），所以"复用同一条 SSH 连接"这条路是死的。剩下唯一的大头是那 26s 冷启，而它只发生在"远端 server 没在跑"的时候 —— 也就是说：

- 退出接管时**不停远端 server**（现在是停的，`leave({forceStop:true})`），下次就是 5.6s 而不是 31s；
- 代价是服务器上常驻一个 dsh web 进程，且你在服务器上更新插件后不会自动生效（要重启它）。

这个取舍没替你做主，现在是两个按钮：窗口里点「退出远程接管」会弹两个选项——**退出并停止远端**（默认推荐）与**退出，保留远端**（下次热启 5s）；面板里也有对应的「退出（保留远端）」。`takeover/exit` 日志里 `keep:true` 即表示这次保留了。

---
## 13. 401 的根因：直连隧道没有 cookie（0.3.3）
### 现象

接管后有些页面打不开，整页是一个 401。日志里查不到这些请求 —— 因为它们**根本没经过本地 Host**。
### 根因（实测）

远端 `dsh web` 的每个响应都要一个 session cookie，而这个 cookie 是**按 authority 签名**的（`127.0.0.1:3080`）。窗口的文档在 `dsh-app://app`，它访问远端走的是本地 Host，Host 会替它补上 cookie。但只要有请求绕过了 Host、直接打到 SSH 隧道，就不带 cookie：

```powershell
PS> Invoke-WebRequest http://127.0.0.1:3080/     # 直连隧道，无 cookie
401   （返回的是远端自己的 "Connect to this Host" 页面）
```

绕过 Host 的路径比想象的多，而且很多是页面脚本够不到的：

- 远端插件**自己渲染的 HTML 文档**（shim 注入不进别人的文档）；
- `<iframe>` / `<a>` / `window.open` / 302 跳到绝对 URL；
- 远端自己发出的 `Location` 头；
- Worker、`sendBeacon`、远程 HTML 里的 `<img>`。

所以逐个改写 URL 是打地鼠，永远补不完 —— 而且每漏一个，用户看到的就是一个打不开的 401 页面。
### 解法：不修补请求，修补"路"

新增 `lib/auth-front.js`：**隧道退到内部端口，本机 3080 由认证前端占住**。

```
浏览器/Host ──▶ 127.0.0.1:3080（认证前端，注入 cookie） ──▶ ssh -L 内部端口 ──▶ 远端 127.0.0.1:3080
```

- cookie 有效期没问题：`ssh -L` 不改 `Host` 头，远端看到的 authority 仍然是 `127.0.0.1:3080`，签名照验；
- `Cookie` 是**替换**不是追加：本地 Host 的 `dsh-desktop-session` 不会被一起送过去（远端不认它）；
- WebSocket 升级也走同一条路（手动写握手 + 双向 pipe），否则 DSH 的 `remote.mux` 会断；
- `set-cookie` 原样透传，所以远端自己刷新 cookie 也能生效；
- 如果 3080 已被占用（多半是上次遗留的隧道），先尝试**只针对自己的隧道**回收：判据是"进程是 ssh + 命令行带 `-N` + 精确带 `-L 3080:127.0.0.1:` + 目标别名在末尾"，命中就结束它并记 `front/reclaimed`；认不出才回退成原来的同端口直连并记 `front/skipped`。宁可少修一类，也不能把能用的接管搞坏，更不能误杀别人的 ssh。

这样，不管请求从哪来 —— Host、页面脚本、别人的文档、iframe、redirect、未来的新插件 —— 出门时都带着 cookie。**这一类 bug 一次性关掉**，不用再跟 URL 改写赛跑。

已知覆盖：远端 dsh 进程的**其他监听端口**（插件自己的端口，实测 9230 与一个随机高位端口）也各自挂了认证前端——每个端口 = 一个前端占住远端 URL 里写的那个号 + 一条退到内部端口的 `-L`。端口清单来自远端进程**自己的监听表**（`ownedPorts`），所以服务器上新装插件、开新端口，下次接管自动带上，不需要改这份代码。某个端口绑不上时按老办法同号直连（记 `front/skipped-port`），不会因此丢掉转发。

---
## 14. 有 cookie 之后仍然 401 的面板：判定错，不是认证错（0.3.4）

cookie 修好之后，MCP 连接器的面板还是白的。日志里留着决定性的那一行：

```json
{"scope":"proxy","event":"pass-local","path":"/mcp-connector/ui/?locale=zh-CN",
 "method":"GET","renderer":false,"cookie":true,"agent":"node"}
```

`renderer:false` + `agent:node` ⇒ 被判定为"本地 Host 的事"，于是本地 Host 回答，而本地 profile 里没有这个插件 → 面板空白/401。实际去问远端：

```
/mcp-connector/ui/?locale=zh-CN   → 200，323357 字节 HTML
```

也就是说：**请求本身没错，是"该由谁来回答"判错了**。壳的主进程会用 Node 的 fetch 直接去取插件面板的 HTML（没有 Chromium 的 `sec-fetch-*`、没有 `dsh-app://` referrer），这类请求看起来和"壳自己读本地设置"一模一样，光看请求头分不开。
### 判定改成"先问，再看"

不再靠请求头猜，也不靠路径名写死（改名就废）。规则：

1. 有 Chromium 标记 ⇒ 远端回答（照旧）；
2. 没有标记、但路径在**壳自己的启动握手清单**里（`/api/account/getState`、`/api/credentials/describe`、`/api/llm/listConfigurableProviders`、`/api/productAnalytics/*`、`/api/settings/describe`、`/api/remote.mux`）⇒ 本地回答。这份清单是"壳跟自己说话"，远端答了就会读到**别人的**配置；
3. 其余没有标记的 GET/HEAD ⇒ **先发给远端**，只有远端回 401/403/404/405/410/501（含义是"我这没这条路由"）才交回本地 Host。带 body 的方法不重放，保持原样。

回退用的是 Host 自己的 `next()`，不是再发一次 HTTP —— 实测这个壳的本地 Host **根本不监听 TCP 端口**（`webServer.port` 只是名义端口，57162 上没有任何 socket），所以"再问一次本地"只能走同一套进程内水闸。
### 重启后的实测

- `pass-local` 只剩那 7 条启动握手，`/mcp-connector/ui/` 不再出现在里面；
- `/mcp-connector/ui/?locale=zh-CN` → **200**，`ui/assets/*.png|svg` 也都 200；
- `probe-local` 一条都没有（说明这些请求远端都有，不需要回退）；
- 真正的 401 归零。
### 仍然修不了的那一类（证据）

会话管理器的接口是**远端自己拒绝**的，跟 cookie、跟判定都无关 —— 绕过本插件、直接在认证前端上请求：

```
/api/dsh-yanyan-session-hub/list          → 403 {"ok":false,"error":"forbidden","message":"请求未通过 DSH 准入裁决。"}
/api/dsh-yanyan-session-hub/index-status  → 403 同上
/mcp-connector/smart-control/capabilities → 404（远端没有这条路由）
```

这些 yanyan 插件要求宿主提供 `connection.requestRejection`，而远端 dsh **0.3.0-rc.1 全包里没有这个符号**（`whale-balance` 也在报"宿主信任栅栏不可用"）。它们要么没包 try/catch（`subagent` → 400 空响应），要么包了（`toolkit`/`session-hub` → 403）。**只有升级服务端的 dsh 才能修**，客户端无解 —— 这是"服务端不能动"这条约束下的硬边界，不是插件偷懒。
### 附带修的一个坑

`node --test` 的子进程里 `execArgv` 不一定带 `--test`，于是测试写进了**真实**日志（我这次就是被自己测试写进去的 stage 行误导了一会儿）。现在 `npm test` 会带 `--env-file=.env.test`，显式设 `DSH_REMOTE_CLIENT_TEST=1`；实测跑完测试真实日志增长 **0 字节**。

---

---

## 15. 兼容 0.2.2-rc.x 桌面端（0.3.6）

0.2.2-rc.x 与 0.2.3-alpha.1+ 的桌面壳在 `ready.url` 的构造上不同，导致同一份插件在两个版本上的表现不同：

| 桌面壳 | `ready.url` 来源 | `webserver/request` / `webserver/upgrade` | 窗口实际请求去向 |
| --- | --- | --- | --- |
| 0.2.2-rc.x | `connection.authenticatedUrl(...)` | 不存在（只有 `connection/request`，且只覆盖 `/api`） | 壳把渲染页请求转发到 `ready.url`，即被插件改写后的**远端** |
| 0.2.3-alpha.1+（含 0.3.x） | `${webServer.protocol}//127.0.0.1:${port}/` | 存在 | 本地 Host；本地代理再把渲染页请求送到远端 |

### 15.1 症状

0.2.2-rc.5 上接管后，点顶栏「接管耗时」或「退出远程接管」会报：

```
读取失败：Failed to execute 'json' on 'Response': Unexpected end of JSON input
```

原因是控制面 `/remote-dsh/api` 走的是同源相对路径，被桌面壳转发到了远端 `dsh web`；远端没有这条路由，对 POST 回 `405` 且响应体为空，前端 `response.json()` 直接抛错。同时开机自检请求本地 Host 的远端插件包也得到 `404`（本地 Host 没有代理层，`self-check ok:false status:404`），看起来像数据面断了。

### 15.2 修复

- **控制面双路径**（`lib/exit-overlay.js` + `lib/api.js` + `lib/index.js`）：注入脚本先走同源相对路径；失败后回退到「本地 Host 绝对地址 + 每进程随机 token」（`x-dsh-remote-token`）。token 由 `apply()` 用 `randomBytes(24)` 生成，只在进程内有效；`makeHandler` 原本就支持这个 header，CORS 预检由插件自己应答，不再经过壳的准入闸门。
- **自检回退**（`lib/takeover.js`）：本地 Host 探测不 OK 时，用远端基址 + 远端 cookie 再探测一次，成功则返回 `{ ok:true, road:'remote-direct' }`。只有 `isDirectShell(localVersion)` 为真（版本 < `0.2.3-alpha.1`）才启用这条回退，避免 0.3.x 把「本地代理坏了」误报成通过。
- **WebSocket 不改写**（`lib/takeover.js`）：direct 模式下窗口直连远端 authority（经认证前端），所以 shim 以 `localPort: 0` 关闭 WebSocket 重写，避免把 `/api/remote.mux` 连到本地 dsh。0.3.x 行为不变。
- **回归用例**：`test/compat-0.2.2.test.js` 覆盖版本判断、token 鉴权、退出脚本默认/回退形态、自检远端回退；`test/takeover.test.js` 增加 0.3.x 仍改写 WebSocket 的断言。

### 15.3 验证记录（0.2.2-rc.5 实机）

- 本地 Host `/remote-dsh/api` 直接 POST 返回 200 + 124 字节 JSON；
- 远端 3080 上 POST `/remote-dsh/api` 返回 `405 0`（空响应体）；
- 官方仓库 `dsh-v0.2.2-rc.5` 的 `apps/desktop-host/src/index.ts:135` 用 `ctx.connection.authenticatedUrl(...)` 生成 `ready.url`；`dsh-v0.2.3-alpha.1:165` 改为本地 URL；
- npm 包对比：`dsh-host-webserver` 0.2.2-rc.5 无 `webserver/request`，0.2.3-alpha.1 起有；
- 测试：`node --env-file=.env.test --test "test/*.test.js"`，162 项全部通过。
