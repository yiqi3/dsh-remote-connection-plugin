// Compatibility with DSH 0.2.2-rc.x desktop shells.
//
// 0.2.2-rc.x builds the shell's `ready.url` from `connection.authenticatedUrl()`,
// which this plugin rewrites to the remote. The renderer then talks to the
// remote Host directly, so:
//   - `/remote-dsh/api` on the relative path lands on the REMOTE Host (405, empty
//     body -> `response.json()` throws "Unexpected end of JSON input");
//   - `webserver/request` / `webserver/upgrade` do not exist in that shell, so the
//     local proxy is never installed;
//   - the boot self-check must not report the absent local proxy as broken.
// 0.3.x keeps `ready.url` on the local Host and the old path is unchanged.
import assert from 'node:assert/strict'
import http from 'node:http'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { makeHandler } from '../lib/api.js'
import { renderExitScript } from '../lib/exit-overlay.js'
import { isDirectShell, selfCheck } from '../lib/takeover.js'

function fakeRes() {
  return {
    headers: {},
    status: 0,
    body: '',
    setHeader(name, value) { this.headers[name.toLowerCase()] = value },
    writeHead(status) { this.status = status },
    end(body) { this.body = body ?? '' },
  }
}

function request({ method = 'POST', site = 'cross-site', token, body }) {
  const headers = { 'sec-fetch-site': site }
  if (token) headers['x-dsh-remote-token'] = token
  const req = body === undefined ? new Readable({ read() {} }) : Readable.from([Buffer.from(body)])
  req.method = method
  req.headers = headers
  return req
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}

function shutdown(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

test('0.2.2-rc.x is treated as a direct shell, 0.2.3-alpha.1+ is not', () => {
  assert.equal(isDirectShell('0.2.2-rc.5'), true)
  assert.equal(isDirectShell('0.2.2-rc.1'), true)
  assert.equal(isDirectShell('0.2.2'), true)
  // 0.2.3-alpha.1 brought back webserver/request: the local proxy works again.
  assert.equal(isDirectShell('0.2.3-alpha.1'), false)
  assert.equal(isDirectShell('0.3.0-rc.1'), false)
  assert.equal(isDirectShell(undefined), false)
})

test('the control API accepts a cross-site POST carrying the per-process token', async () => {
  const calls = []
  const handler = makeHandler({
    dispatch: async (method) => { calls.push(method); return { ok: true } },
    installDir: '/dsh',
    tokenRef: { value: 'tok-abc' },
  })
  const res = fakeRes()
  await handler(request({ site: 'cross-site', token: 'tok-abc', body: '{"method":"progress"}' }), res)
  assert.equal(res.status, 200)
  assert.deepEqual(calls, ['progress'])
})

test('the control API refuses a cross-site POST with a wrong token', async () => {
  const calls = []
  const handler = makeHandler({
    dispatch: async (method) => { calls.push(method); return { ok: true } },
    installDir: '/dsh',
    tokenRef: { value: 'tok-abc' },
  })
  const res = fakeRes()
  await handler(request({ site: 'cross-site', token: 'wrong', body: '{"method":"progress"}' }), res)
  assert.equal(res.status, 403)
  assert.deepEqual(calls, [])
})

test('the default exit script stays relative with no custom header', () => {
  const script = renderExitScript()
  assert.equal(script.includes('x-dsh-remote-token'), false, 'no preflight header by default')
  assert.equal(script.includes('http://127.0.0.1'), false, 'no absolute Host origin by default')
})

test('the exit script carries the local Host fallback when given a token', () => {
  const script = renderExitScript({ localUrl: 'http://127.0.0.1:51423', token: 'tok-abc' })
  assert.ok(script.includes('http://127.0.0.1:51423/remote-dsh/api'), 'the local control URL is emitted')
  assert.ok(script.includes("'x-dsh-remote-token': TOKEN"), 'the token header is emitted')
  assert.ok(script.includes("'omit'"), 'the cross-origin fallback does not send local cookies')
  assert.doesNotThrow(() => new Function(script), 'the generated script is valid JavaScript')
})

test('the self-check falls back to the remote road when the local Host cannot answer', async () => {
  const remote = http.createServer((req, res) => {
    assert.equal(req.headers.cookie, 'dsh-abc=1', 'the remote road carries the remote cookie')
    res.writeHead(200, { 'content-type': 'application/javascript' })
    res.end('export default 1')
  })
  const remotePort = await listen(remote)
  const local = http.createServer((req, res) => { res.writeHead(404); res.end('not found') })
  const localPort = await listen(local)

  const result = await selfCheck({ port: localPort, base: 'http://127.0.0.1:' + remotePort, cookie: 'dsh-abc=1', path: 'plugins/??a/client.js&rev=1' })
  assert.equal(result.ok, true)
  assert.equal(result.status, 200)
  assert.equal(result.road, 'remote-direct')

  await shutdown(local)
  await shutdown(remote)
})

test('the self-check still reports the local 404 when neither road answers', async () => {
  const local = http.createServer((req, res) => { res.writeHead(404); res.end('not found') })
  const localPort = await listen(local)
  const dead = http.createServer()
  const deadPort = await listen(dead)
  await shutdown(dead)

  const result = await selfCheck({ port: localPort, base: 'http://127.0.0.1:' + deadPort, cookie: 'x=y', path: 'plugins/??a/client.js&rev=9' })
  assert.equal(result.ok, false)
  assert.equal(result.status, 404)

  await shutdown(local)
})
