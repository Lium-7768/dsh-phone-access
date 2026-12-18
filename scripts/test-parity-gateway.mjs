import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const temporary = await mkdtemp(join(tmpdir(), 'parity-gateway-test-'))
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
const subagentQueue = []
let subagentNotify = () => {}
function pushSubagentFrame(frame) {
  subagentQueue.push(frame)
  subagentNotify()
}
const hostEventQueue = []
let hostEventNotify = () => {}
function pushHostEvent(frame) {
  hostEventQueue.push(frame)
  hostEventNotify()
}

const gateway = new MobileGateway({
  host: '127.0.0.1',
  port: 0,
  allowFullAccess: () => false,
  wireClient: {
    async call(endpoint, args) {
      calls.push({ endpoint, args })
      if (endpoint === 'session/list') {
        return {
          items: [
            { sessionId: 'session-1', running: true, title: 'Main', cwd: '/Users/test/project' },
            { sessionId: 'child-1', running: true, title: 'Subagent' },
          ],
        }
      }
      if (endpoint === 'session/projections') return { kind: 'ok', values: {} }
      if (endpoint === 'session/state') return { queue: [] }
      if (endpoint === 'session/attachment') {
        return {
          attachment: { attachmentId: 'att-raw-1', mediaType: 'image/png', bytes: 8, width: 1, height: 1 },
          data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64'),
        }
      }
      if (endpoint === 'session/modelCatalog') {
        return {
          default: { provider: 'deepseek', model: 'deepseek-chat' },
          routableProviders: ['deepseek'],
          groups: [],
          failures: [],
        }
      }
      if (endpoint === 'goals/get') return null
      if (endpoint === 'workspaceFiles/read') {
        return {
          absolutePath: `/Users/test/project/${args.path}`,
          version: 'v1',
          size: 42,
          offset: args.range?.offset ?? 1,
          text: 'line1\nline2\n',
          lines: 2,
          eof: true,
        }
      }
      if (endpoint === 'workspaceFiles/readBytes') {
        return {
          absolutePath: `/Users/test/project/${args.path}`,
          version: 'v1',
          size: 5,
          offset: 0,
          data: new Uint8Array([104, 101, 108, 108, 111]),
          eof: true,
        }
      }
      if (endpoint === 'web/listProviders') {
        return {
          search: [{ id: 'deepseek', title: 'DeepSeek Search' }],
          fetch: [{ id: 'deepseek-fetch', title: 'DeepSeek Fetch' }],
        }
      }
      if (endpoint === 'settings/update') {
        return { accepted: true, ns: args.ns, patch: args.patch }
      }
      return {}
    },
    async *open(endpoint, args, signal) {
      if (endpoint === 'workspace/follow') {
        yield {
          type: 'baseline',
          value: {
            items: [{ workspaceId: 'ws-1', title: 'Project', path: '/Users/test/project' }],
            archivedSessionIds: [],
            pinnedSessionIds: [],
          },
        }
        await idle(signal)
        return
      }
      if (endpoint === 'job/list') {
        yield { type: 'rows', jobs: [{ id: 'job-1', status: 'running', command: 'npm test' }] }
        await idle(signal)
        return
      }
      if (endpoint === 'job/follow') {
        yield {
          type: 'opened',
          job: { id: args.request.jobId, status: 'running', output: { earliest: 0, total: 12 } },
          from: 0,
        }
        yield {
          type: 'output',
          chunks: [{ stream: 'stdout', text: 'PASS suite\n', at: 0 }],
          next: 12,
        }
        await idle(signal)
        return
      }
      if (endpoint === 'session/follow') {
        const address = args.request?.address
        if (address?.kind === 'subagent') {
          yield {
            type: 'snapshot',
            cursor: 1,
            records: [{ type: 'event', event: { seq: 1, type: 'user/message', data: { text: 'delegate' } } }],
            hasMore: false,
            projections: { asOfSeq: 1, values: {} },
          }
          while (!signal.aborted) {
            if (subagentQueue.length > 0) {
              yield subagentQueue.shift()
              continue
            }
            await new Promise(resolve => {
              subagentNotify = resolve
              signal.addEventListener('abort', resolve, { once: true })
            })
          }
          return
        }
        yield {
          type: 'snapshot',
          cursor: 3,
          records: [
            { type: 'event', event: { seq: 1, type: 'user/message', data: { text: 'first' } } },
            { type: 'event', event: { seq: 2, type: 'assistant/message', data: { text: 'second' } } },
            { type: 'event', event: { seq: 3, type: 'assistant/message', data: { text: 'third' } } },
          ],
          hasMore: false,
          projections: { asOfSeq: 3, values: {} },
        }
        await idle(signal)
        return
      }
      await idle(signal)
    },
    async *openEvents(signal) {
      yield { type: 'ready', clientId: 'parity-client' }
      while (!signal.aborted) {
        if (hostEventQueue.length > 0) {
          yield hostEventQueue.shift()
          continue
        }
        await new Promise(resolve => {
          hostEventNotify = resolve
          signal.addEventListener('abort', resolve, { once: true })
        })
      }
    },
    async answerEvent() {},
    async respondToEvent() {},
  },
})

