/**
 * Client half: a "浙大内网模型" entry in the left sidebar that opens the panel for
 * the ZJU WebVPN bridge — a list of internal services (each with its own base
 * URL, key and models), the WebVPN account, and what is registered in DSH.
 *
 * All work happens in the Host half; this module only calls the same-origin
 * `/zju-webvpn/api/*` routes.
 */
window.__ModuleLoader__.load({
  id: 'dsh-zju-webvpn',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const PANEL_ID = 'zju-webvpn'
    const API = '/zju-webvpn/api'

    const C = {
      text: 'var(--dsw-alias-label-primary, #1b1b1f)',
      dim: 'var(--dsw-alias-label-secondary, #5b5b66)',
      faint: 'var(--dsw-alias-label-tertiary, #8a8a96)',
      bg: 'var(--dsw-alias-bg-base, #ffffff)',
      layer: 'var(--dsw-alias-bg-layer-1, #f4f5f8)',
      layer2: 'var(--dsw-alias-bg-layer-2, #ebeef5)',
      border: 'var(--dsw-alias-border-l1, rgba(0,0,0,.09))',
      accent: 'var(--dsw-alias-brand-primary-new-colorprimary-new-color, #2f6bff)',
      ok: '#2f9e5f',
      warn: '#c07800',
      err: '#d4380d',
    }

    const mono = 'ui-monospace, SFMono-Regular, Menlo, monospace'

    // The university emblem, downscaled to 64px and inlined so the sidebar can
    // draw it without depending on package-asset routing.
    const EMBLEM = 'data:image/png;base64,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'

    function Icon({ size = 16 }) {
      const edge = Math.round(size)
      return h('span', {
        style: {
          width: edge, height: edge, flex: 'none',
          borderRadius: Math.max(3, Math.round(edge * 0.22)),
          background: '#fff', overflow: 'hidden',
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          boxShadow: 'inset 0 0 0 1px rgba(0,0,0,.10)',
        },
      }, h('img', {
        src: EMBLEM, width: edge, height: edge, alt: '',
        style: { display: 'block', width: '100%', height: '100%' },
      }))
    }

    async function call(action, body) {
      const init = body === undefined
        ? { method: 'GET', cache: 'no-store' }
        : { method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      const response = await fetch(`${API}/${action}`, init)
      const data = await response.json().catch(() => null)
      if (!data) {
        // A 404 here means the host half is gone (bundle uninstalled or
        // disabled) while this page still holds the client module in memory.
        if (response.status === 404) {
          throw new Error('插件已卸载或被停用：刷新页面（⌘R）后这个入口就会消失。')
        }
        throw new Error(`接口 ${action} 返回了非 JSON 响应（HTTP ${response.status}）`)
      }
      return data
    }

    function Pill({ tone, children }) {
      const color = tone === 'ok' ? C.ok : tone === 'warn' ? C.warn : C.err
      return h('span', {
        style: {
          display: 'inline-flex', alignItems: 'center', gap: 6, padding: '2px 9px',
          borderRadius: 999, border: `1px solid ${color}`, color, fontSize: 11.5, whiteSpace: 'nowrap',
        },
      },
        h('span', { style: { width: 6, height: 6, borderRadius: '50%', background: color } }),
        children)
    }

    function Button({ children, onClick, primary, disabled, small }) {
      const on = !disabled
      return h('button', {
        type: 'button',
        onClick: disabled ? undefined : onClick,
        disabled,
        style: {
          border: `1px solid ${primary ? C.accent : C.border}`,
          background: primary ? (on ? C.accent : C.layer2) : 'transparent',
          color: on ? (primary ? '#fff' : C.dim) : C.faint,
          borderRadius: 8, padding: small ? '4px 10px' : '6px 13px',
          font: 'inherit', fontSize: small ? 12 : 12.5,
          cursor: on ? 'pointer' : 'default', whiteSpace: 'nowrap',
        },
      }, children)
    }

    function Field({ label, hint, children }) {
      return h('div', { style: { marginTop: 12 } },
        h('div', { style: { fontSize: 12, color: C.faint, marginBottom: 6 } }, label),
        children,
        hint ? h('div', { style: { fontSize: 11.5, color: C.faint, marginTop: 5 } }, hint) : null)
    }

    function inputStyle() {
      return {
        width: '100%', boxSizing: 'border-box', padding: '8px 11px', borderRadius: 8,
        border: `1px solid ${C.border}`, background: C.bg, color: C.text, font: 'inherit', fontSize: 13,
        outline: 'none',
      }
    }

    function Section({ title, badge, actions, children }) {
      return h('div', {
        style: { border: `1px solid ${C.border}`, background: C.bg, borderRadius: 12, padding: '14px 16px 16px' },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10 } },
          h('span', { style: { fontWeight: 600, fontSize: 13.5 } }, title),
          badge || null,
          h('span', { style: { marginLeft: 'auto' } }),
          actions || null),
        h('div', { style: { marginTop: 10 } }, children))
    }

    function describeTokens(value, fallback) {
      const count = Number(value) || Number(fallback) || 0
      if (!count) return ''
      const k = count / 1024
      return Number.isInteger(k) ? `= ${k}K（${count} tokens）` : `${count} tokens`
    }

    let uid = 0
    const nextKey = () => { uid += 1; return `row${uid}` }

    function emptyModel() {
      return { key: nextKey(), id: '', contextWindow: '', maxTokens: '', input: ['text'], open: false }
    }

    function emptyService() {
      return { key: nextKey(), id: '', targetBaseUrl: '', apiKey: '', models: [emptyModel()] }
    }

    function modelFromStatus(model) {
      return {
        key: nextKey(),
        id: model.id,
        contextWindow: model.contextWindow ? String(model.contextWindow) : '',
        maxTokens: model.maxTokens ? String(model.maxTokens) : '',
        input: Array.isArray(model.input) && model.input.length ? [...model.input] : ['text'],
        open: false,
      }
    }

    function rowsFromStatus(status) {
      const list = Array.isArray(status?.services) ? status.services : []
      if (!list.length) return [emptyService()]
      return list.map((service) => ({
        key: nextKey(),
        id: service.id,
        targetBaseUrl: service.targetBaseUrl,
        apiKey: '',
        models: service.models.length ? service.models.map(modelFromStatus) : [emptyModel()],
      }))
    }

    function ZjuPanel() {
      const [status, setStatus] = useState(null)
      const [services, setServices] = useState([emptyService()])
      const [touched, setTouched] = useState(false)

      const [phase, setPhase] = useState('idle')
      const [phone, setPhone] = useState('')
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [reauth, setReauth] = useState(false)
      const [username, setUsername] = useState('')
      const [password, setPassword] = useState('')
      const [code, setCode] = useState('')
      const [ticket, setTicket] = useState('')

      const absorb = useCallback((data) => {
        if (data && typeof data === 'object' && 'signedIn' in data) {
          setStatus((prev) => ({ ...(prev || {}), ...data }))
        }
        return data
      }, [])

      const refresh = useCallback(async () => {
        try {
          const data = absorb(await call('status'))
          if (data.username) setUsername((value) => value || data.username)
          else if (data.rememberedUsername) setUsername((value) => value || data.rememberedUsername)
          setTouched((current) => {
            if (!current) setServices(rowsFromStatus(data))
            return current
          })
        } catch (cause) {
          setError(String(cause.message || cause))
        }
      }, [absorb])

      useEffect(() => { refresh() }, [refresh])

      const run = useCallback(async (name, action, body, onDone) => {
        setBusy(name)
        setError('')
        try {
          const data = absorb(await call(action, body))
          if (data.ok === false) {
            setError(data.error || '操作失败')
            if (data.result?.status) onDone?.(data.result)
            return
          }
          onDone?.(data.result || { status: 'signed-in' })
        } catch (cause) {
          setError(String(cause.message || cause))
        } finally {
          setBusy('')
        }
      }, [absorb])

      const afterAuth = useCallback((result) => {
        if (!result) return
        if (result.status === 'need-confirm') { setPhase('confirm'); return }
        if (result.status === 'need-sms') { setPhase('sms'); setPhone(result.maskedPhone || result.phone || ''); return }
        if (result.status === 'need-totp') { setPhase('totp'); return }
        setPhase('idle')
        setPassword('')
        setCode('')
        setTicket('')
        setReauth(false)
      }, [])

      // ------------------------------------------------------ service editing --
      const patchService = (key, patch) => {
        setTouched(true)
        autosave()
        setServices((current) => current.map((row) => (row.key === key ? { ...row, ...patch } : row)))
      }
      const addService = () => {
        setTouched(true)
        autosave()
        setServices((current) => [...current, emptyService()])
      }
      const removeService = (key) => {
        setTouched(true)
        autosave()
        setServices((current) => {
          const next = current.filter((row) => row.key !== key)
          return next.length ? next : [emptyService()]
        })
      }
      const patchModel = (serviceKey, modelKey, patch) => {
        setTouched(true)
        autosave()
        setServices((current) => current.map((row) => {
          if (row.key !== serviceKey) return row
          return { ...row, models: row.models.map((model) => (model.key === modelKey ? { ...model, ...patch } : model)) }
        }))
      }
      const addModel = (key) => {
        setTouched(true)
        autosave()
        setServices((current) => current.map((row) => (row.key === key ? { ...row, models: [...row.models, emptyModel()] } : row)))
      }
      const removeModel = (key, modelKey) => {
        setTouched(true)
        autosave()
        setServices((current) => current.map((row) => {
          if (row.key !== key) return row
          const models = row.models.filter((model) => model.key !== modelKey)
          return { ...row, models: models.length ? models : [emptyModel()] }
        }))
      }
      const toggleInput = (serviceKey, modelKey, type) => {
        setTouched(true)
        autosave()
        setServices((current) => current.map((row) => {
          if (row.key !== serviceKey) return row
          return { ...row, models: row.models.map((model) => {
            if (model.key !== modelKey) return model
            const next = model.input.includes(type)
              ? model.input.filter((value) => value !== type)
              : [...model.input, type]
            return { ...model, input: next.length ? next : ['text'] }
          }) }
        }))
      }

      const payloadOf = (rows, keys = {}) => rows
        .map((row) => ({
          key: row.key,
          id: row.id,
          targetBaseUrl: row.targetBaseUrl.trim(),
          apiKey: keys[row.key] ?? '',
          models: row.models
            .map((model) => ({
              id: model.id.trim(),
              contextWindow: Number(model.contextWindow) || 0,
              maxTokens: Number(model.maxTokens) || 0,
              input: model.input,
            }))
            .filter((model) => model.id),
        }))
        .filter((row) => row.targetBaseUrl || row.models.length)

      const servicesRef = useRef(services)
      servicesRef.current = services
      const saveTimer = useRef(null)
      const [saveState, setSaveState] = useState('')

      const saveRows = async (rows = payloadOf(servicesRef.current)) => {
        const data = absorb(await call('services', { services: rows }))
        if (data.ok === false) throw new Error(data.error || '保存失败')
        const ids = (data.services || []).map((entry) => entry.id)
        setServices((current) => current.map((row) => {
          const index = rows.findIndex((entry) => entry.key === row.key)
          return index >= 0 ? { ...row, id: ids[index] ?? row.id } : row
        }))
        return { data, rows }
      }

      /** Every edit lands on disk on its own; there is no save button. */
      const autosave = useCallback((delay = 700) => {
        clearTimeout(saveTimer.current)
        saveTimer.current = setTimeout(() => {
          const rows = payloadOf(servicesRef.current)
          if (!rows.length) { setSaveState(''); return }
          setSaveState('saving')
          saveRows(rows)
            .then(() => {
              setSaveState('saved')
              setTimeout(() => setSaveState((current) => (current === 'saved' ? '' : current)), 1500)
            })
            .catch((cause) => {
              setSaveState('error')
              setError(String(cause.message || cause))
            })
        }, delay)
      }, [absorb])

      const commitKey = async (row) => {
        const key = row.apiKey.trim()
        if (!key) return
        clearTimeout(saveTimer.current)
        setSaveState('saving')
        try {
          const rows = payloadOf(servicesRef.current, { [row.key]: key })
          await saveRows(rows)
          setServices((current) => current.map((entry) => (entry.key === row.key ? { ...entry, apiKey: '' } : entry)))
          setSaveState('saved')
          setTimeout(() => setSaveState((current) => (current === 'saved' ? '' : current)), 1500)
        } catch (cause) {
          setSaveState('error')
          setError(String(cause.message || cause))
        }
      }

      const verifyOne = async (row, modelKey, modelId) => {
        const busyKey = `v:${row.key}:${modelKey}`
        setBusy(busyKey)
        setError('')
        // A key typed but not yet blurred is still a draft; flush it first or the
        // ping runs against the previous (or missing) credential.
        clearTimeout(saveTimer.current)
        const draftKey = (row.apiKey || '').trim()
        try {
          const { data, rows } = await saveRows(payloadOf(servicesRef.current, draftKey ? { [row.key]: draftKey } : {}))
          if (draftKey) {
            setServices((current) => current.map((entry) => (entry.key === row.key ? { ...entry, apiKey: '' } : entry)))
          }
          const index = rows.findIndex((entry) => entry.key === row.key)
          const serviceId = data.services?.[index]?.id
          if (!serviceId) throw new Error('服务还没保存成功')
          const result = absorb(await call('verify', { service: serviceId, model: modelId }))
          const failed = (result.results || []).filter((entry) => !entry.ok)
          if (failed.length) setError(`未通过：${failed.map((entry) => `${entry.id}（${entry.error}）`).join('；')}`)
          else if (result.registerError) setError(`测试通过，但接入失败：${result.registerError}`)
        } catch (cause) {
          setError(String(cause.message || cause))
        } finally {
          setBusy('')
          setTouched(false)
        }
      }

      const signedIn = Boolean(status?.signedIn)
      const showLoginForm = !signedIn || reauth
      const registeredTotal = (status?.services || []).reduce((sum, service) => sum + (service.registered?.length ?? 0), 0)

      const header = h('div', {
        style: {
          display: 'flex', alignItems: 'center', gap: 12,
          padding: '14px 22px', borderBottom: `1px solid ${C.border}`, flex: 'none',
        },
      },
        h('span', { style: { color: C.accent, display: 'inline-flex' } }, h(Icon, { size: 18 })),
        h('span', { style: { fontWeight: 600, fontSize: 14 } }, '浙大内网模型'),
        h('span', { style: { marginLeft: 'auto' } }))

      const errorBar = error ? h('div', {
        style: {
          margin: '12px 22px 0', padding: '9px 12px', borderRadius: 8, fontSize: 12.5,
          background: 'rgba(212,56,13,.08)', color: C.err, whiteSpace: 'pre-wrap',
        },
      }, error) : null

      // ------------------------------------------------------------ services --
      const serviceCard = (row, index) => {
        const live = (status?.services || []).find((entry) => entry.id && entry.id === row.id)
        const verdicts = live?.verification || []
        const registered = live?.registered || []
        const header = h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
          h('span', { style: { fontSize: 12, fontWeight: 600 } }, `服务 ${index + 1}`),
          registered.length ? h(Pill, { tone: 'ok' }, `已接入 ${registered.length}`) : h(Pill, { tone: 'warn' }, '未接入'),
          h('span', { style: { marginLeft: 'auto' } }),
          services.length > 1
            ? h(Button, { small: true, onClick: () => removeService(row.key) }, '删除服务')
            : null)

        const addressField = h(Field, { label: '根地址' },
          h('input', {
            value: row.targetBaseUrl,
            onChange: (event) => patchService(row.key, { targetBaseUrl: event.target.value.trim() }),
            placeholder: 'http://主机:端口/…/api/v1',
            style: inputStyle(),
          }))

        const keyField = h(Field, { label: 'API Key', hint: live?.keyConfigured ? '已保存；留空沿用原 Key' : null },
          h('input', {
            value: row.apiKey,
            onChange: (event) => patchService(row.key, { apiKey: event.target.value.trim() }),
            onBlur: () => commitKey(row),
            onKeyDown: (event) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              void commitKey(row)
            },
            onKeyDown: (event) => { if (event.key === 'Enter') commitKey(row) },
            type: 'password',
            placeholder: live?.keyConfigured ? '已保存，留空不变' : '服务端给的 Key',
            style: inputStyle(),
          }))

        const modelRow = (model) => {
          const verdict = verdicts.find((entry) => entry.id === model.id.trim())
          const modelBusy = busy === `v:${row.key}:${model.key}`
          const controls = h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
            h('input', {
              value: model.id,
              onChange: (event) => patchModel(row.key, model.key, { id: event.target.value.trim() }),
              placeholder: '服务端声明的模型名',
              style: { ...inputStyle(), flex: 1 },
            }),
            verdict
              ? h('span', {
                title: verdict.error || '',
                style: { fontSize: 12, color: verdict.ok ? C.ok : C.err, minWidth: 40, textAlign: 'right' },
              }, verdict.ok ? `✓ ${verdict.ms}ms` : '✗')
              : null,
            h(Button, { small: true, onClick: () => patchModel(row.key, model.key, { open: !model.open }) }, '参数'),
            h(Button, {
              small: true,
              disabled: modelBusy || !model.id.trim() || !row.targetBaseUrl,
              onClick: () => verifyOne(row, model.key, model.id.trim()),
            }, modelBusy ? '测试中…' : '测试'),
            row.models.length > 1
              ? h(Button, { small: true, onClick: () => removeModel(row.key, model.key) }, '删除')
              : null)

          const options = model.open
            ? h('div', {
              style: {
                display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12,
                marginTop: 8, padding: '10px 12px', border: `1px dashed ${C.border}`, borderRadius: 8,
              },
            },
              h(Field, { label: '上下文长度（tokens）' },
                h('input', {
                  value: model.contextWindow,
                  onChange: (event) => patchModel(row.key, model.key, { contextWindow: event.target.value.replace(/\D/g, '') }),
                  placeholder: '默认 131072', style: inputStyle(),
                })),
              h(Field, { label: '最大输出（tokens）' },
                h('input', {
                  value: model.maxTokens,
                  onChange: (event) => patchModel(row.key, model.key, { maxTokens: event.target.value.replace(/\D/g, '') }),
                  placeholder: '默认 8192', style: inputStyle(),
                })),
              h('div', { style: { gridColumn: '1 / -1', display: 'flex', gap: 16, fontSize: 12, color: C.dim } },
                h('label', { style: { display: 'inline-flex', gap: 6, alignItems: 'center', cursor: 'pointer' } },
                  h('input', {
                    type: 'checkbox', checked: model.input.includes('text'),
                    onChange: () => toggleInput(row.key, model.key, 'text'),
                  }), '文本'),
                h('label', { style: { display: 'inline-flex', gap: 6, alignItems: 'center', cursor: 'pointer' } },
                  h('input', {
                    type: 'checkbox', checked: model.input.includes('image'),
                    onChange: () => toggleInput(row.key, model.key, 'image'),
                  }), '图像')))
            : null

          return h('div', { key: model.key, style: { marginBottom: 8 } }, controls, options)
        }

        const modelActions = h('div', { style: { display: 'flex', gap: 8 } },
          h(Button, { small: true, onClick: () => addModel(row.key) }, '+ 添加模型'))

        const modelList = h('div', { style: { marginTop: 12 } },
          h('div', { style: { fontSize: 12, color: C.faint, marginBottom: 6 } }, '模型 ID'),
          row.models.map(modelRow),
          modelActions)

        return h('div', {
          style: {
            border: `1px solid ${C.border}`, borderRadius: 10, padding: '12px 14px 14px',
            marginTop: 12, background: C.layer,
          },
        }, header, addressField, keyField, modelList)
      }

      const servicesSection = h(Section, {
        title: '内网服务',
        badge: h(Pill, { tone: registeredTotal ? 'ok' : 'warn' }, registeredTotal ? `已接入 ${registeredTotal} 个模型` : '未接入'),
        actions: h('span', { style: { fontSize: 11.5, color: saveState === 'error' ? C.err : C.faint } },
          saveState === 'saving' ? '保存中…' : saveState === 'saved' ? '已保存' : saveState === 'error' ? '保存失败' : '自动保存'),
      },
        h('div', { style: { fontSize: 11.5, color: C.faint } }, '每个模型单独「测试」，通过的才会出现在输入框的模型选择里。'),
        services.map(serviceCard),
        h('div', { style: { marginTop: 12 } },
          h(Button, { onClick: addService }, '+ 添加内网服务')))

      // -------------------------------------------------------------- account --
      const ticketBlock = h('details', { style: { marginTop: 14 } },
        h('summary', { style: { cursor: 'pointer', fontSize: 12, color: C.faint } }, '改用 ticket 登录'),
        h('div', { style: { marginTop: 8 } },
          h('div', { style: { fontSize: 11.5, color: C.faint, lineHeight: 1.7 } },
            '浏览器登录 webvpn.zju.edu.cn 后，复制 ',
            h('code', { style: { fontFamily: mono } }, 'wengine_vpn_ticketwebvpn_zju_edu_cn'),
            ' 的值：'),
          h('textarea', {
            value: ticket,
            onChange: (event) => setTicket(event.target.value),
            rows: 3,
            placeholder: 'wengine_vpn_ticketwebvpn_zju_edu_cn=wrdvpn…',
            style: { ...inputStyle(), fontFamily: mono, marginTop: 8, resize: 'vertical' },
          }),
          h('div', { style: { display: 'flex', gap: 10, marginTop: 10, alignItems: 'center' } },
            h(Button, {
              primary: true, disabled: busy === 'ticket' || !ticket.trim(),
              onClick: () => run('ticket', 'ticket', { ticket }, afterAuth),
            }, busy === 'ticket' ? '验证中…' : '用 ticket 登录'),
            h('span', { style: { fontSize: 11.5, color: C.faint } }, '不保存密码'))))

      // Confirmation and code prompts belong to the sign-in card: the flow is one
      // account action, so a second card below it read like an unrelated notice.
      const confirmBlock = phase === 'confirm' ? h('div', {
        style: {
          marginTop: 14, padding: '10px 12px', borderRadius: 8,
          border: `1px solid ${C.warn}`, background: 'rgba(212,136,13,.06)',
        },
      },
        h('div', { style: { fontSize: 12.5, color: C.text } }, '该账号已在别处登录，继续会把它踢下线。'),
        h('div', { style: { display: 'flex', gap: 8, marginTop: 10 } },
          h(Button, {
            primary: true, disabled: busy === 'confirm',
            onClick: () => run('confirm', 'confirm-login', {}, afterAuth),
          }, busy === 'confirm' ? '登录中…' : '继续登录'),
          h(Button, { onClick: () => setPhase('idle') }, '取消'))) : null

      const codeBlock = (phase === 'sms' || phase === 'totp') ? h('div', {
        style: {
          marginTop: 14, padding: '10px 12px', borderRadius: 8,
          border: `1px solid ${C.warn}`, background: 'rgba(212,136,13,.06)',
        },
      },
        h(Field, { label: phase === 'sms' ? `短信验证码${phone ? `（${phone}）` : ''}` : '动态口令' },
          h('input', {
            value: code, onChange: (event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 8)),
            placeholder: '6 位数字', inputMode: 'numeric', autoComplete: 'one-time-code', style: inputStyle(),
          })),
        h('div', { style: { display: 'flex', gap: 8, marginTop: 10 } },
          h(Button, {
            primary: true, disabled: busy === 'second' || code.length < 4,
            onClick: () => run('second', 'second-login', { code }, afterAuth),
          }, busy === 'second' ? '验证中…' : '提交'),
          phase === 'sms' ? h(Button, {
            disabled: busy === 'resend',
            onClick: () => run('resend', 'resend-sms', {}),
          }, busy === 'resend' ? '发送中…' : '重发') : null,
          h(Button, { onClick: () => { setPhase('idle'); setCode('') } }, '取消'))) : null

      const accountSection = h(Section, {
        title: 'WebVPN 账号',
        badge: signedIn && !reauth
          ? h(Pill, { tone: 'ok' }, status.username || '已登录')
          : h(Pill, { tone: 'warn' }, '未登录'),
        actions: h('div', { style: { display: 'flex', gap: 8 } },
          signedIn && !reauth
            ? h(Button, {
              disabled: busy === 'reauth',
              onClick: () => run('reauth', 'logout', {}, () => { setReauth(true); setPhase('idle') }),
            }, busy === 'reauth' ? '处理中…' : '重新登录')
            : null,
          h(Button, {
            disabled: busy === 'wipe',
            onClick: () => {
              const ok = typeof window === 'undefined' || typeof window.confirm !== 'function'
                || window.confirm('清空本地保存的 WebVPN 会话、服务地址、模型和 Key？此操作不可撤销。')
              if (!ok) return
              run('wipe', 'wipe', {}, () => { setReauth(false); setPhase('idle') })
            },
          }, busy === 'wipe' ? '清空中…' : '清空本地数据')),
      },
        h('div', null,
          !status
            ? h('div', { style: { fontSize: 12.5, color: C.dim } }, '正在读取登录状态…')
            : !showLoginForm
              ? h('div', { style: { fontSize: 12.5, color: C.dim } },
                '登录于 ',
                status.loggedInAt ? new Date(status.loggedInAt).toLocaleString() : '—',
                status.lastHeartbeat
                  ? h('span', { style: { color: C.faint } }, `　最近校验 ${new Date(status.lastHeartbeat).toLocaleTimeString()}`)
                  : null,
                status.passwordSaved === false ? h('span', { style: { color: C.warn } }, '　密码未保存，过期后需重新登录') : null)
              : h('div', null,
                h(Field, { label: '上网账号' },
                  h('input', {
                    value: username, onChange: (event) => setUsername(event.target.value),
                    placeholder: '学号 / 工号', autoComplete: 'username', style: inputStyle(),
                  })),
                h(Field, { label: '密码' },
                  h('input', {
                    value: password, onChange: (event) => setPassword(event.target.value),
                    type: 'password', placeholder: '登录 webvpn.zju.edu.cn 的密码',
                    autoComplete: 'current-password', style: inputStyle(),
                  })),
                h('div', { style: { display: 'flex', gap: 8, marginTop: 14, flexWrap: 'wrap' } },
                  h(Button, {
                    primary: true,
                    disabled: busy === 'login' || !username.trim() || !password,
                    onClick: () => run('login', 'login', { username: username.trim(), password }, afterAuth),
                  }, busy === 'login' ? '登录中…' : '登录'),
                  status?.passwordSaved && status?.rememberedUsername
                    ? h(Button, {
                      disabled: busy === 'restore',
                      onClick: () => run('restore', 'restore', {}, afterAuth),
                    }, busy === 'restore' ? '登录中…' : '用已存密码登录') : null),
                ticketBlock),
          confirmBlock,
          codeBlock))

      const readyModels = (status?.services || []).flatMap((service) => service.registered || [])
      const readyHint = readyModels.length
        ? h('div', {
          style: {
            padding: '9px 12px', borderRadius: 8, fontSize: 12.5,
            background: 'rgba(47,158,95,.10)', color: C.ok,
          },
        },
          '已就绪：在对话输入框的模型选择里挑 ',
          h('strong', null, readyModels.join(' / ')),
          '（分组「浙大内网模型」）。想改名字或删除，去 设置 → 模型。')
        : null

      const intro = h('div', { style: { fontSize: 12, color: C.faint, lineHeight: 1.8 } },
        '第一步登录 WebVPN；第二步填内网服务，每个模型点「测试」通过后才会出现在模型列表里。')

      const body = h('div', { style: { flex: 1, overflowY: 'auto', padding: '16px 22px 36px' } },
        h('div', { style: { maxWidth: 760, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 12 } },
          intro,
          accountSection,
          servicesSection,
          readyHint))

      return h('div', {
        style: {
          height: '100%', display: 'flex', flexDirection: 'column', background: C.bg, color: C.text,
          font: '13px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif',
        },
      }, header, errorBar, body)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: PANEL_ID, inject: () => ({}),
        }, ZjuPanel))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: 30, label: () => '浙大内网模型',
        }, Icon))
      },
    }
  },
})
