// Harness loads web clients in a separate browser module registry.
window.__ModuleLoader__.load({
  id: 'dsh-echonotify',
  factory(require) {
    const { createElement: h, useState, useEffect, useSyncExternalStore } = require('react')
    const ns = 'echonotify'

    function Card({ form, describe, locale }) {
      const snapshot = useSyncExternalStore(fn => form.subscribe(fn), () => form.getSnapshot())
      const language = useSyncExternalStore(fn => locale.subscribe(fn), () => locale.getSnapshot())
      const t = (zh, en) => language.active === 'zh' ? zh : en
      const [draft, setDraft] = useState({})
      const [revision, setRevision] = useState()
      const [saved, setSaved] = useState({})
      const [busy, setBusy] = useState(false)
      const [notice, setNotice] = useState('')
      const [failed, setFailed] = useState(false)
      useEffect(() => {
        let live = true
        // Only configured/unconfigured flags are included in the host view.
        describe().then(reply => {
          if (!live || !reply.ok) return
          const view = reply.value.namespaces.find(item => item.ns === ns)
          setSaved(Object.fromEntries((view?.secrets ?? []).map(x => [x.path[0], x.set])))
        }).catch(() => {})
        return () => { live = false }
      }, [snapshot.revision])

      const fields = { ...snapshot.value, ...draft }
      const isSet = key => key in draft ? Boolean(draft[key]) : saved[key]
      const isHook = fields.mode === 'webhook'
      const readOnly = !snapshot.writable || busy
      const dirty = Object.keys(draft).length > 0

      function edit(key, value) {
        setNotice('')
        setFailed(false)
        setRevision(prev => prev ?? snapshot.revision)
        setDraft(prev => ({ ...prev, [key]: value }))
      }
      function reset() {
        setDraft({})
        setRevision(undefined)
        setNotice('')
        setFailed(false)
      }
      async function save(event) {
        event.preventDefault()
        if (readOnly || !dirty) return
        setFailed(true)
        if (draft.pushId && !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(draft.pushId)) {
          return setNotice(t('请检查 Push ID 的格式。', 'Check the Push ID format.'))
        }
        if (draft.signingKey && !/^[\da-f]{64}$/i.test(draft.signingKey)) {
          return setNotice(t('签名密钥应为 64 位十六进制字符串。', 'Enter the 64-character hexadecimal key.'))
        }
        if (!isHook && isSet('signingKey')) {
          return setNotice(t('请先清除签名密钥，或使用 Webhook。', 'Clear the signing key or use Webhook.'))
        }
        if (fields.minSeconds === '') return setNotice(t('请填写提醒时间。', 'Enter a minimum duration.'))
        setBusy(true)
        try {
          const ops = Object.entries(draft).map(([key, value]) =>
            value === '' ? { op: 'unset', path: [key] } : { op: 'set', path: [key], value })
          if (!await form.mutate(ops, revision)) {
            setNotice(t('配置已变更，请取消编辑后重试。', 'Settings changed. Discard your edits and try again.'))
            return
          }
          reset()
          setNotice(t('已保存', 'Saved'))
        } catch {
          setNotice(t('保存失败，请检查 Harness 连接。', 'Could not save. Check the Harness connection.'))
        } finally {
          setBusy(false)
        }
      }

      function secret(key, label) {
        const cleared = draft[key] === '' && saved[key]
        const placeholder = cleared ? t('保存后清除', 'Removed on save') :
          saved[key] ? t('已设置，输入新值可替换', 'Configured. Type to replace') :
            (key === 'pushId' ? t('粘贴频道的 Push ID', 'Paste a channel Push ID') :
              t('仅在频道启用签名时填写', 'For signed channels only'))
        return h('div', { className: 'en-row' }, h('label', { htmlFor: 'en-' + key }, label),
          h('div', { className: 'en-secret' },
            h('input', { type: 'password', id: 'en-' + key, placeholder, autoComplete: 'new-password',
              spellCheck: false, value: draft[key] ?? '', onChange: e => {
                const v = e.target.value.trim()
                if (v) return edit(key, v)
                // Erasing an unfinished replacement leaves the stored secret alone.
                setDraft(prev => { const next = { ...prev }; delete next[key]; return next })
              } }),
            saved[key] && h('button', { type: 'button', onClick: () => {
              if (!cleared) return edit(key, '')
              setDraft(prev => { const next = { ...prev }; delete next[key]; return next })
            } }, cleared ? t('撤销', 'Undo') : t('清除', 'Clear'))))
      }
      function toggle(key, label, sub) {
        return h('label', { className: 'en-row' },
          h('span', null, label, sub && h('small', null, sub)),
          h('input', { type: 'checkbox', role: 'switch', checked: Boolean(fields[key]),
            onChange: e => edit(key, e.target.checked) }))
      }

      return h('form', { className: 'en-panel', onSubmit: save },
        h('style', null, style),
        h('div', { className: 'en-intro' },
          h('strong', null, t('推送频道', 'Notification channel')),
          h('a', { href: 'https://echo.dorimu.cn/dashboard/user/', target: '_blank', rel: 'noreferrer' },
            t('打开 Echo酱 ↗', 'Open EchoNotify ↗'))),
        h('fieldset', { disabled: readOnly },
          h('div', { className: 'en-row' }, t('发送方式', 'Transport'),
            h('div', { className: 'en-choice' }, ...['webhook', 'mcp'].map(key => h('button', {
              key, type: 'button', 'aria-pressed': fields.mode === key, onClick: () => edit('mode', key),
            }, key === 'webhook' ? 'Webhook' : 'MCP')))),
          secret('pushId', 'Push ID'),
          (isHook || isSet('signingKey') || saved.signingKey) && secret('signingKey', t('签名密钥（可选）', 'Signing key (optional)')),
          !isHook && h('small', { className: 'en-info' },
            t('请选择未启用签名校验的普通频道。', 'Choose a standard channel with signing turned off.'))),
        h('strong', null, t('自动提醒', 'Automatic notifications')),
        h('fieldset', { disabled: readOnly },
          toggle('onSuccess', t('任务完成', 'Task completed')),
          fields.onSuccess && h('label', { className: 'en-row' }, t('最短任务时长', 'Minimum duration'),
            h('span', { className: 'en-unit' }, h('input', { type: 'number', min: 0, max: 3600,
              value: fields.minSeconds ?? 30, onChange: e => edit('minSeconds', e.target.value === '' ? '' : Number(e.target.value)) }),
            t('秒', 'sec'))),
          toggle('onFailure', t('任务未完成', 'Task failed')),
          toggle('onInput', t('等待操作确认或回答', 'Approval or input needed'),
            t('在 Harness 中确认权限或回答问题。', 'Approve requests or answer questions in Harness.'))),
        h('div', { className: 'en-actions' },
          h('span', { role: 'status', className: failed ? 'en-error' : '' },
            snapshot.writable ? notice : t('当前配置只读', 'Read-only settings')),
          dirty && h('button', { type: 'button', disabled: busy, onClick: reset }, t('取消', 'Cancel')),
          h('button', { type: 'submit', disabled: readOnly || !dirty }, t('保存', 'Save'))))
    }

    const style = `
      .en-panel{--en-stroke:var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l2,#8883));--en-accent:var(--dsw-alias-link,#3666df);--en-muted:var(--dsw-alias-label-secondary,#808080);display:grid;gap:12px;color:var(--dsw-alias-label-primary);font-size:14px;min-width:0;width:100%}
      .en-panel strong{font-weight:550}.en-panel>strong{margin-top:12px}
      .en-intro,.en-row,.en-actions,.en-secret,.en-choice,.en-unit{display:flex;align-items:center;gap:10px;justify-content:space-between}
      .en-panel fieldset{background:var(--dsw-alias-settings-card-fill);border:1px solid var(--en-stroke);border-radius:14px;padding:0 16px;margin:0;min-width:0}
      .en-row{padding:12px 0;min-height:50px;flex-wrap:wrap}.en-row+.en-row{border-top:1px solid var(--en-stroke)}
      .en-panel small,.en-actions span{display:block;font-size:12px;color:var(--en-muted);margin-top:3px}.en-panel .en-info{margin:0 0 12px}
      .en-panel a{color:var(--en-accent);text-decoration:none;font-size:13px}.en-panel a:hover{text-decoration:underline}
      .en-panel button,.en-panel input{color:inherit;font:inherit;border:1px solid var(--en-stroke);background:transparent;padding:7px 11px;border-radius:8px;min-width:0;margin:0}
      .en-panel button{cursor:pointer;font-size:13px;white-space:nowrap}.en-panel button:hover{background:var(--dsw-alias-interactive-bg-hover,#8881)}
      .en-panel button:disabled{opacity:.48;cursor:default}.en-panel :is(button,input):focus-visible{outline:2px solid var(--en-accent);outline-offset:2px}
      .en-secret{min-width:0;flex:0 1 290px}.en-secret input{flex:1;font-size:13px}.en-panel input::placeholder{color:var(--en-muted)}
      .en-panel input[type=number]{width:76px}.en-unit{color:var(--en-muted);font-size:13px}
      .en-choice{gap:2px;background:var(--dsw-alias-bg-layer-3,#8882);border-radius:10px;padding:3px}
      .en-choice button{border:0;color:var(--en-muted);padding:5px 14px}.en-choice [aria-pressed=true]{background:var(--dsw-alias-bg-layer-2,Canvas);color:var(--dsw-alias-label-primary);box-shadow:0 1px 3px #0002}
      .en-panel [role=switch]{appearance:none;cursor:pointer;width:34px;height:20px;padding:2px;border:0;background:var(--dsw-alias-label-tertiary,#888);border-radius:16px}
      .en-panel [role=switch]::after{display:block;content:'';height:16px;width:16px;background:white;border-radius:50%;box-shadow:0 1px 2px #0002}
      .en-panel [role=switch]:checked{background:var(--en-accent)}.en-panel [role=switch]:checked::after{transform:translateX(14px)}
      .en-actions{justify-content:flex-end}.en-actions span{margin-right:auto}.en-actions span.en-error{color:var(--dsw-alias-state-error-primary,#c44)}
      .en-actions button[type=submit]{color:white;background:var(--en-accent);padding-inline:20px;border-color:transparent}
    `
    function apply(ctx) {
      const form = ctx.configForms.get(ns)
      const describe = () => ctx.remote.settings.describe()
      ctx.effect(() => ctx.configForms.whileServed([ns], () => ctx.slots.inject('plugins.bundle.config', () =>
        ctx.slots.register({
          name: 'plugins.bundle.config', key: 'dsh-echonotify',
          inject: () => ({ form, describe, locale: ctx.locale }),
        }, Card))), 'EchoNotify settings')
    }
    return { inject: ['slots', 'configForms', 'locale', 'remote', 'remote.settings'], apply }
  },
})