const status = await gateway.start()
const paired = gateway.pairDevice('Parity iPhone')

async function postJson(path, body = {}) {
  const res = await fetch(`${status.url}${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${paired.deviceId}.${paired.accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: await res.json() }
}

try {
  // Prime upstream workspace baseline
  await postJson('/v1/sessions/list')

  // 1. Delta bootstrap when since > 0 overlaps opening window
  const deltaBoot = await postJson('/v1/sessions/session-1/bootstrap', { since: 2 })
  assert.equal(deltaBoot.status, 200)
  assert.equal(deltaBoot.json.data.history.delta, true)
  assert.equal(deltaBoot.json.data.history.items.length, 1)
  assert.equal(deltaBoot.json.data.history.items[0].seq, 3)
  console.log('  ok  delta bootstrap returns only items newer than since watermark')

  // 2. Deliverable / workspace file preview & binary download + path confinement
  const preview = await postJson('/v1/sessions/session-1/files/read', { path: 'src/index.ts', offset: 1, limit: 100 })
  assert.equal(preview.status, 200)
  assert.equal(preview.json.data.text, 'line1\nline2\n')

  const spillPreview = await postJson('/v1/sessions/session-1/files/read', {
    path: '/var/folders/xx/dsh-spill-ABC123/session-0571f60d/out-bash.txt',
  })
  assert.equal(spillPreview.status, 200)

  const forbiddenTraversal = await postJson('/v1/sessions/session-1/files/read', { path: '../etc/passwd' })
  assert.equal(forbiddenTraversal.status, 400)

  const forbiddenOutside = await postJson('/v1/sessions/session-1/files/read', { path: '/etc/hosts' })
  assert.equal(forbiddenOutside.status, 400)

  const dl = await postJson('/v1/sessions/session-1/files/bytes', { path: 'report.pdf' })
  assert.equal(dl.status, 200)
  assert.equal(dl.json.data.mediaType, 'application/pdf')
  assert.equal(Buffer.from(dl.json.data.data, 'base64').toString('utf8'), 'hello')
  console.log('  ok  file preview, spill output read, binary download, and workspace path confinement work')

  // 3. Job output reader drains retained chunks without blocking on running job
  const jobOut = await postJson('/v1/sessions/session-1/jobs/job-1/output', {})
  assert.equal(jobOut.status, 200)
  assert.equal(jobOut.json.data.chunks.length, 1)
  assert.equal(jobOut.json.data.chunks[0].text, 'PASS suite\n')
  assert.equal(jobOut.json.data.next, 12)
  console.log('  ok  background job output snapshot reads retained stdout/stderr cleanly')

  // 4. Expanded desktop settings allowlist & web-providers listing
  const webProviders = await postJson('/v1/settings/web-providers', {})
  assert.equal(webProviders.status, 200)
  assert.equal(webProviders.json.data.search.length, 1)
  for (const ns of [
    'agent-loop',
    'bash-sandbox',
    'subagent',
    'subagent-model-selection-settings',
    'web',
    'session-log-deepseek',
  ]) {
    const res = await postJson('/v1/settings/update', { ns, patch: { enabled: true } })
    assert.equal(res.status, 200)
  }
  console.log('  ok  desktop settings parity namespaces and web-providers are served')

  // 5. Subagent live SSE subscription + assistant-stream token frames
  const sseEvents = []
  const sseReq = httpRequest(
    `${status.url}/v1/events`,
    {
      method: 'GET',
      headers: { authorization: `Bearer ${paired.deviceId}.${paired.accessToken}` },
    },
    res => {
      res.setEncoding('utf8')
      let buf = ''
      res.on('data', chunk => {
        buf += chunk
        let idx = buf.indexOf('\n\n')
        while (idx >= 0) {
          const rawBlock = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          const dataLine = rawBlock.split('\n').find(line => line.startsWith('data: '))
          if (dataLine) sseEvents.push(JSON.parse(dataLine.slice(6)))
          idx = buf.indexOf('\n\n')
        }
      })
    },
  )
  sseReq.end()
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.ok(sseEvents.some(e => e.type === 'gateway/ready'))

  const mainSubCreated = await postJson('/v1/sessions/session-1/subscriptions', {
    lastSeenSeq: 0,
  })
  assert.equal(mainSubCreated.status, 200)
  assert.equal(mainSubCreated.json.data.snapshot.status, 'running')

  const idleSubCreated = await postJson('/v1/sessions/session-idle/subscriptions', {
    lastSeenSeq: 0,
  })
  assert.equal(idleSubCreated.status, 200)
  assert.equal(idleSubCreated.json.data.snapshot.status, 'idle')

  const subCreated = await postJson('/v1/sessions/session-1/subagents/child-1/subscriptions', {
    mode: 'continuable',
    lastSeenSeq: 1,
  })
  assert.equal(subCreated.status, 200)
  assert.equal(subCreated.json.data.snapshot.status, 'running')
  const subId = subCreated.json.data.subscriptionId
  const actRes = await postJson(`/v1/subscriptions/${encodeURIComponent(subId)}/activate`, {
    activationToken: subCreated.json.data.activationToken,
    appliedSnapshotSeq: subCreated.json.data.snapshotSeq,
  })
  assert.equal(actRes.status, 200)

  pushSubagentFrame({
    type: 'assistant-stream',
    frame: {
      type: 'chunk',
      attemptId: 'att-1',
      revision: 2,
      index: 0,
      time: 100,
      chunk: { type: 'text-delta', index: 0, text: 'Hello from subagent' },
    },
  })
  pushSubagentFrame({
    type: 'event',
    event: { seq: 2, type: 'assistant/message', content: 'Hello from subagent!' },
  })
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.ok(sseEvents.some(e => e.type === 'session/assistant-stream' && e.sessionId === 'child-1'))
  assert.ok(sseEvents.some(e => e.type === 'session/event' && e.sessionId === 'child-1' && e.seq === 2))
  sseReq.destroy()
  console.log('  ok  subagent SSE subscription streams live assistant-stream chunks and durable events')

  // 6. Raw binary attachment GET route for native expo-image (SDWebImage / Glide) streaming
  const unauthRaw = await fetch(`${status.url}/v1/sessions/session-1/attachments/att-raw-1/raw`)
  assert.equal(unauthRaw.status, 401)
  const authRaw = await fetch(`${status.url}/v1/sessions/session-1/attachments/att-raw-1/raw`, {
    headers: { authorization: `Bearer ${paired.deviceId}.${paired.accessToken}` },
  })
  assert.equal(authRaw.status, 200)
  assert.equal(authRaw.headers.get('content-type'), 'image/png')
  assert.equal(authRaw.headers.get('cache-control'), 'private, max-age=31536000, immutable')
  assert.equal(authRaw.headers.get('x-content-type-options'), 'nosniff')
  const rawBuf = Buffer.from(await authRaw.arrayBuffer())
  assert.deepEqual(rawBuf, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  console.log('  ok  authenticated GET /attachments/:id/raw streams binary bytes with immutable cache headers')

  // 7. /v1/sessions/list projects pendingInteractions counts for cross-workspace Attention Inbox
  pushHostEvent({
    type: 'waterfall',
    event: 'approval/request',
    eventId: 'apr-list-1',
    agentId: 'session-1',
    request: { toolName: 'bash', reason: 'pnpm test' },
  })
  await new Promise(resolve => setTimeout(resolve, 60))
  const listWithApproval = await postJson('/v1/sessions/list', {})
  assert.equal(listWithApproval.status, 200)
  const mainItem = listWithApproval.json.data.items.find(i => i.sessionId === 'session-1')
  const childItem = listWithApproval.json.data.items.find(i => i.sessionId === 'child-1')
  assert.equal(mainItem.pendingInteractions, 1)
  assert.equal(childItem.pendingInteractions, undefined)
  pushHostEvent({ type: 'cancel', eventId: 'apr-list-1' })
  await new Promise(resolve => setTimeout(resolve, 60))
  const listCleared = await postJson('/v1/sessions/list', {})
  assert.equal(listCleared.json.data.items.find(i => i.sessionId === 'session-1').pendingInteractions, undefined)
  console.log('  ok  /v1/sessions/list projects live pendingInteractions count per session')

  console.log('\nparity gateway checks passed')
} finally {
  await gateway.stop()
  await rm(temporary, { recursive: true, force: true })
}
