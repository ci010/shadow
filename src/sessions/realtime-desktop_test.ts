import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { deliverDelta, streamAttempt } from '../providers/stream-observer.ts'
import { ToolOutcomeUnknownError, type ToolResult } from '../tools/tool.ts'
import { isRealtimeObservation, runRealtimeDesktop } from './realtime-desktop.ts'

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
const launch = '{"tool":"desktop_launch","args":{"app":"Calculator"}}'
const click = '{"tool":"desktop_click","args":{"ref_id":"@s:e1"}}'
const type = '{"tool":"desktop_type","args":{"ref_id":"@s:e2","text":"你好"}}'
const done = '{"final":"已完成"}'
const answer = (content: string) => ({ content, toolCalls: [] })
const text = (text: string) => deliverDelta({ type: 'text', text })

function fake() {
  const controller = new AbortController()
  const actions: string[] = [], prompts: string[] = []
  const options: Parameters<typeof runRealtimeDesktop>[0] = {
    model: 'test', goal: 'test', signal: controller.signal,
    infer: async () => answer(done),
    confirm: async description => { prompts.push(description); return true },
    async call(name, args): Promise<ToolResult> {
      if (name === 'desktop_screenshot') {
        assert.deepEqual(args, { screen: 0 })
        return { content: [{ type: 'image_url', image_url: { url: png } }] }
      }
      if (name === 'desktop_list_windows') return '{"ok":true,"data":[{"id":"1","title":"Draft","app":"Notes"}]}'
      if (name === 'desktop_snapshot') return JSON.stringify({ data: {
        app: 'Notes', snapshot_id: 's', window: { id: '1', title: 'Draft' }, tree: { children: [
          { ref: '@s:e1', name: 'Submit', role: 'button' }, { ref_id: 'e2', name: 'Body', role: 'textfield' },
        ] },
      } })
      actions.push(name)
      return 'ok'
    },
  }
  return { controller, options, actions, prompts }
}

test('split SSE executes complete lines immediately and serially; verify using both frames and fallback', async () => {
  const { options, actions, prompts } = fake()
  const gate = Promise.withResolvers<void>()
  const call = options.call
  options.call = async (name, args) => {
    const result = await call(name, args)
    if (name === 'desktop_type') await gate.promise
    return result
  }
  let prefix = ''
  options.infer = async messages => {
    const content = messages.at(-1)!.content
    assert.ok(Array.isArray(content))
    if (prefix) {
      assert.equal(JSON.stringify(messages.slice(0, 2)), prefix)
      assert.equal(content.filter(c => c.type === 'image_url').length, 2)
      assert.match(JSON.stringify(content), /Check completion/)
      return answer(done)
    }
    prefix = JSON.stringify(messages.slice(0, 2))
    text(type.slice(0, 10)); text(type.slice(10))
    await setImmediate()
    assert.deepEqual(actions, [])
    text(`\n${click}\n`)
    await setImmediate()
    assert.deepEqual(actions, ['desktop_type'])
    gate.resolve()
    text('{"signal":"maybe_done"}')
    return answer('')
  }
  assert.equal(await runRealtimeDesktop(options), '已完成')
  assert.deepEqual(actions, ['desktop_type', 'desktop_click'])
  assert.equal(prompts[0], 'App: "Notes"\nWindow: "Draft"\nControl: "Body" ("textfield")\nType: "你好"')
  assert.equal(prompts[1], 'App: "Notes"\nWindow: "Draft"\nControl: "Submit" ("button")\nAction: Click')
})

test('HTTP retry cannot replay a started action or execute stale queued actions', async () => {
  const { options, actions } = fake()
  options.infer = async () => {
    if (actions.length) return answer(done)
    streamAttempt('start'); text(`${launch}\n${click}\n`)
    await Promise.resolve()
    streamAttempt('discard'); streamAttempt('start'); text(`${launch}\n${type}\n`)
    return answer(launch)
  }
  assert.equal(await runRealtimeDesktop(options), '已完成')
  assert.deepEqual(actions, ['desktop_launch'])
})

test('denial, cancellation and unknown result stop the queue', async () => {
  for (const mode of ['deny', 'cancel', 'unknown']) {
    const { options, controller, actions } = fake()
    options.infer = async () => answer(`${click}\n${launch}`)
    options.confirm = async () => {
      if (mode === 'cancel') controller.abort()
      return mode !== 'deny'
    }
    const call = options.call
    options.call = async (name, args) => {
      if (name === 'desktop_click') throw new ToolOutcomeUnknownError()
      return call(name, args)
    }
    if (mode === 'deny') assert.match(await runRealtimeDesktop(options), /未获确认/)
    else if (mode === 'cancel') await assert.rejects(runRealtimeDesktop(options), { name: 'AbortError' })
    else await assert.rejects(runRealtimeDesktop(options), ToolOutcomeUnknownError)
    assert.deepEqual(actions, [])
  }
})

