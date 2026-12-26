// The HTTP face of the pane API: one POST endpoint, JSON in and out.
//
// It is split from the takeover logic so each file stays small; the caller
// supplies the dispatch table, the install directory, and the exit token.

export function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { reject(new Error('请求内容过大')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export function send(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

// Same-origin, or no fetch metadata at all (a non-browser caller such as curl).
export function sameOrigin(req) {
  const site = req.headers['sec-fetch-site']
  return !site || site === 'same-origin' || site === 'none'
}

// Two control-plane roads, because the desktop shell changed its `ready.url`
// source in 0.2.2-rc.x:
//
//  - same-origin relative path `/remote-dsh/api` — the app protocol handler
//    forwards it to the local Host. This is what 0.3.x shells use.
//  - absolute local Host URL + a per-process random token — when the shell
//    builds `ready.url` from `connection.authenticatedUrl()` (which this plugin
//    rewrites to the remote), every renderer request is forwarded to the REMOTE
//    Host. The remote has no `/remote-dsh/**` route and answers 405 with an
//    empty body, so `response.json()` throws "Unexpected end of JSON input".
//    The injected script then calls the local Host directly with the token.
//
// The token is a capability for this local route only; it is regenerated on
// every process and never leaves the injected script / the profile.
export function makeHandler({ dispatch, installDir, tokenRef }) {
  return async (req, res) => {
    // CORS preflight carries no token and performs no action; it must answer
    // before the origin/token gate or browsers block the real POST.
    res.setHeader('access-control-allow-origin', '*')
    res.setHeader('access-control-allow-headers', 'content-type, x-dsh-remote-token')
    res.setHeader('access-control-allow-methods', 'POST, OPTIONS')
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return }
    const authorized = Boolean(tokenRef.value) && req.headers['x-dsh-remote-token'] === tokenRef.value
    if (!authorized && !sameOrigin(req)) return send(res, 403, { ok: false, error: '拒绝跨域请求' })
    if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return }
    try {
      const body = JSON.parse(await readBody(req))
      send(res, 200, { ok: true, result: await dispatch(body.method, body.params || {}, installDir) })
    } catch (error) {
      send(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }
}
