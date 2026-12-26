// Loads the Host entry and exercises the takeover seam with a fake Host context:
// no SSH, no network. Verifies that the shell's ready-time URL fact is
// substituted, that the batch of boot rows the window receives becomes the
// REMOTE one (which is how the window renders the remote plugin graph), and
// that the exit control rides along in both the substituted collector and the
// waterfall fallback.
import assert from 'node:assert/strict'
import { installTakeover } from '../lib/takeover.js'

const state = {
  alias: 'demo',
  base: 'http://127.0.0.1:3080',
  token: 'tok-123',
  cookie: 'dsh-abc=1',
  port: 3080,
  injections: [{ kind: 'global', name: '__DSH_BOOT__', value: { rev: 'r1' } }],
  release: { version: '0.2.2-rc.5' },
  local: { version: '0.2.2-rc.5' },
  verdict: { state: 'same' },
  close() {},
}

const expected = [
  // The absolute-URL shim rides at the very front: it has to hook the page
  // before the first remote bundle runs.
  { kind: 'script', placement: 'head', text: 'shim' },
  ...state.injections,
  { kind: 'script', placement: 'body', text: 'exit' },
]

// Row-by-row comparison that only pins what matters: the shim's position and
// kind, the remote rows in order, and the exit control last.
function assertTable(actual, label, localPort) {
  assert.equal(actual.length, expected.length, label + ': row count')
  assert.equal(actual[0].kind, 'script', label + ': the shim is a script row')
  assert.equal(actual[0].placement, 'head', label + ': the shim runs in the head')
  if (localPort !== undefined) {
    assert.match(actual[0].text, new RegExp('"local":' + localPort), label + ': the shim carries the local Host port')
  }
  assert.deepEqual(actual.slice(1, -1), state.injections, label + ': the remote rows in order')
  assert.deepEqual(actual.at(-1), expected.at(-1), label + ': the exit control is last')
}

function harness(webServer) {
  const originalUrl = (base) => `local:${base}`
  const listeners = new Map()
  const connection = { authenticatedUrl: originalUrl }
  const ctx = {
    get: (name) => (name === 'connection' ? connection : name === 'webServer' ? webServer : undefined),
    on: (event, listener) => {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(listener)
      return () => listeners.get(event)?.splice(listeners.get(event).indexOf(listener), 1)
    },
  }
  return { ctx, connection, listeners, originalUrl }
}

// 1. A service that exposes the collector: substituting it is order-proof, so a
//    plugin activated later can never append a local rev-locked row.
{
  const webServer = { port: 51423, collectIndexInjections: () => [{ kind: 'global', name: 'local-only', value: 1 }] }
  const originalCollect = webServer.collectIndexInjections
  const { ctx, connection, listeners, originalUrl } = harness(webServer)
  const dispose = installTakeover(ctx, state, 'exit')

  assert.equal(connection.authenticatedUrl('http://local'), 'http://127.0.0.1:3080/?token=tok-123')
  assert.equal(listeners.get('webserver/request')?.length, 1, 'the local Host proxies for the renderer')
  assert.equal(listeners.get('webserver/upgrade')?.length, 1, 'the WebSocket plane is proxied too')
  // 0.2.2-rc.x builds ready.url from authenticatedUrl (rewritten to the remote),
  // so the window talks to the remote directly: the shim must NOT rewrite
  // WebSocket URLs to the local Host port (local:0 disables that rewrite).
  assertTable(webServer.collectIndexInjections(), 'the substituted collector', 0)

  dispose()
  assert.equal(webServer.collectIndexInjections, originalCollect, 'the collector is restored on exit')
  assert.equal(connection.authenticatedUrl, originalUrl)
  assert.equal(listeners.get('webserver/request')?.length, 0)
  assert.equal(listeners.get('webserver/upgrade')?.length, 0)
}

// 1b. A 0.2.3+ shell keeps the window on the local Host (ready.url is not built
//     from authenticatedUrl any more), so the shim keeps rewriting WebSocket
//     URLs to the local Host port and the local proxy still answers.
{
  const modern = { ...state, local: { version: '0.3.0-rc.1' } }
  const webServer = { port: 51423, collectIndexInjections: () => [] }
  const { ctx } = harness(webServer)
  const dispose = installTakeover(ctx, modern, 'exit')
  assert.match(webServer.collectIndexInjections()[0].text, /"local":51423/, 'a 0.3.x shell keeps the local WebSocket target')
  dispose()
}

// 2. A service without the collector (or a frozen one): fall back to the
//    waterfall, which must still clear the local rows before pushing remote ones.
{
  const { ctx, listeners } = harness({})
  const dispose = installTakeover(ctx, state, 'exit')
  const table = [{ kind: 'global', name: 'local-only', value: 1 }]
  for (const listener of listeners.get('webserver/index-inject') ?? []) listener(table)
  // No `port` on this fake service, so the shim still has its row but degrades
  // to "http only" (local:0) instead of throwing at boot.
  assert.equal(table.length, state.injections.length + 2, 'the waterfall fallback swaps in the remote table plus two rows')
  assert.equal(table[0].placement, 'head')
  assert.deepEqual(table.slice(1, -1), state.injections)
  assert.deepEqual(table.at(-1), expected.at(-1))
  dispose()
  assert.equal(listeners.get('webserver/index-inject')?.length, 0)
}

console.log('takeover seam OK: remote boot table applied, exit control mounted, whole plane proxied')
