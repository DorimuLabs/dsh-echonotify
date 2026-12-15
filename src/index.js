import Schema from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { EchoClient, EchoError } from './echo.js'
import { Reminders } from './events.js'

export const name = 'echonotify'
export const inject = ['tools']
export const Config = Schema.object({
  mode: Schema.union(['webhook', 'mcp']).default('webhook').volatile(),
  pushId: Schema.string().role('secret').volatile(),
  signingKey: Schema.string().role('secret').volatile(),
  onSuccess: Schema.boolean().default(true).volatile(),
  minSeconds: Schema.number().min(0).max(3600).step(1).default(30).volatile(),
  onFailure: Schema.boolean().default(true).volatile(),
  onInput: Schema.boolean().default(true).volatile(),
})

const output = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

const task = { type: 'string', required: true, description: '发起决策时返回的 task_id' }
const title = { type: 'string', required: true, description: '消息标题' }
const replyRule = '文字仅作为回复内容，过期、文字和系统处理均不代表用户批准。不得替代 Harness 的本机权限确认。'

function registerTools(ctx, client, reminders) {
  function register(name, description, parameters, call) {
    return ctx.tools.register(defineTool({
      name, description, parameters, output,
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const result = await call(args, exec.signal)
        if (name === 'echonotify_send') reminders.sent(exec.agent?.session)
        return JSON.stringify(result)
      },
    }))
  }

  return [
    register('echonotify_send', '应用户要求向已配置的 Echo酱频道发消息。queued 表示已受理。不要发送凭据或本机信息。', {
      title,
      content: { type: 'string', required: true, description: '消息正文，最多 4000 个字符' },
      topic: { type: 'string', description: '同一分组的消息会显示在一起' },
    }, (args, signal) => client.send(args, signal)),
    register('echonotify_decide', '向用户发起一项决策。用 echonotify_wait 等待用户选择或文字回复。' + replyRule, {
      title,
      description: { type: 'string', description: '需要用户判断的问题和背景' },
      options: { type: 'array', required: true, description: '2 到 10 个选项', items: {
        type: 'object', additionalProperties: false, properties: {
          key: { type: 'string', required: true, description: '选项标识，同一问题不能重复' },
          label: { type: 'string', required: true, description: '手机上显示的选项文字' },
        },
      } },
      expires_in_seconds: { type: 'number', description: '60 到 600 秒，默认 300 秒，超时自动拒绝' },
      idempotency_key: { type: 'string', description: '同一决策重试时复用的唯一编号，不同任务应使用不同编号' },
    }, (args, signal) => client.create(args, signal)),
    register('echonotify_get', '立即查询 Echo酱决策。' + replyRule,
      { task_id: task }, (args, signal) => client.get(args.task_id, signal)),
    register('echonotify_wait', '等待 Echo酱决策回复。若 is_final 为 false，用原 task_id 继续等待。' + replyRule, {
      task_id: task,
      seconds: { type: 'number', description: '等待秒数，1 到 600，默认 25' },
    }, (args, signal) => client.wait(args.task_id, args.seconds, signal)),
  ]
}

export function apply(ctx, config) {
  const warn = message => ctx.logger.warn(message)
  const read = () => ({
    mode: config.mode.get(),
    pushId: config.pushId.get(),
    signingKey: config.signingKey.get(),
    onSuccess: config.onSuccess.get(),
    onInput: config.onInput.get(),
    onFailure: config.onFailure.get(),
    minSeconds: config.minSeconds.get(),
  })

  let active
  function stop() {
    if (!active) return
    active.reminders.close()
    active.client.close()
    for (const dispose of active.disposers) dispose()
    active = undefined
  }
  function update() {
    const settings = read()
    if (active && ['pushId', 'signingKey', 'mode'].every(key => settings[key] === active.settings[key])) return
    stop()
    if (!settings.pushId?.trim()) return
    let client
    try {
      client = new EchoClient(settings)
    } catch (error) {
      warn(error instanceof EchoError ? error.message : 'EchoNotify 频道配置无效。')
      return
    }
    const reminders = new Reminders(message => client.send(message), read, warn)
    active = { settings, client, reminders, disposers: registerTools(ctx, client, reminders) }
  }
  update()
  ctx.on('loader/volatile-update', update)
  ctx.on('session/event', (session, event) => active?.reminders.handle(session, event), { global: true })
  ctx.on('dispose', stop)
}
