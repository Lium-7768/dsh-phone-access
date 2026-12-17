import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'

const temporary = await mkdtemp(join(tmpdir(), 'desktop-controls-gateway-test-'))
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

const calls = []
let fullAccess = false
let commandResponse = { commandId: 'cmd-1', result: { kind: 'success', text: 'Done' } }

const idle = signal =>
  new Promise(resolve => (signal.aborted ? resolve() : signal.addEventListener('abort', resolve, { once: true })))

const controlFrames = []
const controlStream = async function* (signal) {
  yield {
    type: 'baseline',
    value: {
      projections: {
        'session-1': {
          values: {
            conversationContinuation: 17,
            userQuestions: {
              active: [
                {
                  callId: 'call-timed',
                  state: 'continued',
                  questions: [{ id: 'q1', question: 'Pick one', options: [{ label: 'Yes' }, { label: 'No' }] }],
                },
              ],
            },
            inbox: { 'next-step': [], 'next-turn': [] },
          },
        },
      },
    },
  }
  while (!signal.aborted) {
    const next = controlFrames.shift()
    if (next === undefined) {
      await new Promise(resolve => setTimeout(resolve, 10))
      continue
    }
    yield next
  }
}

const workspaceFrames = []
const workspaceStream = async function* (signal) {
  yield {
    type: 'baseline',
    value: {
      items: [
        { workspaceId: 'ws-a', title: 'Alpha', path: '/alpha', sessionIds: ['session-1', 'session-2'] },
        { workspaceId: 'ws-b', title: 'Beta', path: '/beta', sessionIds: [] },
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  }
  while (!signal.aborted) {
    const next = workspaceFrames.shift()
    if (next === undefined) {
      await new Promise(resolve => setTimeout(resolve, 10))
      continue
    }
    yield next
  }
}

const gateway = new MobileGateway({
  allowFullAccess: () => fullAccess,
  wireClient: {
    async call(endpoint, args) {
      calls.push({ endpoint, args })
      if (endpoint === 'session/list') return { items: [{ sessionId: 'session-1' }, { sessionId: 'session-2' }] }
      if (endpoint === 'commands/execute') return commandResponse
      if (endpoint === 'settings/mutate')
        return { ns: args.ns, revision: 2, value: { provider: 'deepseek', model: 'chat' } }
      if (endpoint === 'workspace/insertBefore') return { workspaceIds: ['ws-b', 'ws-a'] }
      if (endpoint === 'workspace/insertSessionBefore')
        return {
          workspace: { workspaceId: 'ws-a', title: 'Alpha', path: '/alpha', sessionIds: ['session-2', 'session-1'] },
        }
      if (endpoint === 'session/prompt') return { accepted: true }
      if (endpoint === 'userQuestions/answer') return true
      if (endpoint === 'userQuestions/holdTimeout') return true
      throw new Error(`Unexpected endpoint: ${endpoint}`)
    },
    open(endpoint, _args, signal) {
      if (endpoint === 'session/control') return controlStream(signal)
      if (endpoint === 'workspace/follow') return workspaceStream(signal)
      return (async function* () {
        await idle(signal)
      })()
    },
    openEvents(signal) {
      return (async function* () {
        yield { type: 'ready', clientId: 'client-1' }
        yield {
          type: 'waterfall',
          event: 'user-questions/request',
          eventId: 'uq-timeout-1',
          agentId: 'session-1',
          request: {
            timeout: { id: 'timeout-1' },
            questions: [
              {
                id: 'cua-app-access',
                question: 'Allow access to Notes?',
                options: [{ label: 'Allow' }, { label: 'Deny' }],
                intent: { kind: 'approval', approve: 'Allow', reject: 'Deny' },
              },
            ],
          },
        }
        await idle(signal)
      })()
    },
    async respond() {
      throw new Error('Continued questions must answer through userQuestions/answer, not waterfall respond')
    },
  },
})

const credential = gateway.pairDevice('Desktop controls route test')
const { url } = await gateway.start()
const post = (path, body, authenticated = true) =>
  fetch(`${url}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(authenticated ? { authorization: `Bearer ${credential.deviceId}.${credential.accessToken}` } : {}),
    },
    body: JSON.stringify(body),
  })

let failures = 0
const check = async (name, body) => {
  try {
    await body()
    process.stdout.write(`  ok  ${name}\n`)
  } catch (error) {
    failures += 1
    process.stderr.write(`  FAIL ${name}\n${String(error)}\n`)
  }
}

try {
  await new Promise(resolve => setTimeout(resolve, 120))

  await check('commands/execute forwards slash commands and enforces permission guard', async () => {
    calls.length = 0
    const ok = await post('/v1/sessions/session-1/commands/execute', { line: '/permission workspace-write' })
    assert.equal(ok.status, 200)
    const okJson = await ok.json()
    assert.equal(okJson.data.executed, true)
    assert.equal(okJson.data.commandId, 'cmd-1')
    assert.deepEqual(calls[0], {
      endpoint: 'commands/execute',
      args: { agentId: 'session-1', line: '/permission workspace-write', submittedAttachments: [] },
    })

    const denied = await post('/v1/sessions/session-1/commands/execute', { line: '/permission danger-full-access' })
    assert.equal(denied.status, 400)

    fullAccess = true
    const allowed = await post('/v1/sessions/session-1/commands/execute', { line: '/permission danger-full-access' })
    assert.equal(allowed.status, 200)
    fullAccess = false

    commandResponse = undefined
    const unmatched = await post('/v1/sessions/session-1/commands/execute', { line: '/unknown-skill hello' })
    assert.equal(unmatched.status, 200)
    assert.deepEqual((await unmatched.json()).data, { executed: false })
  })

  await check('settings/mutate permits agent-default-model while still blocking arbitrary namespaces', async () => {
    calls.length = 0
    const res = await post('/v1/settings/mutate', {
      ns: 'agent-default-model',
      ops: [{ op: 'set', path: ['provider'], value: 'deepseek' }],
      expectedRevision: 1,
    })
    assert.equal(res.status, 200)
    assert.equal(calls[0].endpoint, 'settings/mutate')
    assert.equal(calls[0].args.ns, 'agent-default-model')

    const blocked = await post('/v1/settings/mutate', {
      ns: 'credentials',
      ops: [{ op: 'set', path: ['key'], value: 'secret' }],
    })
    assert.equal(blocked.status, 400)
  })

  await check(
    'workspace and session reorder routes forward to insertBefore and insertSessionBefore without shuffling upsert order',
    async () => {
      calls.length = 0
      const wsRes = await post('/v1/workspaces/reorder', { workspaceId: 'ws-b', beforeWorkspaceId: 'ws-a' })
      assert.equal(wsRes.status, 200)
      assert.deepEqual(calls[0], {
        endpoint: 'workspace/insertBefore',
        args: { request: { workspaceId: 'ws-b', beforeWorkspaceId: 'ws-a' } },
      })

      const sessRes = await post('/v1/workspaces/ws-a/sessions/reorder', {
        sessionId: 'session-2',
        beforeSessionId: 'session-1',
      })
      assert.equal(sessRes.status, 200)
      assert.deepEqual(calls[1], {
        endpoint: 'workspace/insertSessionBefore',
        args: { request: { workspaceId: 'ws-a', sessionId: 'session-2', beforeSessionId: 'session-1' } },
      })

      // An upsert of ws-a must preserve its position ahead of ws-b instead of moving it to the tail.
      workspaceFrames.push({
        type: 'upsert',
        workspace: {
          workspaceId: 'ws-a',
          title: 'Alpha Renamed',
          path: '/alpha',
          sessionIds: ['session-2', 'session-1'],
        },
      })
      await new Promise(resolve => setTimeout(resolve, 60))
      const listed = await (await post('/v1/sessions/list', {})).json()
      assert.deepEqual(
        listed.data.workspaces.map(item => item.workspaceId),
        ['ws-a', 'ws-b'],
      )
      assert.deepEqual(listed.data.workspaces[0].sessionIds, ['session-2', 'session-1'])
    },
  )

  await check('sessions/list surfaces continuationSeq and /continue sends an empty queue prompt', async () => {
    const listed = await (await post('/v1/sessions/list', {})).json()
    const row = listed.data.items.find(item => item.sessionId === 'session-1')
    assert.equal(row.continuationSeq, 17)
    assert.equal(listed.data.allowFullAccess, false)

    calls.length = 0
    const cont = await post('/v1/sessions/session-1/continue', { clientTimeZone: 'Asia/Shanghai' })
    assert.equal(cont.status, 200)
    assert.equal(calls[0].endpoint, 'session/prompt')
    assert.equal(calls[0].args.request.sessionId, 'session-1')
    assert.equal(calls[0].args.request.mode, 'queue')
    assert.deepEqual(calls[0].args.request.content, [])
    assert.equal(calls[0].args.request.clientTimeZone, 'Asia/Shanghai')
  })

  await check(
    'blocking userQuestions expose timeoutId and /v1/interactions/hold calls userQuestions/holdTimeout',
    async () => {
      calls.length = 0
      const pending = await (await post('/v1/sessions/session-1/interactions', {})).json()
      const blocking = pending.data.items.find(item => item.rpcId === 'uq-timeout-1')
      assert.ok(blocking, 'expected blocking question in pending list')
      assert.equal(blocking.payload.timeoutId, 'timeout-1')

      const held = await post('/v1/interactions/hold', { rpcId: 'uq-timeout-1' })
      assert.equal(held.status, 200)
      const heldJson = await held.json()
      assert.equal(heldJson.data.held, true)
      assert.deepEqual(calls[0], {
        endpoint: 'userQuestions/holdTimeout',
        args: { agentId: 'session-1', id: 'timeout-1' },
      })

      const missing = await post('/v1/interactions/hold', { rpcId: 'missing-rpc' })
      assert.equal(missing.status, 200)
      assert.equal((await missing.json()).data.held, false)
    },
  )

  await check(
    'continued userQuestions appear in pending interactions and answer through userQuestions/answer',
    async () => {
      calls.length = 0
      const pending = await (await post('/v1/sessions/session-1/interactions', {})).json()
      const continued = pending.data.items.find(item => item.rpcId === 'continued:session-1:call-timed')
      assert.ok(continued, 'expected continued question in pending list')
      assert.equal(continued.payload.continued, true)

      const answered = await post('/v1/interactions/respond', {
        rpcId: 'continued:session-1:call-timed',
        result: {
          ok: true,
          value: {
            sessionId: 'session-1',
            answer: { answers: [{ id: 'q1', selected: ['Yes'] }] },
          },
        },
      })
      assert.equal(answered.status, 200)
      assert.deepEqual(calls[0], {
        endpoint: 'userQuestions/answer',
        args: {
          agentId: 'session-1',
          callId: 'call-timed',
          answer: { answers: [{ id: 'q1', selected: ['Yes'] }] },
        },
      })

      const after = await (await post('/v1/sessions/session-1/interactions', {})).json()
      assert.equal(
        after.data.items.some(item => item.rpcId === 'continued:session-1:call-timed'),
        false,
      )
    },
  )
} finally {
  await gateway.stop().catch(() => undefined)
  await rm(temporary, { recursive: true, force: true })
}

if (failures > 0) {
  process.stderr.write(`\n${failures} desktop-controls check(s) failed\n`)
  process.exit(1)
}
process.stdout.write('\ndesktop-controls gateway checks passed\n')
