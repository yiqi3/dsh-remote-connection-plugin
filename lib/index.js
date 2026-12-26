import { randomBytes } from 'node:crypto'
import { loadSshHosts } from './sshconfig.js'
import { run } from './ssh.js'
import { findDsh, installDsh, isRunning, launchDsh, stopPid, stopRemoteWeb, waitForUrl, PROBE_CMD, parseProbe } from './remote.js'
import { openForward, remotePortOf, localizeUrl } from './forward.js'
import { closeTakeover, closeAll, exitTakeover, takeoverState, prepare } from './takeover.js'
import { clearState, readState, writeState } from './state.js'
import { makeHandler } from './api.js'
import { installStartupTakeover } from './startup.js'
import { getProbe, setProbe, dropProbe, clearProbes } from './probe-cache.js'
import { chooseLaunchPort } from './ensure-url.js'
import { bindShellUrl, setOrigin, shellUrl } from './shell-url.js'
import { restartShell } from './shell-restart.js'
import { loginInfoOf } from './official.js'
import { snapshot as progressSnapshot, finish as finishProgress } from './progress.js'
import { logEvent, errorText, logPath, redact } from './log.js'

const PREFIX = '/remote-dsh/api'
const sessions = new Map()
// Set when a saved takeover could not be restored at boot because the running
// server's token is gone. The shell stays local and the pane asks the user.
let startupIssue = null

function findHost(alias) {
  const host = loadSshHosts().find((h) => h.alias === alias)
  if (!host) throw new Error('~/.ssh/config 里没有主机: ' + alias)
  return host
}

function session(alias) { if (!sessions.has(alias)) sessions.set(alias, { forward: null, url: '', dshPath: '' }); return sessions.get(alias) }

// The url start() stored for a connected host; '' when it was never connected.
const urlOf = (alias) => (typeof alias === 'string' && sessions.get(alias)?.url) || ''

function dropSession(alias) {
  const s = sessions.get(alias); if (!s) return
  try { s.forward?.close() } catch { /* already gone */ }
  sessions.delete(alias)
}

async function probe(alias) {
  findHost(alias)
  // One ssh connection does the whole probe: link check + dsh lookup + running
  // state. On parse the code is 0 (or the probe itself threw for ssh failure).
  const r = await run(alias, PROBE_CMD, 20000)
  if (r.code !== 0) throw new Error('SSH 连接失败: ' + r.out.trim().split(/\r?\n/).slice(-1)[0])
  const p = parseProbe(r.out)
  session(alias).dshPath = p.dshPath
  return { alias, dshPath: p.dshPath, missing: !p.dshPath, running: p.running, pid: p.pid }
}

async function install(alias) { const r = await installDsh(alias); if (r.ok) session(alias).dshPath = r.dshPath; return r }

async function start(alias) {
  findHost(alias)
  const s = session(alias)
  const dshPath = s.dshPath || (await findDsh(alias))
  if (!dshPath) throw new Error('远端没有 dsh，请先安装')
  s.dshPath = dshPath
  const state = await isRunning(alias)
  // A preview start must land on the same fixed UI port the takeover tunnel
  // expects, so the pane's url is the one a later takeover reuses unchanged.
  const launched = state.running ? null : await launchDsh(alias, dshPath, await chooseLaunchPort(alias))
  if (!state.running && !launched.logPath) throw new Error('启动 dsh web 失败（没拿到日志路径）')
  const logPath = launched ? launched.logPath : ''
  const url = await waitForUrl(alias, logPath, state.running ? 3 : 20, state.running ? 800 : 2000)
  if (!url) throw new Error('未能从远端取得可用的 token URL')
  const port = remotePortOf(url)
  if (!port) throw new Error('URL 里没有端口: ' + url)
  try { s.forward?.close() } catch { /* already gone */ }
  s.forward = await openForward(alias, port)
  s.url = localizeUrl(url, port)
  return { alias, url: s.url, remotePort: port, started: !state.running, verified: true }
}

