// Boot-time takeover. A saved selection must never lock the user out of the
// local shell: any failure falls back to local mode and reports an issue the
// pane can act on (token-stale gets the explicit restart question).
//
// The Host sends its one-shot `ready` IPC message with `authenticatedUrl()`
// immediately after `await application`. Cordis awaits an async plugin `apply`,
// but a `ctx.effect(async …)` only starts work and is NOT awaited, so a takeover
// prepared inside an effect is always installed too late: the shell receives the
// local URL and the window stays local. `installStartupTakeover` therefore
// returns a promise the plugin `apply` must await.
import { prepare, installTakeover, remember, forget } from './takeover.js'
import { renderExitScript } from './exit-overlay.js'
import { logEvent, errorText } from './log.js'

function issueFrom(error, alias) {
  return {
    needsRestart: error?.code === 'token-stale',
    alias,
    pid: error?.pid,
    port: error?.port,
    message: error?.message || String(error),
  }
}

// Boot must stay bounded: a dead host or a hung ssh call has to fall back to
// the local shell rather than leaving the desktop on a blank window.
//
// A timeout must not leak the work it gave up on: a cold remote (a plugin-heavy
// `dsh web` starting from scratch) can finish a second after the limit, and a
// state that arrives late still owns an open tunnel. Whoever wins the race owns
// the result; a late arrival is closed here.
function withTimeout(promise, ms, alias) {
  if (!Number.isFinite(ms) || ms <= 0) return promise
  let timer
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('接管 ' + alias + ' 超时（' + Math.round(ms / 1000) + ' 秒），已回退本地。')
      error.code = 'takeover-timeout'
      reject(error)
    }, ms)
  })
  const timeout = limit.catch((error) => {
    promise.then((late) => { try { late?.close?.() } catch { /* already gone */ } }, () => {})
    throw error
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

export function installStartupTakeover(ctx, options) {
  const { alias, saved, installDir, onIssue, tokenRef } = options
  const prepareImpl = options.prepareImpl || prepare
  const installImpl = options.installImpl || installTakeover
  // Blocking boot forever on an unreachable host would be worse than staying
  // local, so the wait is bounded; the timeout falls back to local mode. The
  // default is generous because a cold remote has to start `dsh web`, wait for
  // its one-shot token in the log, and load every plugin the server has: a bare
  // 45s was enough to fall back to local while the remote was still coming up.
  const timeoutMs = Number(options.timeoutMs ?? process.env.DSH_REMOTE_BOOT_TIMEOUT_MS ?? 120000)
  return (async () => {
    let state
    try {
      state = await withTimeout(prepareImpl(alias, { installDir }), timeoutMs, alias)
      if (!state.startedPid && saved.startedByUs && saved.remotePort === state.port) state.startedPid = saved.startedByUs
      if (state.verdict.state === 'remote-newer' && saved.allowNewerRemote !== true) {
        throw new Error(
          '远端版本 ' + state.release.version + ' 高于本地壳 ' + (state.local?.version ?? '?') +
          '。请先更新桌面端，或允许接管新版本远端。',
        )
      }
      // The injected control must be able to reach the LOCAL Host even when the
      // shell forwards renderer requests to the remote (0.2.2-rc.x builds
      // `ready.url` from the rewritten `authenticatedUrl`). Give it the local
      // origin and the per-process control token.
      let localUrl = ''
      try {
        const webServer = ctx.get('webServer')
        if (webServer && typeof webServer.getOrigin === 'function') localUrl = webServer.getOrigin()
      } catch { /* no webServer: relative path only */ }
      const dispose = installImpl(ctx, state, renderExitScript({ localUrl, token: tokenRef?.value || '' }))
      remember(state)
      logEvent('startup', 'takeover-active', { alias, port: state.port })
      ctx.effect(() => () => {
        dispose()
        forget(alias, state)
        state.close()
      })
    } catch (error) {
      state?.close()
      logEvent('startup', 'fallback-local', { alias, error: errorText(error) })
      onIssue(issueFrom(error, alias))
    }
  })()
}
