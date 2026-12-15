import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setImmediate as tick } from 'node:timers/promises'
import { Reminders } from '../src/events.js'
import { apply, Config } from '../src/index.js'

const defaults = { onSuccess: true, onFailure: true, onInput: true, minSeconds: 30 }

function harness(t, options = {}) {
  const sent = [], warnings = []
  const settings = { ...defaults, ...options }
  const reminders = new Reminders(async msg => { sent.push(msg) }, () => settings, msg => warnings.push(msg))
  t.after(() => reminders.close())
  return { sent, warnings, settings, reminders }
}

function start(reminders, origin) {
  let seq = 0
  const session = { header: { origin }, id: 'local-only-' + randomUUID() }
  function emit(type, data, time = 0) {
    reminders.handle(session, { seq: ++seq, type, data, time })
  }
  emit('turn/start', { turn: 1 })
  return { session, emit, end: (kind, time = 31000) => emit('turn/end', { turn: 1, reason: { kind } }, time) }
}

test('sends at most one reminder per completed turn, skips short and manually notified turns', async t => {
  const { reminders, sent } = harness(t)
  const a = start(reminders)
  a.end('completed')
  a.end('completed')
  start(reminders).end('completed', 20000)
  const b = start(reminders)
  reminders.sent(b.session)
  b.end('completed')
  for (const kind of ['aborted', 'forked', 'interrupted']) start(reminders).end(kind)
  for (const origin of ['subagent', 'side', 'rewind']) start(reminders, origin).end('completed')
  await tick()
  assert.equal(sent.length, 1)
  assert.match(sent[0].title, /任务完成/)
  assert.doesNotMatch(JSON.stringify(sent), /local-only/)
})

test('overlapping sessions keep their own topic and state; failure does not require a long turn', async t => {
  const { reminders, sent, settings } = harness(t)
  const a = start(reminders), b = start(reminders)
  b.end('error', 100)
  a.end('completed')
  b.emit('turn/start', { turn: 2 }, 200)
  b.emit('turn/end', { turn: 2, reason: { kind: 'completed' } }, 50000)
  settings.onFailure = false
  start(reminders).end('blocked')
  await tick()
  assert.equal(sent.length, 3)
  assert.match(sent[0].title, /未完成/)
  assert.notEqual(sent[0].topic, sent[1].topic)
  assert.equal(sent[0].topic, sent[2].topic)
})

test('prompt answers and approval decisions suppress stale reminders and do not forward tool input', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { reminders, sent } = harness(t)
  const { emit } = start(reminders)
  emit('approval/asked', { id: 'quick', toolName: 'private_tool' })
  emit('approval/decided', { id: 'quick' })
  emit('tool/call', { name: 'ask_user_question', callId: 'quickQ', arguments: 'private_input' })
  emit('user/message', { source: { kind: 'user-question-reply', callId: 'quickQ' } })
  emit('tool/call', { name: 'ask_user_question', callId: 'answered' })
  emit('tool/result', { message: { toolCallId: 'answered' } })
  emit('approval/asked', { id: 'slow', toolName: 'private_tool' })
  emit('tool/call', { name: 'ask_user_question', callId: 'slowQ', arguments: 'private_input' })
  assert.equal(sent.length, 0)
  t.mock.timers.tick(2600)
  await tick()
  assert.equal(sent.length, 2)
  assert.doesNotMatch(JSON.stringify(sent), /private_|local-only/)
  emit('approval/asked', { id: 'orphan' })
  reminders.close()
  t.mock.timers.tick(3000)
  assert.equal(sent.length, 2)
})

test('concurrent reminder traffic is bounded, ordered, and drains on errors', async () => {
  const gates = [], warnings = []
  let active = 0, peak = 0, received = 0
  const reminders = new Reminders(async () => {
    const gate = Promise.withResolvers()
    gates.push(gate)
    active++
    peak = Math.max(peak, active)
    await gate.promise
    active--
    if (++received === 1) throw new Error('private_error')
  }, () => defaults, msg => warnings.push(msg))
  for (let i = 0; i < 72; i++) start(reminders).end('completed')
  assert.equal(active, 4)
  assert.equal(warnings.length, 4)
  while (gates.length) {
    for (const gate of gates.splice(0)) gate.resolve()
    await tick()
  }
  assert.equal(received, 68)
  assert.equal(peak, 4)
  assert.equal(active, 0)
  assert.equal(warnings.length, 5)
  assert.doesNotMatch(warnings.join(' '), /private_error/)
  reminders.close()
})

test('Harness plugin registers the four tools on configuration and retracts them on clear or dispose', async t => {
  const hooks = {}, tools = new Map(), warnings = [], requests = []
  const config = Config({})
  const pushId = randomUUID()
  const ctx = {
    logger: { warn: m => warnings.push(m) },
    on(name, handler) { hooks[name] = handler },
    tools: { register(tool) {
      assert.equal(tools.has(tool.name), false)
      tools.set(tool.name, tool)
      return () => tools.delete(tool.name)
    } },
  }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) })
    return Response.json({ code: 200, result: { message_id: 'a', status: 'queued' } })
  })
  apply(ctx, config)
  assert.equal(tools.size, 0)
  Object.assign(config, Config({ pushId }))
  hooks['loader/volatile-update']()
  assert.deepEqual([...tools.keys()], ['echonotify_send', 'echonotify_decide', 'echonotify_get', 'echonotify_wait'])
  const tool = tools.get('echonotify_send')
  assert.equal(tool.isConcurrencySafe({ title: '测试', content: '你好' }), true)
  assert.equal(JSON.stringify(tool.parameters).includes(pushId), false)
  const session = { header: {} }
  hooks['session/event'](session, { type: 'turn/start', data: { turn: 1 }, seq: 0, time: 0 })
  const result = await tool.execute({ title: '测试', content: '你好' },
    { signal: new AbortController().signal, agent: { session } })
  assert.equal(JSON.parse(result).status, 'queued')
  hooks['session/event'](session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, seq: 1, time: 32000 })
  assert.equal(requests.length, 1)
  assert.ok(requests[0].url.endsWith('/push/' + pushId))
  Object.assign(config, Config({ pushId, minSeconds: 15 }))
  hooks['loader/volatile-update']()
  assert.equal(tools.get('echonotify_send'), tool)
  Object.assign(config, Config({}))
  hooks['loader/volatile-update']()
  assert.equal(tools.size, 0)
  Object.assign(config, Config({ pushId, mode: 'mcp' }))
  hooks['loader/volatile-update']()
  assert.equal(tools.size, 4)
  hooks.dispose()
  assert.equal(tools.size, 0)
  assert.deepEqual(warnings, [])
})