// Validate a takeover without committing it: the pane shows the version
// verdict and the user decides whether to apply and restart. The server this
// probe started is reported so the applied record can own exactly that pid.
// Successful probes are cached briefly; see probe-cache.js.
async function takeover(alias, installDir, restart) {
  if (restart !== true) {
    const cached = getProbe(alias)
    if (cached) return cached
  }
  try {
    const state = await prepare(alias, { installDir, restart })
    const result = { alias: state.alias, url: state.base, port: state.port,
      release: state.release, local: state.local, verdict: state.verdict, startedPid: state.startedPid || '' }
    // The probe only validates; the choice takes effect after a restart, so
    // release the tunnel now. apply-takeover records the verified metadata.
    state.close()
    // The probe is over: stop its clock so a cancelled dialog no longer shows
    // "接管进行中" with seconds still ticking.
    finishProgress(true, 'probe')
    if (restart !== true) setProbe(alias, result)
    return result
  } catch (error) {
    // A running server with no recoverable token is a question, not a failure:
    // the pane asks whether this plugin may stop and restart it.
    if (error && error.code === 'token-stale') {
      finishProgress(true, 'needs-restart')
      return { needsRestart: true, pid: error.pid, port: error.port, message: error.message }
    }
    throw error
  }
}

// Commit the choice. It takes effect on the next start because the shell
// performs its ready handshake once per launch. Recording the pid lets a later
// exit stop the exact process, even after a restart lost the in-memory session.
function applyTakeover(alias, allowNewerRemote, startedPid, remotePort) {
  findHost(alias)
  dropProbe(alias)
  writeState({
    takeover: alias,
    allowNewerRemote: allowNewerRemote === true,
    startedByUs: typeof startedPid === 'string' && startedPid ? startedPid : undefined,
    remotePort: Number.isSafeInteger(remotePort) ? remotePort : undefined,
  })
  return { alias, applied: true, needsRestart: true }
}

// Leave the takeover: drop the tunnel, stop the remote server this plugin
// started (including one recorded by an earlier launch), and forget the
// selection so the next start is local. The saved pid is the fallback when the
// in-memory takeover state is gone after a restart.
//
// `forceStop` is what the in-window exit control sends: it means "leave nothing
// running on the server", including a `dsh web` this plugin merely borrowed.
// Without it a pre-existing server survived every exit, so a plugin update on
// the server never took effect — the old process kept serving the old code.
async function leave(params = {}) {
  const forceStop = params.forceStop === true
  const keep = params.keep === true
  const saved = readState()
  const alias = saved.takeover
  const failed = (error) => ({ ok: false, error: String(error) })
  let stopped
  if (alias) {
    stopped = (await exitTakeover(alias, { forceStop, keep }).catch(failed)).stopped
    const alreadyStopped = stopped && stopped.ok !== false && stopped.stopped === true
    // `keep` short-circuits both stop paths: the destructive one the user clicked
    // AND the fallback that kills a pid remembered from an earlier launch.
    if (!keep && stopped === undefined && saved.startedByUs) stopped = await stopPid(alias, saved.startedByUs).catch(failed)
    if (!keep && forceStop && !alreadyStopped) {
      const forced = await stopRemoteWeb(alias, saved.remotePort).catch(failed)
      stopped = forced && forced.ok === false ? stopped || forced : forced
    }
    if (stopped === undefined) stopped = { ok: true, stopped: false, reason: 'not-started-here' }
  }
  clearState()
  clearProbes()
  for (const key of [...sessions.keys()]) dropSession(key)
  closeAll()
  return { alias: alias ?? null, stopped, needsRestart: true }
}
// The official remote-connection surfaces of the host the pane shows: a pure
// read of the url start() stored, so an unconnected host answers '' (the pane
// hides those buttons) and no ssh, restart, or session is created here.
function loginInfo(alias) { return loginInfoOf(urlOf(alias)) }

// Remote's own web log tail, redacted, for the connect modal's output box.
async function remoteLog(alias) {
  findHost(alias)
  const r = await run(alias,
    'for f in "$HOME/.dsh/web-console.log" $(ls -t "$HOME/.dsh/logs"/*.log 2>/dev/null | head -5); do ' +
    '[ -f "$f" ] && tail -n 40 "$f"; done 2>/dev/null | tail -n 40', 20000)
  return { log: redact(r.out).split(/\r?\n/).filter((l) => l.trim()).slice(-40) }
}