test('duplicate and unsupported operations fail closed', async () => {
  const { options, actions } = fake()
  options.infer = async () => answer(`${launch}\n${launch}`)
  assert.match(await runRealtimeDesktop(options), /重复/)
  assert.deepEqual(actions, ['desktop_launch'])
  for (const bad of [launch.replace('Calculator', 'Terminal'), launch.replace('Calculator', '/tmp/app'),
    launch.replace('Calculator', 'Calculator --flag'), launch.replace('}}', ',"args":[]}}'),
    '{"tool":"desktop_mouse_click","args":{"xy":"3,4"}}', '```json\n' + click]) {
    options.infer = async () => answer(bad)
    await assert.rejects(runRealtimeDesktop(options), /参数/)
  }
  assert.deepEqual(actions, ['desktop_launch'])
})

test('missing accessibility tree disables refs, not screenshot observation', async () => {
  const { options, actions } = fake()
  const call = options.call
  options.call = async (name, args) => {
    if (name === 'desktop_snapshot') throw new Error('no accessibility')
    return call(name, args)
  }
  options.infer = async () => answer(click)
  assert.match(await runRealtimeDesktop(options), /控件不可用/)
  assert.deepEqual(actions, [])
})

test('a malformed line during confirmation invalidates the pending action', async () => {
  const { options, actions, prompts } = fake()
  const gate = Promise.withResolvers<boolean>()
  options.confirm = description => { prompts.push(description); return gate.promise }
  options.infer = async () => {
    text(`${click}\n`)
    await setImmediate()
    assert.equal(prompts.length, 1)
    text('not JSON\n')
    gate.resolve(true)
    return answer('')
  }
  await assert.rejects(runRealtimeDesktop(options), /参数/)
  assert.deepEqual(actions, [])
})

test('wait-only observation keeps the previous action frame and warns against replay', async () => {
  const { options, actions, prompts } = fake()
  let round = 0
  options.infer = async messages => {
    round++
    if (round === 1) return answer('{"tool":"desktop_focus_window","args":{"window_id":"1"}}')
    if (round === 2) return answer('{"signal":"may_wait"}')
    assert.match(JSON.stringify(messages.at(-1)), /May be loading.*Before last actions/)
    return answer(done)
  }
  assert.equal(await runRealtimeDesktop(options), '已完成')
  assert.deepEqual(actions, ['desktop_focus_window'])
  assert.deepEqual(prompts, [])
})

test('corrections invalidate confirmation, queued actions, dispatch and final; all updates retained', async () => {
  const { options, actions } = fake()
  const pending = ['初始补充']
  options.guidance = () => pending.splice(0)
  options.confirm = async () => { pending.push('确认时纠正'); return true }
  const call = options.call
  options.call = async (name, args) => {
    if (name === 'desktop_launch') {
      assert.equal(isRealtimeObservation(name), false)
      pending.push('调用前纠正')
      throw new Error('Realtime guidance pending')
    }
    assert.ok(isRealtimeObservation(name))
    if (name === 'desktop_snapshot') {
      const snapshot = await call(name, args)
      return `${snapshot}\n{"structuredContent":${snapshot}}`
    }
    return call(name, args)
  }
  let round = 0
  options.infer = async messages => {
    const input = JSON.stringify(messages.at(-1))
    assert.equal(input.match(/@s:e1/g)?.length, 1)
    round++
    if (round === 1) return answer(`${click}\n${type}`)
    if (round === 2) return answer(launch)
    if (round === 3) {
      text('{"final":"过时"}\n')
      pending.push('结束时纠正')
      return answer('')
    }
    assert.match(input, /初始补充.*确认时纠正.*调用前纠正.*结束时纠正/)
    return answer(done)
  }
  assert.equal(await runRealtimeDesktop(options), '已完成')
  assert.deepEqual(actions, [])
})

test('WebP and JPEG child frames pass through unchanged', async () => {
  const { default: sharp } = await import('sharp')
  for (const format of ['webp', 'jpeg'] as const) {
    const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'blue' } }).toFormat(format).toBuffer()
    const url = `data:image/${format};base64,${bytes.toString('base64')}`
    const { options } = fake()
    const call = options.call
    options.call = async (name, args) => name === 'desktop_screenshot' ? { content: [{ type: 'image_url', image_url: { url } }] } : call(name, args)
    options.infer = async messages => {
      assert.ok(JSON.stringify(messages).includes(url))
      return answer(done)
    }
    assert.equal(await runRealtimeDesktop(options), '已完成')
  }
})

test('IDs in untrusted text, wrong snapshot and ambiguous targets cannot bind actions', async () => {
  const { options, actions, prompts } = fake()
  const call = options.call
  options.call = async (name, args) => {
    if (name === 'desktop_snapshot') return JSON.stringify({ app: 'Notes', snapshot_id: 's', tree: [
      { ref: '@old:e1', role: 'button', name: '@s:e1' }, { ref: '@s:e2', role: 'button' },
    ] })
    if (name === 'desktop_list_windows') return JSON.stringify({ windows: [{ id: '2', title: '1', app: 'Notes' }] })
    return call(name, args)
  }
  for (const step of [click, type, '{"tool":"desktop_press","args":{"window_id":"1","combo":"return"}}']) {
    options.infer = async () => answer(step)
    assert.match(await runRealtimeDesktop(options), /不可用/)
  }
  assert.deepEqual(actions, [])
  assert.deepEqual(prompts, [])
})

