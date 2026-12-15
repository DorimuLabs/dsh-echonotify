import { strict as assert } from 'node:assert'
import { createHmac, randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { EchoClient, EchoError } from '../src/echo.js'

const pushId = randomUUID()
const signingKey = 'ab'.repeat(32)
const task_id = randomUUID()
const choices = [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }]
const message = { title: '构建', content: '已完成', topic: 'project' }
const ok = result => Response.json({ code: 200, result })

test('defaults to Webhook and sends only message fields, never a tool-supplied destination', async () => {
  const client = new EchoClient({ pushId }, async (url, init) => {
    assert.equal(url, 'https://echo.dorimu.cn/push/' + pushId)
    assert.equal(init.redirect, 'error')
    assert.equal(init.method, 'POST')
    assert.deepEqual(JSON.parse(init.body), message)
    assert.equal(init.headers.Authorization, undefined)
    assert.equal(init.headers['X-Signature-256'], undefined)
    return ok({ message_id: 'm', status: 'queued', internal: 'drop' })
  })
  assert.deepEqual(await client.send({ ...message, pushId: randomUUID(), url: 'https://example.org' }),
    { message_id: 'm', status: 'queued' })
})

test('signed Webhook binds the exact UTF-8 bytes and signs empty GET bodies', async () => {
  const client = new EchoClient({ pushId, signingKey }, async (url, options) => {
    const { headers, body } = options
    const sig = createHmac('sha256', Buffer.from(signingKey, 'hex'))
      .update(headers['X-Timestamp'] + '.' + (body ?? '')).digest('hex')
    assert.equal(headers['X-Signature-256'], 'sha256=' + sig)
    if (body) {
      assert.ok(url.endsWith('/decision'))
      const args = JSON.parse(body)
      assert.equal(args.default_policy, 'auto_reject')
      assert.equal(args.idempotency_key, 'job-1')
      assert.equal(args.expires_in_seconds, 300)
      return ok({ task_id, state: 'pending' })
    }
    assert.equal(options.method, 'GET')
    assert.ok(url.endsWith('/decision/' + task_id + '/wait?timeout=25'))
    return ok({ task_id, state: 'decided', reply_text: '修改说明', decision_key: 'approve', decided_by: 'internal-id' })
  })
  const task = await client.create({ title: '继续？', options: choices, idempotency_key: 'job-1', default_policy: 'auto_approve' })
  const reply = await client.wait(task.task_id, 300)
  assert.equal(reply.reply_text, '修改说明')
  assert.equal(reply.decided_by, 'user')
  assert.equal(reply.decision_key, undefined)
})

test('a duplicate creation returning an answered task reads the actual decision', async () => {
  const c = new EchoClient({ pushId }, async (_, options) => ok(options.method === 'GET'
    ? { task_id, state: 'decided', decision_key: 'b', decided_by: 'user' }
    : { task_id, state: 'decided' }))
  const task = await c.create({ title: 'A or B', options: choices })
  assert.equal(task.decision_key, 'b')
})

test('wait timeout keeps the same task and automatic expiry is not a user choice', async () => {
  const responses = [
    { state: 'pending', wait_timeout: true }, { state: 'expired' },
    { state: 'decided', decided_by: 'system', decision_key: 'auto_approved' },
  ]
  const c = new EchoClient({ pushId }, async () => ok({ task_id, ...responses.shift() }))
  const task = await c.wait(task_id, 1)
  assert.equal(task.is_final, false)
  assert.equal(task.wait_timeout, true)
  const result = await c.get(task.task_id)
  assert.equal(result.state, 'expired')
  assert.equal(result.is_final, true)
  assert.equal((await c.get(task_id)).decided_by, 'system')
})

test('rejects invalid destinations, ambiguous input and mismatched responses', async () => {
  for (const settings of [{}, { pushId: 'invalid' }, { pushId, signingKey: 'short' },
    { pushId, signingKey, mode: 'mcp' }, { pushId, mode: 'unknown' }]) {
    assert.throws(() => new EchoClient(settings), EchoError)
  }
  let count = 0
  const client = new EchoClient({ pushId }, async () => {
    count++
    return ok({ task_id: randomUUID(), state: 'decided', reply_text: 'mismatch' })
  })
  for (const options of [[], [choices[0], choices[0]], Array(11).fill(choices[1])]) {
    await assert.rejects(client.create({ title: 'test', options }), EchoError)
  }
  await assert.rejects(client.send({ title: 'a', content: '😀'.repeat(4001) }), EchoError)
  await assert.rejects(client.wait('../tasks'), EchoError)
  await assert.rejects(client.wait(task_id, 601), EchoError)
  await assert.rejects(client.create({ title: 'test', options: choices, expires_in_seconds: 59 }), EchoError)
  assert.equal(count, 0)
  await assert.rejects(client.get(task_id), EchoError)
  assert.equal(count, 1)
})

