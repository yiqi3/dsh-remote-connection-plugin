// Builds the exit control that is inlined into the taken-over document.
//
// The control must reach the LOCAL Host, not the remote one: the takeover's whole
// point is that the window's requests go to the remote, and this is the one
// action that has to go the other way.
//
// It therefore uses a RELATIVE path. The desktop document is always
// `dsh-app://app/`, so a relative request stays same-origin: the app protocol
// handler forwards it to the local Host (adding the Host's own cookie), the
// takeover proxy leaves `/remote-dsh/**` alone, and the local route answers.
// No CORS, no preflight, no token.
//
// The previous shape — an absolute `http://127.0.0.1:<port>/remote-dsh/api` plus
// an `x-dsh-remote-token` header — is a cross-origin POST with a custom header.
// Chromium sends an OPTIONS preflight first, that preflight carries no cookie,
// the Host's admission gate rejects it before the route's CORS headers exist, and
// the renderer reports the only thing it can see: "退出失败：Failed to fetch".
export function renderExitScript({ label = '退出远程接管', api = '/remote-dsh/api', localUrl = '', token = '' } = {}) {
  // Only emit the absolute local fallback when both pieces are present: the
  // default script must stay a same-origin relative call with no custom header
  // (so no preflight), which is what 0.3.x shells need.
  const localApi = localUrl && token ? localUrl.replace(/\/$/, '') + api : ''
  const fallback = localApi
    ? `if (!LOCAL_API || !TOKEN) return relative
    return relative.catch(() => post(LOCAL_API, {
      'content-type': 'application/json',
      'x-dsh-remote-token': TOKEN,
    }, 'omit'))`
    : 'return relative'
  return `(() => {
  const API = ${JSON.stringify(api)}
  const LOCAL_API = ${JSON.stringify(localApi)}
  const TOKEN = ${JSON.stringify(token)}
  const LABEL = ${JSON.stringify(label)}
  // Two control-plane roads. The relative path is forwarded by the desktop
  // shell to whichever Host built ready.url: on 0.3.x that is the local Host,
  // so it answers; on 0.2.2-rc.x the plugin's authenticatedUrl rewrite makes it
  // the remote, which has no /remote-dsh/** route and answers 405 with an empty
  // body (response.json() -> "Unexpected end of JSON input"). The local Host
  // URL + per-process token is the fallback for that shell.
  const send = (method, params) => {
    const body = JSON.stringify({ method, params: params || {} })
    const post = (url, headers, credentials) => fetch(url, { method: 'POST', credentials, headers, body })
      .then((response) => response.json())
    const relative = post(API, { 'content-type': 'text/plain;charset=UTF-8' }, 'same-origin')
    ${fallback}
  }
  const mount = () => {
    if (document.getElementById('dsh-remote-exit')) return
    const button = document.createElement('button')
    button.id = 'dsh-remote-exit'
    button.type = 'button'
    button.textContent = LABEL
    button.title = '停止远端 dsh web 并回到本地模式（会重启桌面端）'
    // It lives in the shell's own top strip — the 40px bar that holds the
    // 应用 / 编辑 menu on the left and the native window buttons on the right —
    // so it reads as window chrome instead of a floating overlay. The 150px
    // right offset clears the caption buttons (three 46px slots on Windows);
    // no-drag keeps the click working if that strip is ever marked draggable.
    button.style.cssText = [
      'position:fixed', 'top:9px', 'right:150px', 'z-index:2147483647',
      'height:24px', 'padding:0 10px', 'border-radius:6px',
      'border:1px solid rgba(140,140,150,0.35)', 'background:transparent',
      'color:inherit', 'font:500 12px/1 system-ui,-apple-system,"Segoe UI",sans-serif',
      'cursor:pointer', '-webkit-app-region:no-drag', 'app-region:no-drag',
      'opacity:0.6', 'transition:opacity 120ms ease,background 120ms ease',
    ].join(';')
    button.addEventListener('mouseenter', () => { button.style.opacity = '1'; button.style.background = 'rgba(128,128,140,0.18)' })
    button.addEventListener('mouseleave', () => { button.style.opacity = '0.6'; button.style.background = 'transparent' })
    button.addEventListener('click', () => { askThenLeave(button) })
    document.body.appendChild(button)
    mountChip(button, send)
  }
  // Two ways out, because they trade different things and only the user knows
  // which one they want right now:
  //  - stop the remote server: nothing is left running on that machine, and a
  //    plugin updated there takes effect next time. Cost: the next takeover is a
  //    cold start (~31s, mostly the remote loading its own plugins).
  //  - keep it running: the next takeover is warm (~5s). Cost: that process
  //    keeps serving the old code until it is restarted, and it stays on the
  //    server after the window closes.
  function askThenLeave(button) {
    const box = document.createElement('div')
    box.id = 'dsh-remote-leave-choices'
    box.style.cssText = [
      'position:fixed', 'top:38px', 'right:150px', 'z-index:2147483647',
      'width:300px', 'padding:10px 12px', 'border-radius:8px',
      'border:1px solid rgba(140,140,150,0.35)', 'background:rgba(28,28,32,0.96)',
      'color:#eee', 'box-shadow:0 10px 30px rgba(0,0,0,0.35)',
      'font:12px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif',
      '-webkit-app-region:no-drag', 'app-region:no-drag',
    ].join(';')
    const title = document.createElement('div')
    title.textContent = '退出远程接管'
    title.style.cssText = 'font-weight:600;margin-bottom:6px'
    const hint = document.createElement('div')
    hint.textContent = '两种退出方式，代价不同：'
    hint.style.cssText = 'opacity:.75;margin-bottom:8px'
    const mk = (label, desc, onClick, primary) => {
      const wrap = document.createElement('div')
      wrap.style.cssText = 'margin:6px 0'
      const b = document.createElement('button')
      b.type = 'button'
      b.textContent = label
      b.style.cssText = [
        'width:100%', 'height:26px', 'border-radius:6px', 'cursor:pointer',
        'font:500 12px/1 system-ui,-apple-system,"Segoe UI",sans-serif',
        primary ? 'border:1px solid rgba(120,150,255,0.9);background:rgba(120,150,255,0.22);color:#fff'
          : 'border:1px solid rgba(140,140,150,0.45);background:transparent;color:#eee',
      ].join(';')
      const d = document.createElement('div')
      d.textContent = desc
      d.style.cssText = 'opacity:.6;margin-top:3px;font-size:11px'
      b.addEventListener('click', onClick)
      wrap.appendChild(b)
      wrap.appendChild(d)
      return wrap
    }
    const cancel = document.createElement('button')
    cancel.type = 'button'
    cancel.textContent = '取消'
    cancel.style.cssText = 'margin-top:6px;height:24px;padding:0 10px;border-radius:6px;border:1px solid rgba(140,140,150,0.45);background:transparent;color:#eee;cursor:pointer;font:400 12px/1 system-ui,sans-serif'
    cancel.addEventListener('click', () => box.remove())

    box.appendChild(title)
    box.appendChild(hint)
    box.appendChild(mk('退出并停止远端', '服务器上不留进程；下次接管是冷启动，约 30s+。服务器上的插件更新会在下次启动时生效。',
      () => run('leave', { forceStop: true }), true))
    box.appendChild(mk('退出，保留远端', '下次接管直接复用，约 5s。但那个进程会继续跑旧代码，且在服务器上常驻。',
      () => run('leave', { keep: true }), false))
    box.appendChild(cancel)
    document.body.appendChild(box)

    function run(method, params) {
      box.remove()
      button.disabled = true
      button.textContent = '正在退出…'
      send(method, params).then((body) => {
        if (!body.ok) throw new Error(body.error || '退出失败')
        const stopped = body.result.stopped || {}
        const detail = stopped.stopped ? '远端 dsh web 已停止。'
          : stopped.reason === 'kept' ? '远端 dsh web 保留运行，下次接管会复用它。'
            : stopped.reason === 'already-gone' || stopped.reason === 'not-started-here' ? '远端本来就没有在跑 dsh web。'
              : stopped.ok === false ? '远端停止失败：' + (stopped.error || '未知原因') : ''
        // The saved choice is gone, but the window still holds the remote URL it
        // received at boot. Only a relaunch re-reads the Host, so try that here
        // instead of leaving the user on a dead end.
        button.textContent = '已退出，正在重启桌面端…'
        return send('restart-shell', { stopOld: true }).then((restart) => {
          if (restart && restart.ok && restart.result && restart.result.ok === true) return
          button.disabled = false
          button.textContent = LABEL
          window.alert('已退出远程接管。' + detail + '\\n\\n自动重启没有成功，请手动关闭并重新打开桌面端回到本地模式。')
        })
      }).catch((error) => {
        button.disabled = false
        button.textContent = LABEL
        window.alert('退出失败：' + (error && error.message ? error.message : String(error)))
      })
    }
  }
  // Timing chip next to the exit control.
  //
  // A boot takeover cannot show progress while it runs: the shell creates this
  // window only after the Host answers "ready", and "ready" waits for the
  // takeover. So the run is measured and shown the moment there is a document to
  // show it in — total, per-stage breakdown, and the boot self-check — which is
  // what turns "为什么这么慢" into a number the user can point at.
  const secs = (ms) => {
    const s = (Number(ms) || 0) / 1000
    return s < 10 ? s.toFixed(1) + 's' : Math.round(s) + 's'
  }
  function mountChip(exitButton, send) {
    if (document.getElementById('dsh-remote-timing')) return
    const chip = document.createElement('button')
    chip.id = 'dsh-remote-timing'
    chip.type = 'button'
    chip.textContent = '接管耗时'
    chip.title = '显示这次接管的耗时明细'
    chip.style.cssText = [
      'position:fixed', 'top:9px', 'z-index:2147483647',
      'height:24px', 'padding:0 10px', 'border-radius:6px',
      'border:1px solid rgba(140,140,150,0.35)', 'background:transparent',
      'color:inherit', 'font:500 12px/1 system-ui,-apple-system,"Segoe UI",sans-serif',
      'cursor:pointer', '-webkit-app-region:no-drag', 'app-region:no-drag',
      'opacity:0.6', 'transition:opacity 120ms ease,background 120ms ease',
    ].join(';')
    // Sit left of the exit control rather than guessing its width.
    const right = 150 + (exitButton.offsetWidth || 96) + 8
    chip.style.right = right + 'px'
    chip.addEventListener('mouseenter', () => { chip.style.opacity = '1'; chip.style.background = 'rgba(128,128,140,0.18)' })
    chip.addEventListener('mouseleave', () => { chip.style.opacity = '0.6'; chip.style.background = 'transparent' })

    const panel = document.createElement('div')
    panel.id = 'dsh-remote-timing-panel'
    panel.style.cssText = [
      'position:fixed', 'top:38px', 'right:' + right + 'px', 'z-index:2147483647',
      'width:320px', 'max-height:60vh', 'overflow:auto', 'padding:10px 12px',
      'border-radius:8px', 'border:1px solid rgba(140,140,150,0.35)',
      'background:rgba(28,28,32,0.96)', 'color:#eee', 'display:none',
      'box-shadow:0 10px 30px rgba(0,0,0,0.35)',
      'font:12px/1.55 system-ui,-apple-system,"Segoe UI",sans-serif',
      '-webkit-app-region:no-drag', 'app-region:no-drag',
    ].join(';')

    let loaded = false
    const row = (name, ms, total) => {
      const pct = Math.max(2, Math.min(100, (Number(ms) / Math.max(Number(total), 1)) * 100))
      return '<div style="display:flex;align-items:center;gap:6px;margin:2px 0">' +
        '<span style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(name) + '</span>' +
        '<span style="width:44px;text-align:right;font-family:ui-monospace,Consolas,monospace;opacity:.85">' + secs(ms) + '</span>' +
        '<span style="width:60px;height:5px;border-radius:3px;background:rgba(255,255,255,.18);overflow:hidden">' +
        '<span style="display:block;height:100%;width:' + pct.toFixed(1) + '%;background:rgba(120,150,255,.9)"></span></span></div>'
    }
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

    function render(progress, state) {
      const pg = progress || {}
      const stages = Array.isArray(pg.stages) ? pg.stages : []
      const total = pg.elapsedMs || 0
      const check = state && state.selfCheck ? state.selfCheck : null
      let html = '<div style="font-weight:600;margin-bottom:6px">' +
        (pg.label ? esc(pg.label) + ' · ' : '') + secs(total) + (pg.running ? ' · 进行中' : '') + '</div>'
      if (!stages.length) html += '<div style="opacity:.7">没有记录（插件可能刚更新，本次接管尚未计时）。</div>'
      html += stages.map((s) => row(s.name, s.ms, total)).join('')
      // The one number that usually IS the wait, said plainly.
      const slow = stages.reduce((a, s) => ((s.ms || 0) > (a.ms || 0) ? s : a), { name: '', ms: 0 })
      if (slow.ms > 1500) {
        html += '<div style="margin-top:6px;opacity:.75">最慢一步：' + esc(slow.name) + ' ' + secs(slow.ms) +
          '（冷启动时主要是远端自己在加载插件，这一段插件无法缩短）</div>'
      }
      if (check) {
        html += '<div style="margin-top:6px;color:' + (check.ok ? '#6ddc8f' : '#ff7b7b') + '">' +
          '自检 ' + (check.ok ? '通过 ' + esc(check.status) : '失败：' + esc(check.reason || check.status)) + '</div>'
      }
      panel.innerHTML = html
    }

    chip.addEventListener('click', () => {
      const open = panel.style.display !== 'none'
      panel.style.display = open ? 'none' : 'block'
      if (open || loaded) return
      loaded = true
      panel.innerHTML = '<div style="opacity:.7">读取中…</div>'
      send('progress', {}).then((body) => {
        const pg = body && body.ok ? body.result.progress : null
        return send('takeover-state', {}).then((st) => render(pg, st && st.ok ? st.result.state : null))
          .catch(() => render(pg, null))
      }).catch((error) => {
        loaded = false
        panel.innerHTML = '<div style="color:#ff7b7b">读取失败：' + esc(error && error.message) + '</div>'
      })
    })

    // Summarise the wait on the chip itself once the numbers are known.
    document.body.appendChild(panel)
    document.body.appendChild(chip)
    send('progress', {}).then((body) => {
      const pg = body && body.ok ? body.result.progress : null
      if (pg && pg.elapsedMs) chip.textContent = '接管 ' + secs(pg.elapsedMs) + (pg.running ? ' …' : ' ✓')
    }).catch(() => {})
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true })
  else mount()
})()`
}
