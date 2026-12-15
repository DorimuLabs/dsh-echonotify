import { randomUUID } from 'node:crypto'

const failures = new Set(['error', 'blocked', 'max-tokens'])

// Never include prompts, tool arguments, paths or model output in automatic
// notifications. A random per-session topic groups messages on the phone.
export class Reminders {
  #sessions = new WeakMap()
  #timers = new Set()
  #pending = []
  #active = new Set()
  #send
  #settings
  #warn
  #closed = false

  constructor(send, settings, warn) {
    this.#send = send
    this.#settings = settings
    this.#warn = warn
  }

  #session(session) {
    let state = this.#sessions.get(session)
    if (!state) {
      state = { topic: 'dsh-' + randomUUID(), seq: -1, turn: null, asks: new Map() }
      this.#sessions.set(session, state)
    }
    return state
  }

  #clear(state, key) {
    if (!key) return
    const timer = state.asks.get(key)
    if (timer) {
      clearTimeout(timer)
      this.#timers.delete(timer)
      state.asks.delete(key)
    }
    this.#pending = this.#pending.filter(job => job.state !== state || job.key !== key)
  }

  #clearTurn(state) {
    for (const id of state.asks.keys()) this.#clear(state, id)
    state.turn = null
  }

  #ask(state, key, content) {
    if (!key || state.asks.has(key)) return
    // Harness also emits approval events for immediately resolved policies.
    const timer = setTimeout(() => {
      this.#timers.delete(timer)
      this.#enqueue(state, 'DeepSeek Harness · 等待确认', content, key)
    }, 2500)
    timer.unref()
    this.#timers.add(timer)
    state.asks.set(key, timer)
  }

  #enqueue(state, title, content, key) {
    if (this.#pending.length >= 64) {
      this.#warn('EchoNotify 提醒队列已满，本条提醒未发出。')
      return
    }
    this.#pending.push({ state, title, content, key })
    this.#drain()
  }

  // Keep ordering within a session. A slow request must not stall other
  // sessions or hold up Harness's synchronous event handler.
  #drain() {
    while (!this.#closed && this.#active.size < 4) {
      const i = this.#pending.findIndex(job => !this.#active.has(job.state))
      if (i === -1) return
      const [{ state, title, content }] = this.#pending.splice(i, 1)
      this.#active.add(state)
      this.#send({ title, content, topic: state.topic })
        .catch(() => {
          if (!this.#closed) this.#warn('EchoNotify 未能发送提醒，请检查频道配置和发送额度。')
        })
        .finally(() => {
          this.#active.delete(state)
          this.#drain()
        })
    }
  }

  handle(session, event) {
    if (this.#closed || ['subagent', 'side', 'rewind'].includes(session.header?.origin)) return
    const { type, data, seq, time } = event
    const state = this.#session(session)
    if (seq <= state.seq) return
    state.seq = seq
    if (type === 'turn/start') {
      this.#clearTurn(state)
      state.turn = data.turn
      state.start = time
      state.sent = false
      return
    }
    if (state.turn === null || (data.turn != null && data.turn !== state.turn)) return
    switch (type) {
      case 'approval/asked':
        if (this.#settings().onInput) this.#ask(state, data.id, '请回到 Harness 审核操作。')
        break
      case 'approval/decided':
        this.#clear(state, data.id)
        break
      case 'tool/call':
        if (data.name === 'ask_user_question' && this.#settings().onInput) {
          this.#ask(state, data.callId, '请回到 Harness 回答问题。')
        }
        break
      case 'tool/result':
        this.#clear(state, data.message.toolCallId)
        break
      case 'user/message':
        if (data.source?.kind === 'user-question-reply') this.#clear(state, data.source.callId)
        break
      case 'turn/end': {
        this.#clearTurn(state)
        const { onSuccess, onFailure, minSeconds } = this.#settings()
        const duration = Math.max(0, time - state.start)
        if (data.reason.kind === 'completed' && onSuccess && !state.sent && duration >= minSeconds * 1000) {
          this.#enqueue(state, 'DeepSeek Harness · 任务完成',
            `本轮用时 ${Math.round(duration / 1000)} 秒，打开 Harness 查看结果。`)
        } else if (onFailure && failures.has(data.reason.kind)) {
          this.#enqueue(state, 'DeepSeek Harness · 任务未完成', '打开 Harness 查看原因。')
        }
        break
      }
    }
  }

  sent(session) {
    if (session) this.#session(session).sent = true
  }

  close() {
    this.#closed = true
    for (const timer of this.#timers) clearTimeout(timer)
    this.#timers.clear()
    this.#pending.length = 0
  }
}