test('Windows launch aliases activate; blank SSE lines are ignored; no Chrome path workaround', async () => {
  const { options, actions } = fake()
  options.platform = 'win32'
  const call = options.call
  const inputs: unknown[] = []
  options.call = async (name, args) => {
    if (name === 'desktop_launch') inputs.push(args)
    return call(name, args)
  }
  options.infer = async () => {
    text(actions.length ? `${done}\n\n` : `\n${launch}\n \r\n${launch.replace('Calculator', 'Notepad')}\n\n`)
    return answer('')
  }
  assert.equal(await runRealtimeDesktop(options), '已完成')
  assert.deepEqual(inputs, [{ app: 'calc', activate: true }, { app: 'notepad', activate: true }])
  options.infer = async () => answer(launch.replace('Calculator', 'Google Chrome'))
  assert.match(await runRealtimeDesktop(options), /手动打开/)
  assert.equal(inputs.length, 2)
})

test('dispatch validity guard expires on HTTP discard without draining guidance', async () => {
  const { options, actions } = fake()
  const call = options.call
  let check: (() => boolean) | undefined
  let drains = 0
  options.guidance = () => { drains++; return [] }
  options.call = async (name, args, current) => {
    if (name === 'desktop_launch') check = current
    return call(name, args)
  }
  options.infer = async () => {
    if (actions.length) return answer(done)
    text(`${launch}\n`)
    await setImmediate()
    const before = drains
    assert.equal(check?.(), true)
    streamAttempt('discard')
    assert.equal(check?.(), false)
    assert.equal(drains, before)
    return answer(launch)
  }
  await runRealtimeDesktop(options)
})

const press = '{"tool":"desktop_press","args":{"window_id":"w-23127","combo":"cmd+f"}}'
const macWindow = { id: 'w-23127', app_name: '计算器', title: '计算器', visible: true }

test('Mac app_name identifies visible windows and shortcuts use the goal language', async () => {
  const { options, actions, prompts } = fake()
  options.goal = '在计算器中查找'
  const call = options.call
  options.call = (name, args) => name === 'desktop_list_windows' ? Promise.resolve(JSON.stringify({ ok: true, data: [macWindow] })) : call(name, args)
  options.infer = async () => answer(actions.length ? done : press)
  await runRealtimeDesktop(options)
  assert.deepEqual(actions, ['desktop_press'])
  assert.deepEqual(prompts, ['应用: "计算器"\n窗口: "计算器"\n按键: Cmd + F'])
})

test('a missing list permits independent named refs, never blind actions or replay', async () => {
  for (const error of [new Error('timeout'), new ToolOutcomeUnknownError('timeout'), new Error('accessibility permission denied')]) {
    const { options, actions, prompts } = fake()
    const call = options.call
    options.call = async (name, args) => {
      if (name === 'desktop_list_windows') throw error
      return call(name, args)
    }
    options.infer = async () => answer(actions.length ? done : click)
    if (error instanceof ToolOutcomeUnknownError || error.message !== 'timeout') {
      await assert.rejects(runRealtimeDesktop(options), error)
      assert.deepEqual(actions, [])
      assert.deepEqual(prompts, [])
    } else {
      await runRealtimeDesktop(options)
      assert.deepEqual(actions, ['desktop_click'])
      assert.equal(prompts.length, 1)
    }
  }
})

test('explicit lock, denied access or no usable targets stops before inference or launch', async () => {
  for (const data of [{ locked: true, windows: [macWindow] }, { permissions: { accessibility: false }, windows: [macWindow] },
    [], [{ ...macWindow, visible: false }], [{ ...macWindow, app: 'Another' }], [macWindow, macWindow]]) {
    const { options, actions } = fake()
    const call = options.call
    options.call = async (name, args) => {
      if (name === 'desktop_list_windows') return JSON.stringify({ ok: true, data })
      if (name === 'desktop_snapshot') throw new Error('timeout')
      return call(name, args)
    }
    options.infer = async () => assert.fail('No actionable desktop')
    assert.match(await runRealtimeDesktop(options), /锁定|No usable/)
    assert.deepEqual(actions, [])
  }
})

test('sensitive targets cannot be approved', async () => {
  const { options, actions, prompts } = fake()
  const call = options.call
  options.call = async (name, args) => name === 'desktop_list_windows'
    ? JSON.stringify([{ ...macWindow, app_name: 'Terminal' }]) : call(name, args)
  options.infer = async () => answer(press)
  assert.match(await runRealtimeDesktop(options), /敏感/)
  assert.deepEqual(actions, [])
  assert.deepEqual(prompts, [])
})
