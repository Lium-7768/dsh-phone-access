import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdir, mkdtemp, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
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

  console.log(
    'Hardening checks: atomic 0600 file writes, fiber-scoped token hook disposal, and symlink confinement passed.',
  )
} finally {
  await gateway?.stop()
  await rm(temporary, { recursive: true, force: true })
}
