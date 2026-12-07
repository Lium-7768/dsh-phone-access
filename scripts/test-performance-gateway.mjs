import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'

const temporary = await mkdtemp(join(tmpdir(), 'performance-gateway-test-'))
const output = join(temporary, 'gateway.cjs')
const require = createRequire(import.meta.url)
await build({
  entryPoints: ['src/gateway/mobile-gateway.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: output,
  plugins: [
    {
      name: 'external-ws',
      setup(builder) {
        builder.onResolve({ filter: /^ws$/ }, () => ({ path: require.resolve('ws'), external: true }))
      },
    },
  ],
})
const { MobileGateway } = await import(pathToFileURL(output).href)

const idle = signal =>
  new Promise(resolve => (signal.aborted ? resolve() : signal.addEventListener('abort', resolve, { once: true })))

const calls = []
let followOpens = 0
const largeParagraph = 'DeepSeek Harness mobile performance optimization payload. '.repeat(80)

const gateway = new MobileGateway({
  host: '127.0.0.1',
  port: 0,
  wireClient: {
    async call(endpoint, args) {
      calls.push({ endpoint, args })
      if (endpoint === 'session/list') {
        return {
          items: [
            { sessionId: 'session-1', running: true, title: 'Primary' },
            { sessionId: 'child-1', running: true, title: 'Worker' },
          ],
        }
      }
      if (endpoint === 'session/projections') {
        return {
          kind: 'ok',
          values: {
            subagentCatalog: [{ id: 'child-1', mode: 'continuable', label: 'Worker' }],
          },
        }
      }
      if (endpoint === 'session/state') return { queue: [{ id: 'q-1', text: 'queued prompt' }] }
      if (endpoint === 'session/modelCatalog') {
        return {
          default: { provider: 'deepseek', model: 'deepseek-chat' },
          routableProviders: ['deepseek'],
          groups: [{ provider: 'deepseek', models: [{ id: 'deepseek-chat' }] }],
          failures: [],
        }
      }
      if (endpoint === 'goals/get') {
        return { id: 'goal-1', revision: 3, objective: 'Ship mobile optimizations', phase: 'active' }
      }
      throw new Error(`Unexpected call: ${endpoint}`)
    },
    async *openEvents(signal) {
      await idle(signal)
    },
    async *open(endpoint, _args, signal) {
      if (endpoint === 'session/control' || endpoint === 'workspace/follow' || endpoint === 'sessionStatus/follow') {
        await idle(signal)
        return
      }
      if (endpoint === 'job/list') {
        yield {
          type: 'rows',
          jobs: [{ id: 'job-1', kind: 'shell', label: 'pnpm test', status: 'running', startedAt: 100 }],
        }
        return
      }
      if (endpoint === 'session/follow') {
        followOpens += 1
        yield {
          type: 'snapshot',
          cursor: 12,
          hasMore: true,
          projections: {
            asOfSeq: 12,
            values: {
              modelSelection: { next: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' } },
            },
          },
          records: [
            { type: 'event', event: { seq: 10, type: 'turn/start', data: { turn: 1 } } },
            { type: 'event', event: { seq: 11, type: 'user/message', data: { text: 'Optimize mobile' } } },
            { type: 'event', event: { seq: 12, type: 'assistant/message', data: { text: largeParagraph } } },
          ],
        }
        return
      }
      throw new Error(`Unexpected stream: ${endpoint}`)
    },
  },
})

function rawHttp(urlString, { method = 'POST', headers = {}, body } = {}) {
  const url = new URL(urlString)
  const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body), 'utf8')
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: {
          ...(payload === undefined
            ? {}
            : { 'content-type': 'application/json', 'content-length': String(payload.byteLength) }),
          ...headers,
        },
      },
      res => {
        const chunks = []
        res.on('data', chunk => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, rawBuffer: Buffer.concat(chunks) }))
      },
    )
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

const { url } = await gateway.start()
try {
  const device = gateway.pairDevice('Perf test iPhone')
  const auth = `Bearer ${device.deviceId}.${device.accessToken}`

  // 1. Small JSON response (< 2 KiB) stays uncompressed even when br/gzip are accepted.
  const health = await rawHttp(`${url}/v1/health`, { method: 'GET', headers: { 'accept-encoding': 'gzip, br' } })
  assert.equal(health.status, 200)
  assert.equal(health.headers['content-encoding'], undefined)
  assert.equal(health.headers.vary, 'Accept-Encoding')

  // 2. Session bootstrap executes 1 follow snapshot + 1 session/list call and negotiates Brotli.
  calls.length = 0
  followOpens = 0
  const brBootstrap = await rawHttp(`${url}/v1/sessions/session-1/bootstrap`, {
    headers: { authorization: auth, 'accept-encoding': 'gzip, br' },
    body: { since: 0, maxMessages: 40 },
  })
  assert.equal(brBootstrap.status, 200)
  assert.equal(brBootstrap.headers['content-encoding'], 'br')
  assert.equal(brBootstrap.headers.vary, 'Accept-Encoding')
  const decodedBr = JSON.parse(brotliDecompressSync(brBootstrap.rawBuffer).toString('utf8'))
  assert.ok(brBootstrap.rawBuffer.byteLength < Buffer.byteLength(JSON.stringify(decodedBr)) * 0.5)
  assert.equal(followOpens, 1)
  assert.equal(calls.filter(item => item.endpoint === 'session/list').length, 1)
  assert.equal('events' in decodedBr.data.history, false)
  assert.equal(decodedBr.data.history.items.length, 3)
  assert.equal(decodedBr.data.history.hasMore, true)
  assert.deepEqual(decodedBr.data.events, { since: 12, status: 'running' })
  assert.deepEqual(decodedBr.data.queue, { items: [{ id: 'q-1', text: 'queued prompt' }] })
  assert.equal(decodedBr.data.jobs.items.length, 1)
  assert.deepEqual(decodedBr.data.subagents, {
    parentAvailable: true,
    entries: [{ kind: 'child', id: 'child-1', mode: 'continuable', activity: 'running', label: 'Worker' }],
  })
  assert.deepEqual(decodedBr.data.models.current, {
    provider: 'deepseek',
    model: 'deepseek-reasoner',
    reasoningEffort: 'high',
  })
  assert.deepEqual(decodedBr.data.goal, {
    goal: { id: 'goal-1', revision: 3, objective: 'Ship mobile optimizations', phase: 'active' },
  })

  // 3. Gzip fallback and q=0 exclusion.
  const gzipHistory = await rawHttp(`${url}/v1/sessions/session-1/history`, {
    headers: { authorization: auth, 'accept-encoding': 'gzip, br;q=0' },
    body: {},
  })
  assert.equal(gzipHistory.status, 200)
  assert.equal(gzipHistory.headers['content-encoding'], 'gzip')
  const decodedGzip = JSON.parse(gunzipSync(gzipHistory.rawBuffer).toString('utf8'))
  assert.equal(decodedGzip.data.items.length, 3)
  assert.equal('events' in decodedGzip.data, false)

  const plainHistory = await rawHttp(`${url}/v1/sessions/session-1/history`, {
    headers: { authorization: auth, 'accept-encoding': 'gzip;q=0, br;q=0' },
    body: {},
  })
  assert.equal(plainHistory.status, 200)
  assert.equal(plainHistory.headers['content-encoding'], undefined)
  assert.equal(JSON.parse(plainHistory.rawBuffer.toString('utf8')).data.items.length, 3)
} finally {
  await gateway.stop()
  await rm(temporary, { recursive: true, force: true })
}

console.log('Performance & bootstrap gateway checks passed.')
