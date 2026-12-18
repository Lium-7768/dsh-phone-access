import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const temporary = await mkdtemp(join(tmpdir(), 'bridge-hardening-test-'))
const require = createRequire(import.meta.url)
await build({
  entryPoints: {
    gateway: 'src/gateway/mobile-gateway.ts',
    privateFile: 'src/private-file.ts',
    tokenSource: 'src/launch-token-source.ts',
    peerAuth: 'src/loopback-peer-auth.ts',
    loopbackClient: 'src/gateway/dsh-loopback-client.ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outdir: temporary,
  outExtension: { '.js': '.cjs' },
  plugins: [
    {
      name: 'external-ws',
      setup(builder) {
        builder.onResolve({ filter: /^ws$/ }, () => ({ path: require.resolve('ws'), external: true }))
      },
    },
  ],
})
const load = name => import(pathToFileURL(join(temporary, `${name}.cjs`)).href)
const { MobileGateway } = await load('gateway')
const { writePrivateFileSync } = await load('privateFile')
const { createLaunchTokenSource } = await load('tokenSource')
const { createLoopbackPeerAuth } = await load('peerAuth')
const { DshLoopbackClient } = await load('loopbackClient')
const { WebSocketServer } = require('ws')

const untilAborted = signal =>
  new Promise(resolve => (signal.aborted ? resolve() : signal.addEventListener('abort', resolve, { once: true })))

let gateway
try {
  // 1. Atomic private file write keeps 0o600 permissions and leaves no .tmp residue.
  const secretDir = join(temporary, 'private-dir')
  const secretPath = join(secretDir, 'state.json')
  writePrivateFileSync(secretPath, '{"ok":true}\n')
  const st = await stat(secretPath)
  assert.equal(st.mode & 0o777, 0o600)
  const entries = await readdir(secretDir)
  assert.deepEqual(entries, ['state.json'])

  // 2. Fiber-scoped launch token source removes listener, cancels deferred timer, and clears token on dispose.
  const disposers = []
  const listeners = new Set()
  const fakeCtx = {
    on(name, listener) {
      assert.equal(name, 'webserver/entry-url')
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  const source = createLaunchTokenSource(fakeCtx)
  assert.equal(source.current(), undefined)
  assert.equal(listeners.size, 1)
  for (const listener of listeners) listener([{ url: 'http://localhost:8080/?token=tok-123' }])
  assert.equal(source.current(), 'tok-123')
  assert.equal(source.authenticatedUrl('http://localhost:8080'), 'http://localhost:8080/?token=tok-123')
  for (const dispose of disposers.splice(0)) dispose()
  assert.equal(listeners.size, 0)
  assert.equal(source.current(), undefined)

  // 3. Symlink escape inside an authorized workspace is blocked for both absolute and relative paths.
  const workspaceDir = join(temporary, 'workspace')
  const outsideDir = join(temporary, 'outside')
  await mkdir(workspaceDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  const safeFile = join(workspaceDir, 'inside.txt')
  const outsideSecret = join(outsideDir, 'outside-secret.txt')
  const symlinkEscape = join(workspaceDir, 'leak.txt')
  await writeFile(safeFile, 'safe\n', 'utf8')
  await writeFile(outsideSecret, 'top-secret\n', 'utf8')
  await symlink(outsideSecret, symlinkEscape)

  const readCalls = []
  gateway = new MobileGateway({
    allowFullAccess: () => false,
    wireClient: {
      async call(endpoint, args) {
        if (endpoint === 'session/list') {
          return { items: [{ sessionId: 's1', cwd: workspaceDir }] }
        }
        if (endpoint === 'workspaceFiles/read') {
          readCalls.push(args.path)
          return { content: 'safe', totalLines: 1 }
        }
        if (endpoint === 'workspaceFiles/readBytes') {
          readCalls.push(args.path)
          return { absolutePath: args.path, size: 4, offset: 0, data: Buffer.from('safe'), eof: true }
        }
        return {}
      },
      async *open(endpoint, _args, signal) {
        if (endpoint === 'workspace/follow') {
          yield { type: 'baseline', value: { items: [{ workspaceId: 'w1', title: 'WS', path: workspaceDir }] } }
        }
        await untilAborted(signal)
      },
      async *openEvents(signal) {
        await untilAborted(signal)
      },
      async answerEvent() {
        return {}
      },
    },
  })

  const phone = gateway.pairDevice('Hardening phone')
  const { url } = await gateway.start()
  const authHeader = `Bearer ${phone.deviceId}.${phone.accessToken}`
  const post = (path, body) =>
    fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: authHeader },
      body: JSON.stringify(body),
    })

  // Wait briefly for workspace/follow baseline to populate.
  await new Promise(resolve => setTimeout(resolve, 40))

  // In-workspace regular file succeeds (absolute & relative).
  assert.equal((await post('/v1/sessions/s1/files/read', { path: safeFile })).status, 200)
  assert.equal((await post('/v1/sessions/s1/files/read', { path: 'inside.txt' })).status, 200)

  // Symlink pointing outside workspace is blocked (both absolute & relative, read & bytes).
  assert.equal((await post('/v1/sessions/s1/files/read', { path: symlinkEscape })).status, 400)
  assert.equal((await post('/v1/sessions/s1/files/bytes', { path: symlinkEscape })).status, 400)
  assert.equal((await post('/v1/sessions/s1/files/read', { path: 'leak.txt' })).status, 400)
  assert.equal((await post('/v1/sessions/s1/files/bytes', { path: 'leak.txt' })).status, 400)
  assert.deepEqual(readCalls, [safeFile, 'inside.txt'])

  // 4. In-process loopback Peer auth registers an owner Peer with answer interactions and disposes cleanly.
  const peerProviders = new Set()
  const authEffects = []
  let peerDisposed = false
  const peerAbort = new AbortController()
  const fakePeer = {
    principal: { kind: 'owner' },
    interactions: 'answer',
    signal: peerAbort.signal,
    async dispose() {
      peerDisposed = true
      peerAbort.abort()
    },
  }
  let createdPeerOptions
  const directAuth = createLoopbackPeerAuth({
    connection: {
      createPeer(options) {
        createdPeerOptions = options
        return fakePeer
      },
      authentication: {
        register(provider) {
          peerProviders.add(provider)
          return async () => {
            peerProviders.delete(provider)
          }
        },
      },
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') authEffects.push(dispose)
    },
  })
  assert.ok(directAuth !== undefined)
  assert.deepEqual(createdPeerOptions, { principal: { kind: 'owner' }, interactions: 'answer' })
  assert.equal(peerProviders.size, 1)
  const [provider] = [...peerProviders]
  assert.equal(provider.authenticate({ headers: { cookie: directAuth.cookie } }), fakePeer)
  assert.equal(provider.authenticate({ headers: new Headers({ cookie: `other=1; ${directAuth.cookie}` }) }), fakePeer)
  assert.equal(provider.authenticate({ headers: { cookie: `${directAuth.cookie}; ${directAuth.cookie}` } }), undefined)
  assert.equal(provider.authenticate({ headers: { cookie: 'dsh-mobile-bridge=wrong' } }), undefined)
  assert.equal(provider.authenticate({ headers: {} }), undefined)
  assert.equal(
    provider.authenticate({ headers: { cookie: directAuth.cookie }, socket: { destroyed: true } }),
    undefined,
  )
  for (const dispose of authEffects.splice(0)) await dispose()
  assert.equal(peerProviders.size, 0)
  assert.equal(peerDisposed, true)
  assert.equal(provider.authenticate({ headers: { cookie: directAuth.cookie } }), undefined)

  // 5. DshLoopbackClient supports concurrent WS streams with one cookie and aborts cleanly while CONNECTING.
  const seenCookies = []
  const loopbackServer = createServer((req, res) => {
    seenCookies.push(req.headers.cookie)
    let body = ''
    req.on('data', chunk => {
      body += chunk
    })
    req.on('end', () => {
      const parsed = JSON.parse(body)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({ type: 'server-response', rpcId: parsed.rpcId, result: { ok: true, value: { ok: true } } }),
      )
    })
  })
  const wss = new WebSocketServer({ noServer: true })
  loopbackServer.on('upgrade', (req, socket, head) => {
    seenCookies.push(req.headers.cookie)
    if (req.url === '/api/remote.mux' && req.headers['x-hold'] !== '1') {
      wss.handleUpgrade(req, socket, head, ws => {
        ws.on('message', raw => {
          const msg = JSON.parse(raw.toString())
          if (msg.type === 'open') {
            ws.send(JSON.stringify({ type: 'item', streamId: msg.streamId, value: { hello: msg.endpoint } }))
            ws.send(JSON.stringify({ type: 'end', streamId: msg.streamId }))
          }
        })
      })
    }
  })
  await new Promise(resolve => loopbackServer.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = loopbackServer.address()
    const client = new DshLoopbackClient(`http://127.0.0.1:${port}`, directAuth.cookie)
    const rpcVal = await client.call('session/list', {})
    assert.deepEqual(rpcVal, { ok: true })
    const stream1 = []
    const stream2 = []
    await Promise.all([
      (async () => {
        for await (const item of client.open('workspace/follow', {}, new AbortController().signal)) stream1.push(item)
      })(),
      (async () => {
        for await (const item of client.openEvents(new AbortController().signal)) stream2.push(item)
      })(),
    ])
    assert.deepEqual(stream1, [{ hello: 'workspace/follow' }])
    assert.deepEqual(stream2, [{ hello: '$events' }])
    assert.ok(seenCookies.every(c => c === directAuth.cookie))

    // Abort during CONNECTING must reject with AbortError without throwing WebSocket CONNECTING error.
    const abortDuringConnect = new AbortController()
    const slowServer = createServer()
    const heldSockets = new Set()
    slowServer.on('upgrade', (_req, sock) => {
      heldSockets.add(sock)
      sock.once('close', () => heldSockets.delete(sock))
    })
    await new Promise(resolve => slowServer.listen(0, '127.0.0.1', resolve))
    try {
      const slowClient = new DshLoopbackClient(`http://127.0.0.1:${slowServer.address().port}`, directAuth.cookie)
      const gen = slowClient.open('session/control', {}, abortDuringConnect.signal)
      setTimeout(() => abortDuringConnect.abort(), 20)
      await assert.rejects(
        () => gen.next(),
        error => error?.name === 'AbortError',
      )
    } finally {
      for (const sock of heldSockets) sock.destroy()
      slowServer.closeAllConnections?.()
      await new Promise(resolve => slowServer.close(resolve))
    }
  } finally {
    wss.close()
    loopbackServer.closeAllConnections?.()
    await new Promise(resolve => loopbackServer.close(resolve))
  }
  console.log(
    'Hardening checks: atomic 0600 file writes, fiber-scoped token hook disposal, loopback Peer auth, WS abort, and symlink confinement passed.',
  )
} finally {
  await gateway?.stop()
  await rm(temporary, { recursive: true, force: true })
}