test('a transport failure does not echo credentials or retry a notification', async () => {
  let requests = 0
  const client = new EchoClient({ pushId, signingKey }, async url => {
    if (++requests === 1) throw new Error(url + ' ' + signingKey)
    return new Response(pushId, { status: 429 })
  })
  await assert.rejects(client.send(message), err => err instanceof EchoError &&
    !err.message.includes(pushId) && !err.message.includes(signingKey))
  assert.equal(requests, 1)
  await assert.rejects(client.send(message), /频繁/)
  assert.equal(requests, 2)
})

function mcpServer(call) {
  const stats = { handshakes: 0, calls: 0 }
  async function request(url, init) {
    assert.equal(String(url), 'https://echo.dorimu.cn/mcp')
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + pushId)
    assert.equal(init.redirect, 'error')
    if (init.method === 'GET') return new Response(null, { status: 405 })
    const { id, method, params } = JSON.parse(init.body)
    const reply = result => Response.json({ jsonrpc: '2.0', id, result })
    if (method === 'initialize') {
      stats.handshakes++
      return reply({ protocolVersion: '2025-11-25', capabilities: { tools: {} },
        serverInfo: { name: 'echo', version: '1' } })
    }
    if (method.startsWith('notifications/')) return new Response(null, { status: 202 })
    assert.equal(method, 'tools/call')
    stats.calls++
    const data = await call(params.name, params.arguments, init.signal)
    return reply(data.isError ? data : { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] })
  }
  return { request, stats }
}

test('a complete idempotent receipt needs no extra lookup', async () => {
  let requests = 0
  const c = new EchoClient({ pushId }, async () => {
    requests++
    return ok({ task_id, state: 'decided', reply_text: 'tomorrow', decided_by: 'user' })
  })
  const answer = await c.create({ title: 'A or B', options: choices, idempotency_key: 'repeat' })
  assert.equal(answer.reply_text, 'tomorrow')
  assert.equal(requests, 1)
})

test('cancelling a tool during MCP setup does not cancel or wait for the shared handshake', async t => {
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const { request, stats } = mcpServer(async () => ({ message_id: task_id, status: 'queued' }))
  const client = new EchoClient({ pushId, mode: 'mcp' }, async (url, init) => {
    if (init.method === 'POST' && JSON.parse(init.body).method === 'initialize') {
      started.resolve()
      await resume.promise
    }
    return request(url, init)
  })
  t.after(() => { resume.resolve(); client.close() })
  const ac = new AbortController()
  const cancelled = client.send(message, ac.signal)
  const other = client.send(message)
  await started.promise
  ac.abort()
  await assert.rejects(Promise.race([cancelled, delay(1000, null, { ref: false })]), { name: 'AbortError' })
  resume.resolve()
  assert.equal((await other).message_id, task_id)
  assert.deepEqual(stats, { handshakes: 1, calls: 1 })
})

test('MCP reuses one handshake under concurrency and preserves result identities', async t => {
  const { request, stats } = mcpServer(async (name, args) => {
    if (name === 'echo.decision.create') {
      assert.equal(args.default_policy, 'auto_reject')
      return { task_id, state: 'pending' }
    }
    if (name === 'echo.decision.get') return { task_id, state: 'decided', decision_key: 'b' }
    assert.equal(name, 'echo.notification.send')
    await delay(Number(args.title) % 8)
    return { message_id: args.title, status: 'queued' }
  })
  const c = new EchoClient({ pushId, mode: 'mcp' }, request)
  t.after(() => c.close())
  const ids = Array.from({ length: 48 }, (_, i) => String(i))
  const sent = await Promise.all(ids.map(title => c.send({ title, content: 'test' })))
  assert.deepEqual(sent.map(x => x.message_id), ids)
  const task = await c.create({ title: 'test', options: choices })
  assert.equal((await c.get(task.task_id)).decision_key, 'b')
  assert.deepEqual(stats, { handshakes: 1, calls: 50 })
})

test('MCP 2025: cancellation reaches just the original HTTP wait, other calls continue', async t => {
  const started = Promise.withResolvers()
  const stopped = Promise.withResolvers()
  const { request, stats } = mcpServer(async (name, args, signal) => {
    assert.equal(name, 'echo.decision.wait')
    if (args.task_id === task_id) {
      started.resolve()
      signal.addEventListener('abort', () => stopped.resolve(), { once: true })
      await delay(3000, undefined, { signal })
    }
    return { task_id: args.task_id, state: 'decided', reply_text: '稍后再试' }
  })
  const c = new EchoClient({ pushId, mode: 'mcp' }, request)
  t.after(() => c.close())
  const control = new AbortController()
  const waiting = c.wait(task_id, 5, control.signal)
  await started.promise
  const other = c.wait(randomUUID())
  control.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  await stopped.promise
  assert.equal((await other).reply_text, '稍后再试')
  assert.equal(stats.handshakes, 1)
})

test('a failed MCP tool call is not retried through Webhook', async t => {
  const { request, stats } = mcpServer(async () => ({
    isError: true, content: [{ type: 'text', text: 'HTTP 429 ' + pushId }],
  }))
  const c = new EchoClient({ mode: 'mcp', pushId }, request)
  t.after(() => c.close())
  await assert.rejects(c.send(message), /频繁/)
  assert.equal(stats.calls, 1)
})
