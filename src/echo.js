import { AsyncLocalStorage } from 'node:async_hooks'
import { createHmac, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

const origin = 'https://echo.dorimu.cn'
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
const states = new Set(['pending', 'decided', 'expired', 'escalated'])

export class EchoError extends Error {}

function statusError(code) {
  switch (code) {
    case 400: return new EchoError('EchoNotify 拒绝了请求，请检查消息内容或决策参数。')
    case 401: return new EchoError('请检查 Push ID 和签名密钥。')
    case 403: return new EchoError('频道不可用。已启用签名的频道请使用 Webhook 并填写密钥。')
    case 404: return new EchoError('找不到频道或决策，请检查 Push ID 和任务 ID。')
    case 429: return new EchoError('EchoNotify 请求过于频繁或等待数已达上限，请稍后再试。')
    default: return new EchoError('暂时无法连接 EchoNotify，请稍后查看消息或决策状态。')
  }
}

function check(value, message) {
  if (!value) throw new EchoError(message)
}

export function credentials(settings) {
  const mode = settings.mode ?? 'webhook'
  const pushId = settings.pushId?.trim()
  const signingKey = settings.signingKey?.trim()
  check(mode === 'webhook' || mode === 'mcp', '请选择 Webhook 或 MCP。')
  check(uuid.test(pushId), '请先在 EchoNotify 设置中填写有效的 Push ID。')
  check(!signingKey || mode === 'webhook', '已设置签名密钥，请使用 Webhook。')
  check(!signingKey || /^[a-f0-9]{64}$/i.test(signingKey), '签名密钥应为 64 位十六进制字符串。')
  return { mode, pushId, signingKey }
}

function text(value, limit, label, required = false) {
  const result = value?.trim() ?? ''
  check(!required || result, `请输入${label}。`)
  check([...result].length <= limit, `${label}最多 ${limit} 个字符。`)
  return result || undefined
}

function decision(result, taskId) {
  check(uuid.test(result?.task_id) && (!taskId || taskId === result.task_id) &&
    states.has(result.state), 'EchoNotify 返回的决策和当前任务不匹配。')
  const { task_id, state, expires_at, decision_key, reply_text, decided_by } = result
  const response = { task_id, state, expires_at, is_final: state !== 'pending' }
  if (state === 'pending') {
    if (result.wait_timeout) response.wait_timeout = true
  } else if (state === 'decided') {
    // An account id from the Webhook response must never enter the model context.
    if (decided_by) response.decided_by = decided_by === 'system' ? 'system' : 'user'
    if (reply_text) response.reply_text = reply_text
    else if (decision_key) response.decision_key = decision_key
  }
  return response
}

// Each instance owns one immutable credential set. The transport is injectable
// only by local tests. No URL or credential is accepted from a model tool call.
export class EchoClient {
  #config
  #fetch
  #stop = new AbortController()
  #connection
  #operation = new AsyncLocalStorage()

  constructor(settings, request = globalThis.fetch) {
    this.#config = credentials(settings)
    this.#fetch = request
  }

  close() {
    this.#stop.abort()
    this.#connection?.then(client => client.close()).catch(() => {})
    this.#connection = undefined
  }

  async #webhook(path, input, signal) {
    const { pushId, signingKey } = this.#config
    const body = input ? JSON.stringify(input) : undefined
    const headers = { Accept: 'application/json' }
    if (body) headers['Content-Type'] = 'application/json'
    if (signingKey) {
      const timestamp = String(Math.floor(Date.now() / 1000))
      const mac = createHmac('sha256', Buffer.from(signingKey, 'hex'))
      headers['X-Timestamp'] = timestamp
      headers['X-Signature-256'] = 'sha256=' + mac.update(timestamp + '.').update(body ?? '').digest('hex')
    }
    const response = await this.#fetch(`${origin}/push/${pushId}${path}`, {
      method: input ? 'POST' : 'GET', body, headers, signal, redirect: 'error',
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw statusError(response.status)
    }
    const json = await response.json()
    if (json.code !== 200) throw statusError(json.code)
    return json.result
  }

  async #connect() {
    // A shared handshake has its own lifetime. Cancelling one tool must not
    // abort other calls which are still waiting for the same connection.
    const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client')
    this.#stop.signal.throwIfAborted()
    const client = new Client({ name: 'dsh-echonotify', version: '0.1.0' })
    const transport = new StreamableHTTPClientTransport(new URL('/mcp', origin), {
      requestInit: { headers: { Authorization: 'Bearer ' + this.#config.pushId } },
      // On MCP 2025-11-25 the SDK sends notifications/cancelled, but
      // a stateless server cannot look up a different HTTP request. Abort
      // that exact fetch too, without closing the shared transport.
      fetch: (url, init) => {
        const signal = AbortSignal.any([init?.signal, this.#operation.getStore(), this.#stop.signal].filter(Boolean))
        return this.#fetch(url, { ...init, signal, redirect: 'error' })
      },
    })
    try {
      await client.connect(transport, { signal: this.#stop.signal, timeout: 10000 })
      client.onclose = () => { this.#connection = undefined }
      return client
    } catch (error) {
      await client.close().catch(() => {})
      this.#connection = undefined
      throw error
    }
  }

  async #connected(signal) {
    const connection = this.#connection ??= this.#connect()
    // Let just this caller leave an in-progress handshake. Other tools may
    // share the same connection and must keep their original request alive.
    let cancel
    const stopped = new Promise((_, reject) => {
      cancel = () => reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
    })
    try {
      return await Promise.race([connection, stopped])
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }

  async #request(tool, args, path, signal, wait = 0) {
    const operation = AbortSignal.any([this.#stop.signal, ...(signal ? [signal] : []),
      AbortSignal.timeout(10000 + wait * 1000)])
    operation.throwIfAborted()
    try {
      if (this.#config.mode === 'webhook') {
        return await this.#webhook(path, args.task_id ? undefined : args, operation)
      }
      const client = await this.#connected(operation)
      operation.throwIfAborted()
      const result = await this.#operation.run(operation, () => client.callTool(
        { name: 'echo.' + tool, arguments: args },
        { signal: operation, timeout: 10000 + wait * 1000 }))
      if (result.isError) {
        const code = result.content?.[0]?.text?.match(/HTTP (\d{3})/)?.[1]
        throw statusError(Number(code))
      }
      return result.structuredContent
    } catch (error) {
      signal?.throwIfAborted()
      this.#stop.signal.throwIfAborted()
      if (error instanceof EchoError) throw error
      // Never forward a fetch URL, SDK exception body or Authorization header.
      throw statusError(error?.code ?? error?.status)
    }
  }

  async send({ title, content, topic }, signal) {
    const args = { title: text(title, 120, '标题', true), content: text(content, 4000, '正文', true),
      topic: text(topic, 120, '分组名称') }
    const result = await this.#request('notification.send', args, '', signal)
    check(result?.status === 'queued' && result.message_id, '未收到 EchoNotify 的发送回执，请查看消息中心。')
    return { message_id: result.message_id, status: 'queued' }
  }

  async create({ title, description, options, expires_in_seconds = 300, idempotency_key }, signal) {
    check(Array.isArray(options) && options.length >= 2 && options.length <= 10, '请提供 2 到 10 个选项。')
    check(Number.isInteger(expires_in_seconds) && expires_in_seconds >= 60 && expires_in_seconds <= 600,
      '决策有效期应为 60 到 600 秒。')
    const choices = options.map(item => ({ key: text(item.key, 50, '选项标识', true),
      label: text(item.label, 100, '选项名称', true) }))
    check(new Set(choices.map(x => x.key)).size === choices.length, '请为每个选项设置不同的标识。')
    const args = {
      title: text(title, 255, '标题', true), description: text(description, 4000, '说明'),
      options: choices, expires_in_seconds, default_policy: 'auto_reject',
      idempotency_key: text(idempotency_key, 64, '重试编号') ?? randomUUID(),
    }
    const task = decision(await this.#request('decision.create', args, '/decision', signal))
    // Older endpoints return only the state on an idempotent replay.
    if (task.state === 'decided' && (!task.decided_by || !(task.decision_key || task.reply_text))) {
      return this.get(task.task_id, signal)
    }
    return task
  }

  async get(task_id, signal) {
    check(uuid.test(task_id), '请提供有效的决策任务 ID。')
    return decision(await this.#request('decision.get', { task_id }, '/decision/' + task_id, signal), task_id)
  }

  async wait(task_id, seconds = 25, signal) {
    check(uuid.test(task_id), '请提供有效的决策任务 ID。')
    check(Number.isInteger(seconds) && seconds >= 1 && seconds <= 600, '等待时间应为 1 到 600 秒。')
    const end = Date.now() + seconds * 1000
    let result
    do {
      const start = Date.now()
      const remaining = Math.max(1, Math.ceil((end - start) / 1000))
      const timeout = Math.min(25, remaining)
      const path = `/decision/${task_id}/wait?timeout=${timeout}`
      result = decision(await this.#request('decision.wait', { task_id, timeout }, path, signal, timeout), task_id)
      if (result.is_final || (result.wait_timeout && timeout === remaining)) return result
      // A pending snapshot may arrive immediately after a server reconnect.
      if (Date.now() - start < 300 && Date.now() < end) {
        await sleep(Math.min(300, end - Date.now()), undefined, { signal })
      }
    } while (Date.now() < end)
    return { ...result, wait_timeout: true }
  }
}