async function dispatch(method, params, installDir) {
  if (method === 'hosts') return { hosts: loadSshHosts().map(({ alias, host, port, user }) => ({ alias, host, port, user })) }
  if (method === 'probe') return probe(params.alias)
  if (method === 'install') return install(params.alias)
  if (method === 'start') return start(params.alias)
  if (method === 'takeover') return takeover(params.alias, installDir, params.restart === true)
  if (method === 'apply-takeover') return applyTakeover(params.alias, params.allowNewerRemote, params.startedPid, params.remotePort)
  if (method === 'leave') return leave(params)
  if (method === 'state') return { state: readState(), startupIssue, logPath: logPath() }
  // Includes the boot self-check: `ok:false` here means the shell no longer
  // answers like the remote (a renamed seam after a shell update), which is the
  // one failure this plugin cannot fix by itself.
  if (method === 'takeover-state') return { state: takeoverState(params.alias) }
  // Official remote connection: the token URL to copy + the entry the frame opens.
  if (method === 'login-info' || method === 'official-entry') return loginInfo(params.alias)
  // Remote's own web log tail, shown in the connect modal after a start.
  if (method === 'remote-log') return remoteLog(params.alias)
  // Read-only diagnostic: exactly what the Desktop shell would receive as its
  // window URL right now. A local origin here means the takeover did not land
  // before the Host's one-shot `ready` message.
  if (method === 'shell-url') return { url: shellUrl() }
  // The shell caches its Host URL once, so a takeover only takes effect after a
  // restart. It offers no restart IPC, so the shell process is relaunched here.
  if (method === 'restart-shell') return restartShell({ stopOld: params.stopOld !== false })
  // The in-window shim reports what it rewrote: those requests never reach the
  // Host, so this control API is the only way they can show up in the log.
  if (method === 'client-note') {
    logEvent('client', typeof params.event === 'string' ? params.event : 'note', params.fields && typeof params.fields === 'object' ? params.fields : {})
    return { ok: true }
  }
  // Where the takeover is right now, stage by stage, with real durations. The pane
  // polls this while connecting; the in-window chip reads it after a boot takeover
  // (whose progress cannot be painted live — no window exists yet).
  if (method === 'progress') return { progress: progressSnapshot() }
  if (method === 'stop') { closeTakeover(params.alias); dropSession(params.alias); return { ok: true } }
  throw new Error('未知方法: ' + method)
}

// Startup takeover lives in startup.js; it always falls back to local mode.
export async function apply(ctx, config = {}) {
  const installDir = process.env.DSH_INSTALL_DIR
  // Per-process capability for the local control route. The injected exit /
  // timing script calls the local Host directly with it when the shell forwards
  // renderer requests to the remote (0.2.2-rc.x); see api.js and exit-overlay.js.
  const tokenRef = { value: randomBytes(24).toString('base64url') }
  bindShellUrl(ctx)

  ctx.inject(['webServer'], (wctx) => {
    const handler = makeHandler({
      dispatch: async (method, params, dir) => {
        try {
          return await dispatch(method, params, dir)
        } catch (error) {
          logEvent('api', 'error', { method, error: errorText(error) })
          throw error
        }
      },
      installDir, tokenRef,
    })
    wctx.effect(() => wctx.webServer.register({ kind: 'prefix', path: PREFIX, handler }))
    wctx.effect(() => {
      setOrigin(wctx.webServer.getOrigin())
      return () => setOrigin('')
    })
    wctx.effect(() => () => { for (const alias of [...sessions.keys()]) dropSession(alias) })
  })

  const saved = readState()
  const alias = saved.takeover || (typeof config.host === 'string' ? config.host : '')
  const startup = { ...saved, allowNewerRemote: saved.allowNewerRemote === true || config.allowNewerRemote === true }
  // Awaiting here is what makes the takeover visible: the Host calls
  // connection.authenticatedUrl() only after this plugin has activated, so the
  // substitution has to be in place before apply resolves.
  if (alias) {
    await installStartupTakeover(ctx, {
      alias, saved: startup, installDir, tokenRef, prefix: PREFIX,
      onIssue: (issue) => { startupIssue = issue },
    })
  }

  ctx.effect(() => () => closeAll())
}
