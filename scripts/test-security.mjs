import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// Security checks for the parts a phone reaches before and after it pairs:
// the front listener, the password and rate limit, the device registry, and the
// gateway's permission guards. No desktop runtime is touched.
const temporary = await mkdtemp(join(tmpdir(), 'bridge-security-test-'))
const require = createRequire(import.meta.url)
await build({
  entryPoints: {
    front: 'src/front.ts',
    password: 'src/password.ts',
    registry: 'src/gateway/device-registry.ts',
    gateway: 'src/gateway/mobile-gateway.ts',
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
const { startFront } = await load('front')
const { AuthRateLimit, PasswordStore } = await load('password')
const { DEVICE_IDLE_EXPIRY_MS, MobileDeviceRegistry } = await load('registry')
const { MobileGateway } = await load('gateway')

const header = credential => `Bearer ${credential.deviceId}.${credential.accessToken}`
const untilAborted = signal =>
  new Promise(resolve => (signal.aborted ? resolve() : signal.addEventListener('abort', resolve, { once: true })))
const idle = async function* (signal) {
  await untilAborted(signal)
}

let gateway
try {
  // Password: constant-time compare that still rejects a different length.
  const password = new PasswordStore(join(temporary, 'password'))
  assert.equal(password.matches(password.value), true)
  assert.equal(password.matches(`${password.value}x`), false)
  assert.equal(password.matches(''), false)

  // Rate limit: five failures lock one client, not another.
  const limit = new AuthRateLimit()
  for (let attempt = 0; attempt < 5; attempt += 1) limit.fail('a')
  assert.equal(limit.blocked('a'), true)
  assert.equal(limit.blocked('b'), false)

  // The endpoint-wide pause guards the password only: a flood of failures from many
  // addresses must not stop a new phone from redeeming its QR code.
  const flood = new AuthRateLimit()
  for (let attempt = 0; attempt < 40; attempt += 1) flood.fail(`guesser-${attempt}`)
  assert.equal(flood.blocked('fresh-phone'), true)
  assert.equal(flood.blocked('fresh-phone', { global: false }), false)
  const pairingOnly = new AuthRateLimit()
  for (let attempt = 0; attempt < 40; attempt += 1) pairingOnly.fail(`pairer-${attempt}`, { global: false })
  assert.equal(pairingOnly.blocked('fresh-phone'), false)

  // Registry: revoking everything signs every phone out; an idle credential expires.
  const registry = new MobileDeviceRegistry()
  const one = registry.create('one')
  assert.ok(registry.authenticate(header(one)))
  assert.equal(registry.revokeAll(), 1)
  assert.equal(registry.authenticate(header(one)), undefined)
  const source = new MobileDeviceRegistry()
  const old = source.create('old')
  const stale = new Date(Date.now() - DEVICE_IDLE_EXPIRY_MS - 60_000).toISOString()
  const restored = new MobileDeviceRegistry(
    source.snapshot().map(device => ({ ...device, createdAt: stale, lastUsedAt: stale })),
  )
  assert.equal(restored.authenticate(header(old)), undefined)
  assert.equal(restored.activeCount(), 0)
  // A garbled stamp restarts the idle clock on load instead of never expiring.
  const garbled = new MobileDeviceRegistry(
    source.snapshot().map(device => ({ ...device, createdAt: 'not a date', lastUsedAt: 'not a date' })),
  )
  assert.ok(garbled.authenticate(header(old)))
  assert.ok(Number.isFinite(Date.parse(garbled.list()[0].lastUsedAt)))

  // Front: only origin-form targets are forwarded, and always to the gateway.
  const hits = []
  const upstream = createServer((req, res) => {
    hits.push(req.url)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const devices = new MobileDeviceRegistry()
  const front = await startFront({
    gatewayUrl: `http://127.0.0.1:${upstream.address().port}`,
    devices,
    password,
    port: 0,
    host: '127.0.0.1',
    log() {},
  })
  const rawGet = path =>
    new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port: front.port, path, method: 'GET' }, res => {
        res.resume()
        res.on('end', () => resolve(res.statusCode))
      })
      req.on('error', reject)
      req.end()
    })
  assert.equal(await rawGet('http://169.254.169.254/latest/meta-data'), 400)
  assert.equal(await rawGet('//169.254.169.254/latest/meta-data'), 400)
  assert.equal(await rawGet('/v1/health'), 200)
  assert.deepEqual(hits, ['/v1/health'])

  // Sign-in: a wrong password is refused, a right one names the device as asked,
  // and repeated failures lock the client.
  const auth = body =>
    fetch(`http://127.0.0.1:${front.port}/v1/auth`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  assert.equal((await auth({ password: 'wrong-password-value' })).status, 401)
  const signed = await (await auth({ password: password.value, deviceLabel: 'Test phone' })).json()
  assert.equal(typeof signed.data.accessToken, 'string')
  assert.equal(devices.list()[0].label, 'Test phone')
  for (let attempt = 0; attempt < 5; attempt += 1) await auth({ password: 'nope' })
  assert.equal((await auth({ password: password.value })).status, 429)
  await front.close()
  await new Promise(resolve => upstream.close(resolve))

  // Gateway guards with the owner's permission-raise switch left off.
  const calls = []
  gateway = new MobileGateway({
    wireClient: {
      async call(endpoint, args) {
        calls.push({ endpoint, args })
        if (endpoint === 'session/list') return { items: [] }
        return {}
      },
      open(_endpoint, _args, signal) {
        return idle(signal)
      },
      openEvents(signal) {
        return idle(signal)
      },
      async answerEvent() {
        return {}
      },
    },
  })
  const phone = gateway.pairDevice('Security test')
  const { url } = await gateway.start()
  const post = (path, body, credential = phone) =>
    fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: header(credential) },
      body: JSON.stringify(body),
    })
  const text = value => ({ content: [{ type: 'text', text: value }] })
  assert.equal(
    (await post('/v1/settings/update', { ns: 'permission', patch: { defaultPreset: 'danger-full-access' } })).status,
    400,
  )
  assert.equal(
    (await post('/v1/settings/update', { ns: 'permission', patch: { defaultPreset: 'workspace-write' } })).status,
    200,
  )
  assert.equal((await post('/v1/settings/update', { ns: 'ui-chat', patch: { transcriptView: 'compact' } })).status, 200)
  assert.equal((await post('/v1/sessions/s/messages', text('/permission danger-full-access'))).status, 400)
  assert.equal((await post('/v1/sessions/s/messages', text('Fix it.\n/permission full'))).status, 400)
  assert.equal((await post('/v1/sessions/s/messages', text('/permission read-only'))).status, 200)
  assert.equal((await post('/v1/sessions/create', { cwd: '/' })).status, 400)
  assert.equal((await post('/v1/workspaces/create', { path: '/' })).status, 400)
  assert.equal(
    calls.some(call => call.endpoint === 'workspace/create' || call.endpoint === 'session/create'),
    false,
  )
  assert.equal(calls.filter(call => call.endpoint === 'session/prompt').length, 1)

  // Settings the phone may write without the permission raise: one key each, no mutate.
  const rejected = async (path, body) => assert.equal((await post(path, body)).status, 400, path)
  await rejected('/v1/settings/update', { ns: 'permission', patch: { defaultPreset: 'read-only', rules: [] } })
  await rejected('/v1/settings/update', { ns: 'permission', patch: { presets: { 'read-only': {} } } })
  await rejected('/v1/settings/mutate', { ns: 'permission', ops: [] })
  await rejected('/v1/settings/update', { ns: 'agent-presets', patch: { presets: { build: {} } } })
  await rejected('/v1/settings/mutate', { ns: 'agent-presets', ops: [] })
  assert.equal((await post('/v1/settings/update', { ns: 'agent-presets', patch: { default: 'build' } })).status, 200)
  // A schedule cannot run outside the existing workspaces or under 完全访问.
  const schedule = { title: 'Nightly', prompt: 'Review', timing: { kind: 'every', every_seconds: 3600 } }
  await rejected('/v1/schedules/create', { request: { ...schedule, target: { kind: 'new', cwd: '/' } } })
  await rejected('/v1/schedules/create', {
    request: { ...schedule, target: { kind: 'new' }, permission: 'danger-full-access' },
  })
  await rejected('/v1/schedules/x/edit', { expectedUpdatedAt: null, patch: { target: { kind: 'new', cwd: '/' } } })
  assert.equal(
    calls.some(call => call.endpoint === 'schedule/create' || call.endpoint === 'schedule/edit'),
    false,
  )
  assert.equal((await post('/v1/schedules/create', { request: { ...schedule, target: { kind: 'new' } } })).status, 200)

  // A malformed escape is a rejection, not a 502.
  assert.equal((await post('/v1/sessions/%E0%A4%A/rename', { title: 'x' })).status, 400)

  // The unauthenticated pairing route reads only a small body.
  const oversized = await fetch(`${url}/v1/pairing/redeem`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pairingId: 'x', pairingSecret: 'y'.repeat(20_000) }),
  }).then(
    response => response.status,
    () => 'closed',
  )
  assert.ok(oversized === 400 || oversized === 'closed')

  // One live stream per device: a reconnect closes the stream it replaces.
  const second = gateway.pairDevice('Two streams')
  const openStream = () =>
    new Promise((resolve, reject) => {
      const req = httpRequest(`${url}/v1/events`, { headers: { authorization: header(second) } }, res => {
        res.resume()
        resolve({ req, res })
      })
      req.on('error', reject)
      req.end()
    })
  const first = await openStream()
  const firstClosed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the replaced stream stayed open')), 3_000)
    const done = () => {
      clearTimeout(timer)
      resolve()
    }
    first.res.once('close', done)
    first.req.once('error', done)
  })
  const replacement = await openStream()
  await firstClosed
  replacement.req.destroy()

  // "Forget this desktop" on the phone revokes its own credential.
  assert.equal((await post('/v1/devices/self/revoke', {})).status, 200)
  assert.equal((await post('/v1/sessions/list', {})).status, 401)

  console.log('Security checks: front target, sign-in, rate limit, registry expiry and permission guards passed.')
} finally {
  await gateway?.stop()
  await rm(temporary, { recursive: true, force: true })
}
