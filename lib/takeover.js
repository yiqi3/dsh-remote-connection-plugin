// Desktop takeover: make the shell's own main window run against a remote Host
// reached through an SSH tunnel, instead of the local one it started.
//
// This generation of shell takes its window URL straight from its Host
// (`ready.url` is built from webServer.port) and blocks navigations away from
// `dsh-app://app`, so nothing on the Host side can repoint the window. What can
// be done — and what makes the window render the remote at all — is to keep the
// local Host as the window's peer and answer everything it serves from the
// remote: installDataProxy forwards every renderer request (`/api` HTTP and
// WebSocket, plus the revisioned `plugins/…` bundles) through the tunnel with
// the remote cookie, and installTakeover swaps the boot injection table for the
// remote's, so the document loads the remote plugin graph instead of the local
// one. The shell's own `dsh-desktop-session` cookie is local-only and is not
// accepted by the remote, hence the cookie substitution.
import { loadSshHosts } from './sshconfig.js'
import { stopPid, stopRemoteWeb } from './remote.js'
import { ensureUrl, staleError, ownedPorts } from './ensure-url.js'
import { openForward, remotePortOf, localizeUrl } from './forward.js'
import { createAuthFront, pickFreePort } from './auth-front.js'
import { reclaimStaleTunnel } from './port-reclaim.js'
import { rowsFromIndexHtml, releaseOf, localRelease, versionVerdict, compareVersions } from './index-html.js'
import { clearState } from './state.js'
import { logEvent, errorText } from './log.js'
import { installDataProxy } from './proxy.js'
import { renderShimScript } from './loopback-shim.js'
import { beginRun, stage, note, finish } from './progress.js'
// Active takeover states by alias; `close` releases the tunnel.
const takeovers = new Map()
function findHost(alias) {
  const host = loadSshHosts().find((h) => h.alias === alias)
  if (!host) throw new Error('~/.ssh/config 里没有主机: ' + alias)
  return host
}
function tokenOf(url) {
  try { return new URL(url).searchParams.get('token') ?? '' } catch { return '' }
}
// Exchange the remote launch URL for the cookie the remote issued.
async function authenticate(base, token) {
  const response = await fetch(base + '/?token=' + encodeURIComponent(token), { redirect: 'manual' })
  const cookie = response.headers.get('set-cookie')
  await response.body?.cancel()
  logEvent('takeover', 'authenticate', { status: response.status, hasCookie: cookie !== null })
  if (response.status === 401) throw staleError()
  if (response.status !== 303 || cookie === null) throw new Error('远程 Host 认证失败（状态 ' + response.status + '）')
  const end = cookie.indexOf(';')
  return end < 0 ? cookie : cookie.slice(0, end)
}
async function fetchIndex(base, cookie) {
  const response = await fetch(base + '/', { headers: { cookie } })
  if (!response.ok) throw new Error('读取远程首页失败（状态 ' + response.status + '）')
  return response.text()
}
// Remote plugins may listen on their own loopback port and emit ABSOLUTE urls,
// so the browser dials that port on THIS machine. Ports are taken from the
// remote dsh process's own listener set — see ownedPorts in ensure-url.js.
async function prepare(alias, options) {
  logEvent('takeover', 'prepare-start', { alias, restart: options.restart === true })
  beginRun('接管 ' + alias, { alias })
  const host = findHost(alias)
  // Deliberately NOT locating the dsh binary here: `command -v dsh` costs ~2s on
  // the tested host and is only needed to START a server. A warm server is the
  // fast path and must not pay for it — ensure-url resolves the binary itself
  // when (and only when) it has to launch one.
  stage('确认远端实例')
  const { url, startedPid, existingPid, ports: portsOfDsh } = await ensureUrl(alias, '', options)
  const port = remotePortOf(url)
  if (!port) throw new Error('URL 里没有端口: ' + url)
  // Forward every loopback port the remote dsh process itself owns, not just the
  // one in its launch URL. A plugin may listen on its own port and emit ABSOLUTE
  // urls (wallpaper-engine serves scene payloads from a second listener), so the
  // browser dials that port on THIS machine. Ownership is the whole rule: ports
  // belonging to ssh/redis/anything else are excluded by construction, so this
  // needs no per-plugin knowledge and no maintenance when a plugin is added,
  // renamed, or given another port.
  //
  // The port set is known BEFORE the tunnel opens, so all of it goes into the
  // first `-L`. Opening with the base port and then closing/reopening to add the
  // others raced the dying ssh: the reuse check still saw the old listener, the
  // new process was never spawned, and every request through the "tunnel" got
  // ECONNREFUSED (502) — which is fatal for the shell's own welcome RPC.
  const extraPorts = ownedPorts({ rows: (portsOfDsh || []).map((p) => ({ ports: [p] })) }, port)
  // The auth front owns the port the remote's authority names (3080); the tunnel
  // takes a private port and the front feeds it the remote cookie. That is what
  // makes requests which never touch the local Host — remote-rendered documents,
  // iframes, redirects, workers — authenticate instead of showing the 401 page.
  // If 3080 is already held (a leftover tunnel from an earlier launch), fall back
  // to the plain same-port tunnel: worse (cookie-less escapes still 401) but it
  // must never turn a working takeover into a broken one.
  stage('挂认证前端', '127.0.0.1:' + port)
  let front = await createAuthFront({ listenPort: port }).catch(async (error) => {
    // A tunnel left behind by an earlier launch can still hold the port. Reclaim
    // it (only from something that proves it is our own tunnel — see
    // port-reclaim.js) and retry once, because otherwise this whole boot silently
    // degrades to cookie-less direct requests and the 401s come back.
    if (error && error.code === 'EADDRINUSE') {
      const reclaimed = await reclaimStaleTunnel({ alias, port }).catch(() => ({ killed: [] }))
      if (reclaimed.killed.length) {
        logEvent('front', 'reclaimed', { alias, port, killed: reclaimed.killed })
        return createAuthFront({ listenPort: port }).catch((again) => {
          logEvent('front', 'skipped', { alias, port, error: errorText(again) })
          return null
        })
      }
    }
    logEvent('front', 'skipped', { alias, port, error: errorText(error) })
    return null
  })
  const tunnelPort = front ? await pickFreePort() : port
  if (front) front.setTarget(tunnelPort)
  // Every other port the remote dsh process owns gets the same treatment: a front
  // on the number the remote's absolute URLs name, and a private local port for
  // the tunnel. Without this, "the browser would have shown it" features served
  // from a second listener (a plugin's own port) still arrive cookie-less — the
  // one hole left after the base port was fixed. A port that cannot be bound is
  // forwarded the old way (same number, no front) rather than dropped.
  const fronts = front ? [front] : []
  const mapping = []
  for (const extra of extraPorts) {
    const local = await pickFreePort()
    const extraFront = await createAuthFront({ listenPort: extra }).catch((error) => {
      logEvent('front', 'skipped-port', { alias, port: extra, error: errorText(error) })
      return null
    })
    if (extraFront) {
      extraFront.setTarget(local)
      fronts.push(extraFront)
      mapping.push({ local, remote: extra })
    } else {
      mapping.push({ local: extra, remote: extra })
    }
  }
  stage('建立 SSH 隧道', 'port ' + port + (extraPorts.length ? ' +' + extraPorts.length : ''))
  let forward
  try {
    forward = await openForward(alias, port, extraPorts, front ? { localPort: tunnelPort, mapping } : { mapping })
  } catch (error) {
    // The fronts were bound first (they have to be, they own the authority ports):
    // if the tunnel never opens, let them go instead of squatting for this process.
    for (const one of fronts) { try { one.close() } catch { /* gone */ } }
    throw error
  }
  const reused = forward.reused === true
  if (extraPorts.length) logEvent('takeover', 'forwarded-ports', { alias, ports: extraPorts })
  // Same authority on loopback: the remote signs its cookie over it, and the front
  // hands that same authority to the tunnel, so the signature stays valid.
  const base = localizeUrl(url, port).replace(/\?.*$/, '').replace(/\/+$/, '')
  const token = tokenOf(url)
  const close = () => {
    for (const one of fronts) { try { one.close() } catch { /* already gone */ } }
    try { forward.close() } catch { /* already gone */ }
  }
  try {
    stage('交换 token 取 cookie')
    const cookie = await authenticate(base, token)
    // Every later request through any front carries it, whoever sent it.
    for (const one of fronts) one.setCookie(cookie)
    if (front) logEvent('front', 'ready', { alias, port, tunnel: tunnelPort, extras: mapping.length })
    stage('读取远端首页')
    const injections = rowsFromIndexHtml(await fetchIndex(base, cookie))
    stage('比对版本')
    const release = releaseOf(injections)
    const local = localRelease(options.installDir)
    const verdict = versionVerdict(local, release)
    // An unreadable local manifest must not block a takeover: the remote is
    // already authenticated and tunnelled, so report the unknown verdict.
    if (verdict.state === 'unknown') logEvent('takeover', 'version-unknown', { alias, local: Boolean(local) })
    const state = {
      alias, host, base, token, cookie, port, injections, release, local, verdict, forward, front, fronts, tunnelPort, mapping, startedPid, close, extraPorts,
      async stopRemote({ force } = {}) {
        if (state.startedPid) return stopPid(alias, state.startedPid)
        // A borrowed server is normally left alone; `force` is the exit control's
        // explicit "stop it" and re-discovers the pid on the remote side.
        if (force === true) return stopRemoteWeb(alias, state.port)
        return { ok: true, stopped: false, reason: 'not-started-here' }
      },
    }
    logEvent('takeover', 'ready', { alias, port, version: release.version, startedPid })
    note('远端已就绪，剩余工作：安装接管与自检')
    return state
  } catch (error) {
    close()
    if (error && error.code === 'token-stale') {
      if (!error.pid && existingPid) error.pid = existingPid
      if (!error.port) error.port = remotePortOf(url)
    } else if (error && reused) {
      // The port answered before this call opened a tunnel, so it was either a
      // tunnel from a previous launch or an unrelated local program. A stale
      // remote cookie is handled above; every other failure here is far more
      // likely to be the foreign-listener case, which is worth saying out loud
      // instead of leaving a bare 401/200 from the wrong server.
      const hint = '（本地端口 ' + port + ' 上已有服务在响应，它可能是本插件上次建立的隧道，' +
        '也可能是其他程序占用了该端口；如果不是隧道，请先释放端口再重试。）'
      error.message = String(error.message || error) + hint
    }
    logEvent('takeover', 'prepare-failed', { alias, code: error?.code, error: errorText(error) })
    finish(false, errorText(error))
    throw error
  }
}
export function remember(state) {
  if (state?.alias) takeovers.set(state.alias, state)
}
export function forget(alias, state) {
  if (takeovers.get(alias) === state) takeovers.delete(alias)
}
export function closeTakeover(alias) {
  const state = takeovers.get(alias)
  if (!state) return false
  state.close()
  takeovers.delete(alias)
  return true
}
export function closeAll() {
  for (const alias of [...takeovers.keys()]) closeTakeover(alias)
}
// Exit a takeover: drop the tunnel, stop the remote server this launch owned
// (`forceStop` also stops one it merely borrowed), and forget the durable
// selection so the next start is local again.
export async function exitTakeover(alias, options = {}) {
  const state = takeovers.get(alias)
  const force = options.forceStop === true
  // `keep` leaves the remote server running even when this plugin started it.
  // The trade is stated in the UI: the next takeover reuses a warm server
  // (~5s instead of ~31s), but a plugin updated on the server keeps running the
  // old code until that process is restarted.
  const stopped = options.keep === true
    ? { ok: true, stopped: false, reason: 'kept' }
    : state ? await state.stopRemote({ force }).catch((error) => ({ ok: false, error: String(error) })) : undefined
  closeTakeover(alias)
  if (options.forget !== false) clearState()
  logEvent('takeover', 'exit', { alias, hadState: Boolean(state), force, keep: options.keep === true, stopped })
  return { closed: Boolean(state), stopped }
}
export function takeoverState(alias) {
  const state = takeovers.get(alias)
  if (!state) return undefined
  const { base, port, release, local, verdict, startedPid, selfCheck } = state
  return { alias: state.alias, url: base, port, release, local, verdict, startedPid, selfCheck }
}
// The boot table the window will receive. The Desktop shell of this
// generation always serves its own local document (dsh-app://app) and never
// navigates to the remote address, but that document speaks to the Host through
// the `dsh-app:` protocol handler, which forwards every non-asset path to
// `ready.url` — the local Host. installDataProxy makes that Host answer like the
// remote one, so the revisioned `plugins/??…&rev=…` bundles below are served by
// the remote as well; that is what turns "the same data" into "the same UI".
//
// The table is delivered by `ready.injections` → `dsh-desktop:boot`, and every
// subscriber of `webserver/index-inject` pushes into it in activation order. A
// listener can therefore only clear what ran before it, and any plugin activated
// later would append its LOCAL rev-locked row to a remote boot protocol — one
// 404 on a `script-src` is enough to reject the whole boot. Substituting the
// collector itself is order-proof: whoever collects gets exactly the remote
// table, plus the exit control.
// `webServer.port` is the documented shape, but the service also answers
// `getOrigin()`; when only that survives (a frozen or proxied service), read the
// port out of it so WebSocket rewriting still has a target.
function localPortOf(webServer) {
  try {
    const origin = typeof webServer?.getOrigin === 'function' ? webServer.getOrigin() : ''
    return Number(new URL(origin).port) || 0
  } catch {
    return 0
  }
}
function remoteTable(state, exitScript, shimScript) {
  const rows = [...state.injections]
  // The absolute-URL shim has to be installed before the first remote bundle
  // runs, so it goes in front of everything the remote document contributed.
  if (shimScript) rows.unshift({ kind: 'script', placement: 'head', text: shimScript })
  // With the remote table applied the local pane is gone from the window, so
  // without this row the taken-over window offers no way back.
  if (exitScript) rows.push({ kind: 'script', placement: 'body', text: exitScript })
  return rows
}
// A seam that silently stops working is worse than one that fails loudly: the
// window then renders LOCAL plugins against remote data (or a blank list) and
// nothing says why. This check is deliberately BEHAVIOURAL — it asks the local
// Host for ONE revisioned plugin bundle taken from the remote boot table, and
// expects the remote to answer it. It pins no interface name: whichever way a
// later shell renames the water-falls, the collector, or the protocol handler,
// this request stops reaching the remote and the log says `self-check ok:false`.
export function probePathOf(rows) {
  for (const row of rows || []) {
    const kind = row && row.kind
    if ((kind === 'script-src' || kind === 'script-preload') && typeof row.src === 'string' && row.src.startsWith('plugins/')) return row.src
  }
  return ''
}
// Two roads, matching the two shell generations:
//
//  - local-proxy: the local Host mirrors renderer requests to the remote
//    through the `webserver/request` waterfall (0.3.x).
//  - remote-direct: the shell builds `ready.url` from `authenticatedUrl()`
//    (0.2.2-rc.x); this plugin rewrites that to the remote, so the renderer
//    talks to the remote directly through the auth front. There is no local
//    proxy to probe — the road the window uses is the remote base.
//
// A probe that only checks the local Host reports a false 404 on 0.2.2-rc.x
// even though the window loads fine. When the local road is not OK, the remote
// base (with its cookie) is tried; `road` records which one answered.
// Shells before 0.2.3-alpha.1 build `ready.url` from
// `connection.authenticatedUrl()`, which this plugin rewrites to the remote: the
// window then talks to the remote authority (through the auth front) instead of
// the local Host. Those shells also dropped the `webserver/request` /
// `webserver/upgrade` waterfall, so the local proxy cannot work. 0.2.3-alpha.1
// brought the waterfall back and keeps the local Host as the window's peer.
const DIRECT_SHELL_BOUNDARY = '0.2.3-alpha.1'
export function isDirectShell(localVersion) {
  if (typeof localVersion !== 'string' || !localVersion) return false
  return compareVersions(localVersion, DIRECT_SHELL_BOUNDARY) < 0
}
export async function selfCheck({ port, path, timeoutMs = 8000, base = '', cookie = '' } = {}) {
  if (!path || (!port && !base)) return { ok: false, reason: 'no-probe' }
  const probe = async (target, withCookie) => {
    const headers = { 'sec-ch-ua': '"Chromium";v="1"', 'user-agent': 'Mozilla/5.0 Chrome/1', accept: '*/*' }
    // The remote road needs the remote cookie; the local-proxy road identifies
    // the caller as the renderer and lets the proxy substitute the cookie.
    if (withCookie && cookie) headers.cookie = cookie
    const response = await fetch(target.replace(/\/+$/, '') + '/' + String(path).replace(/^\/+/, ''), {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    })
    await response.body?.cancel()
    return { ok: response.ok, status: response.status }
  }
  let local = { ok: false, reason: 'no-probe' }
  if (port) {
    try { local = await probe('http://127.0.0.1:' + port, false) } catch (error) { local = { ok: false, reason: String(error?.message || error) } }
    // A rev-less 404 is the local Host answering: the local build cannot serve
    // the remote's revision, which is exactly the seam being broken.
    if (local.ok) return local
  }
  if (base) {
    try {
      const remote = await probe(base, true)
      if (remote.ok) return { ...remote, road: 'remote-direct' }
    } catch { /* fall through to the local verdict */ }
  }
  return local
}
export function installTakeover(ctx, state, exitScript) {
  const connection = ctx.get('connection')
  const webServer = ctx.get('webServer')
  if (!connection || !webServer) {
    throw new Error('接管需要 connection 与 webServer 服务，当前壳缺: ' + [connection ? '' : 'connection', webServer ? '' : 'webServer'].filter(Boolean).join('、'))
  }
  // The window talks to its own Host on this port; the shim needs it to point
  // WebSocket URLs (which cannot be relative) back at the proxy.
  const localPort = Number(webServer.port) || localPortOf(webServer)
  // Shell generations differ: 0.3.x keeps `ready.url` on the local Host and the
  // local proxy answers the window; 0.2.2-rc.x builds `ready.url` from
  // `authenticatedUrl()`, which this plugin rewrites to the remote, so the
  // window talks to the auth front (remote authority) directly. In that mode a
  // WebSocket URL on the remote port must STAY there: rewriting it to the local
  // Host port would connect to the LOCAL dsh's `/api/remote.mux` instead of the
  // remote one. `localPort: 0` disables the WebSocket rewrite for that mode.
  const direct = isDirectShell(state.local?.version)
  const shimScript = renderShimScript({ basePort: state.port, localPort: direct ? 0 : localPort })
  stage('安装接管（换注入表 + 装代理）', 'localPort ' + localPort + (direct ? ' direct' : ''))
  // Only the "open in browser" entry point depends on this, so a shell that
  // makes it read-only must not cost the whole takeover.
  const originalUrl = connection.authenticatedUrl
  let browserUrlPatched = false
  try {
    connection.authenticatedUrl = () => state.base + '/?token=' + encodeURIComponent(state.token)
    browserUrlPatched = connection.authenticatedUrl !== originalUrl
  } catch {
    browserUrlPatched = false
  }
  if (!browserUrlPatched) logEvent('takeover', 'no-browser-url', { reason: 'authenticatedUrl is not writable' })
  const originalCollect = webServer.collectIndexInjections
  let patched = false
  if (typeof originalCollect === 'function') {
    try {
      webServer.collectIndexInjections = function () { return remoteTable(state, exitScript, shimScript) }
      patched = webServer.collectIndexInjections !== originalCollect
    } catch {
      patched = false
    }
  }
  // A frozen service rejects the substitution; the waterfall still gets the
  // remote table (minus any row a later-activated plugin appends).
  let disposeRows = () => {}
  let injectSeam = patched ? 'collector' : 'none'
  if (!patched) {
    try {
      disposeRows = ctx.on('webserver/index-inject', (table) => {
        table.length = 0
        table.push(...remoteTable(state, exitScript, shimScript))
      })
      injectSeam = 'waterfall'
    } catch (error) {
      injectSeam = 'none'
      logEvent('takeover', 'no-inject-seam', { error: errorText(error) })
    }
  }
  // The window's own Host is local; this is what makes that Host's answers come
  // from the remote. Without it the takeover is invisible: the shell keeps
  // reading the local session store and nothing of the remote shows up.
  const disposeProxy = installDataProxy(ctx, { port: state.port, cookie: state.cookie })
  logEvent('takeover', 'boot-table', { rows: state.injections.length + 2, patched, injectSeam, localPort, shim: Boolean(localPort), direct })
  // Prove the seam on this boot instead of assuming it: the answer is recorded on
  // the state (and reported by the pane API) so "remote data, local UI" can never
  // pass for a working takeover.
  const probe = probePathOf(state.injections)
  state.selfCheck = { ok: false, reason: 'pending' }
  stage('自检（请求一个远端插件包）', probe ? probe.slice(0, 48) : 'no-probe')
  // The run is closed by whichever comes first: the check answering, or this
  // fallback — a takeover that hangs has to stop looking "in progress" too.
  const fallback = setTimeout(() => finish(true, 'installed'), 9000)
  if (typeof fallback.unref === 'function') fallback.unref()
  selfCheck({ port: localPort, path: probe, base: direct ? state.base : '', cookie: state.cookie })
    .then((result) => {
      state.selfCheck = { ...result, probe: probe.slice(0, 72), injectSeam, at: new Date().toISOString() }
      note('自检 ' + (result.ok ? '通过 ' + result.status : '失败 ' + (result.reason || result.status)))
      finish(true, 'self-check ' + (result.ok ? 'ok' : 'fail'))
      logEvent('takeover', 'self-check', state.selfCheck)
    })
    .catch((error) => {
      state.selfCheck = { ok: false, reason: errorText(error) }
      note('自检失败：' + state.selfCheck.reason)
      finish(true, 'self-check error')
      logEvent('takeover', 'self-check', state.selfCheck)
    })
  return () => {
    disposeProxy()
    connection.authenticatedUrl = originalUrl
    disposeRows()
    if (patched) webServer.collectIndexInjections = originalCollect
  }
}
export { prepare, authenticate, fetchIndex }