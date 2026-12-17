import assert from 'node:assert/strict'
import test from 'node:test'
import { startSessionSoundMonitor, type SessionCompletion } from './session-sound-monitor.ts'
import type { LiveClient, LiveObserver } from './live-client.ts'
import { createProjectLiveState } from './project-live-state.ts'
import type { NotificationSound } from './notification-sounds.ts'

const settle = () => new Promise(resolve => setTimeout(resolve, 20))

test('app monitor isolates Projects, confirms human yield recipients, ignores replay, and cleans up subscriptions', async t => {
  const observers = new Map<string, LiveObserver>()
  const botIds = ['qq:group:one', 'discord:room', 'telegram:chat', 'custom-bot:room', 'bot:a:instance:discord:room']
  const stages: Record<string, string> = { a: 'idle', b: 'idle' }
  const questionIds: Record<string, string> = { a: 'a1', b: 'b1' }
  let botStage = 'idle'
  let subStage = 'idle'
  let parent = false
  let invalid = false
  let liveReady = true
  const emitted: NotificationSound[] = []
  const completions: SessionCompletion[] = []
  let error = ''
  let slowAsk: Promise<void> | undefined
  const request: typeof fetch = async input => {
    const path = new URL(String(input)).pathname
    if (path === '/api/projects') return Response.json({ projects: ['a', 'b'].map(id => ({ id, name: id, createdAt: '' })) })
    const id = path.split('/')[2]!
    if (path.endsWith('/summary')) return Response.json({ sessions: [
      { sessionId: 'web:root', mode: 'session', name: 'Review release' },
      { sessionId: 'sub:session', mode: 'session', parentSessionId: 'web:root', name: 'Delegated work' },
      { sessionId: 'sub:task', mode: 'task', parentSessionId: 'web:root', name: 'Internal check' },
      { sessionId: 'sub:call', mode: 'call', parentSessionId: 'web:root' },
      { sessionId: 'web:child', mode: 'session', parentSessionId: 'web:root' },
      { sessionId: 'web:chat-delegated', mode: 'session', parentSessionId: null, createdBySessionId: 'web:root' },
      { sessionId: 'cron:job', mode: 'session' },
      ...botIds.filter(sessionId => id === 'a' || !sessionId.startsWith('bot:')).map(sessionId => ({ sessionId, mode: 'session' })),
    ], nodes: [] })
    if (path.endsWith('/stages')) return Response.json(invalid ? { activity: { 'web:root': { stage: 123 } } } : { activity: { 'web:root': { stage: stages[id] }, 'sub:session': { stage: subStage }, ...Object.fromEntries(botIds.map(id => [id, { stage: botStage }])) } })
    if (path.endsWith('/ask')) {
      assert.ok(path.includes('/web%3Aroot/'), 'Bot questions must not be fetched')
      if (slowAsk) await slowAsk
      return Response.json({ request: {
        kind: 'input', id: questionIds[id], sessionId: 'web:root', question: 'Continue?', origin: { physicalId: 'web:root' },
        recipient: { kind: parent ? 'parent' : 'user', sessionId: parent ? 'web:owner' : 'web:root' },
        createdAt: new Date().toISOString(), deadline: null,
      } })
    }
    throw new Error(`Unexpected ${path}`)
  }
  const live: Pick<LiveClient, 'subscribe' | 'isLive'> = {
    isLive: () => liveReady, subscribe(topic, observer) {
      const key = topic.kind === 'projects' ? 'catalog' : topic.projectId
      observers.set(key, observer)
      queueMicrotask(() => observer.reset('subscription'))
      return { ready: async () => {}, close: () => { observers.delete(key) } }
    },
  }
  const state = createProjectLiveState({ client: () => live }, { request, delayMs: 0 })
  t.after(() => state.dispose())
  const stop = startSessionSoundMonitor({
    base: 'http://fixture', request, state, live,
    notify: kind => emitted.push(kind), error: message => { error = message },
    completed: completion => { completions.push(completion) },
  })
  t.after(stop)
  const update = async (project: string, stage: string) => {
    stages[project] = stage
    observers.get(project)!.event({ type: 'event', cursor: 'epoch:1', topic: { kind: 'sessions', projectId: project }, payload: { event: 'invalidate' } })
    await settle()
  }
  await settle()
  assert.equal(observers.size, 3)
  assert.deepEqual(emitted, [])
  for (const stage of ['llm', 'idle', 'waiting', 'idle']) {
    botStage = stage
    await update('a', 'idle')
  }
  for (const sessionId of botIds) {
    observers.get('a')!.event({ type: 'event', cursor: 'epoch:bot', topic: { kind: 'sessions', projectId: 'a' },
      payload: { event: 'invalidate', sessionId, completedTurnId: 'bot-turn', finalReply: true } })
  }
  await settle()
  assert.deepEqual(emitted, [], 'Bot work, yields and completion events never play app sounds')
  assert.deepEqual(completions, [], 'Bot completions never request system notifications')
  await update('a', 'llm')
  await update('a', 'idle')
  assert.deepEqual(emitted, [], 'Returning to idle without a final reply is silent')
  const slow = Promise.withResolvers<void>()
  slowAsk = slow.promise
  await update('b', 'waiting')
  await update('b', 'waiting')
  slow.resolve()
  slowAsk = undefined
  await settle()
  assert.deepEqual(emitted, ['yield'])
  questionIds.b = 'b2'
  await update('b', 'waiting')
  assert.deepEqual(emitted, ['yield', 'yield'])
  parent = true
  await update('a', 'waiting')
  assert.equal(emitted.length, 2)
  assert.deepEqual(completions, [], 'Idle/yield transitions alone do not claim successful completion')
  parent = false
  questionIds.b = 'b3'
  observers.get('b')!.reset('epoch')
  await settle()
  await update('b', 'waiting')
  assert.equal(emitted.length, 2, 'A reconnect seeds existing questions silently')
  invalid = true
  await update('a', 'idle')
  assert.match(error, /notifications are unavailable/)
  observers.get('a')!.event({ type: 'event', cursor: 'epoch:fail', topic: { kind: 'sessions', projectId: 'a' },
    payload: { event: 'invalidate', sessionId: 'web:root', completedTurnId: 'with-broken-activity', finalReply: true } })
  await settle()
  assert.equal(emitted.pop(), 'reply', 'A live final reply is independent of activity state')
  invalid = false
  await update('a', 'idle')
  assert.equal(error, '')
  assert.equal(emitted.length, 2)
  const finish = async (turnId: string, sessionId = 'web:root', finalReply: unknown = true) => {
    observers.get('a')!.event({ type: 'event', cursor: 'epoch:2', topic: { kind: 'sessions', projectId: 'a' },
      payload: { event: 'invalidate', sessionId, completedTurnId: turnId, finalReply } })
    await settle()
  }
  await finish('fast-turn')
  assert.deepEqual(emitted, ['yield', 'yield', 'reply'], 'A reply between stage snapshots still plays')
  assert.deepEqual(completions, [{
    projectId: 'a', projectName: 'a', sessionId: 'web:root', name: 'Review release', turnId: 'fast-turn',
  }])
  await finish('fast-turn')
  liveReady = false
  await finish('replayed-turn')
  liveReady = true
  await update('a', 'idle')
  assert.equal(emitted.length, 3, 'Duplicate and replayed turns never sound')
  assert.equal(completions.length, 1)
  await finish('silent-turn', 'web:root', false)
  await finish('bad-marker', 'web:root', 'true')
  assert.equal(emitted.length, 3, 'A completed turn without an accepted reply stays silent')
  assert.equal(completions.length, 3, 'System toasts remain independent of reply sounds')
  subStage = 'llm'
  await update('a', 'llm')
  subStage = 'idle'
  await update('a', 'idle')
  for (const id of ['sub:task', 'sub:call', 'sub:session', 'web:child', 'web:chat-delegated', 'cron:job', ...botIds]) {
    await finish('internal-turn', id)
  }
  assert.equal(emitted.length, 3, 'Delegated work, calls, bot messages and automation never play reply cues')
  await update('a', 'llm')
  await finish('new-turn')
  assert.equal(emitted.length, 4, 'The accepted reply does not have to wait for idle')
  await update('a', 'idle')
  await finish('fast-turn')
  assert.equal(emitted.length, 4, 'Later idle and out-of-order duplicates do not ring again')
  stop()
  assert.equal(observers.size, 0)
})

test('a live final reply can arrive before the initial directory, but historical replies are silent', async t => {
  const summary = Promise.withResolvers<Response>()
  const subscribed = Promise.withResolvers<LiveObserver>()
  const request: typeof fetch = async input => {
    const path = new URL(String(input)).pathname
    if (path === '/api/projects') return Response.json({ projects: [{ id: 'a', name: 'A', createdAt: '' }] })
    if (path.endsWith('/summary')) return summary.promise
    if (path.endsWith('/stages')) return Response.json({ activity: {} })
    throw new Error(`Unexpected ${path}`)
  }
  const state = createProjectLiveState({ client: () => ({
    subscribe(topic, observer) {
      if (topic.kind === 'sessions') subscribed.resolve(observer)
      return { ready: async () => {}, close() {} }
    },
  }) }, { request, delayMs: 0 })
  t.after(() => state.dispose())
  const emitted: NotificationSound[] = []
  const stop = startSessionSoundMonitor({ base: 'http://fixture', state, live: { isLive: () => true },
    notify: kind => emitted.push(kind), error: message => assert.equal(message, '') })
  t.after(stop)
  const observer = await subscribed.promise
  for (const sessionId of ['web:chat-new', 'web:chat-worker']) {
    observer.event({ type: 'event', cursor: 'epoch:1', topic: { kind: 'sessions', projectId: 'a' },
      payload: { event: 'invalidate', sessionId, completedTurnId: 'turn', finalReply: true } })
  }
  assert.deepEqual(emitted, [])
  summary.resolve(Response.json({ sessions: [
    { sessionId: 'web:chat-new', mode: 'session' },
    { sessionId: 'web:chat-worker', mode: 'session', createdBySessionId: 'web:chat-new' },
    { sessionId: 'web:chat-history', mode: 'session', finalReplyTimes: ['2026-01-01T00:00:00Z'] },
  ] }))
  await settle()
  assert.deepEqual(emitted, ['reply'])
})

test('disposing the monitor aborts its catalog request before it can monitor projects', async () => {
  let signal: AbortSignal | null | undefined
  let finish!: (response: Response) => void
  let subscriptions = 0
  const state = createProjectLiveState({ client: () => ({
    subscribe(topic) {
      assert.equal(topic.kind, 'projects')
      subscriptions++
      return { ready: async () => {}, close() { subscriptions-- } }
    },
  }) }, {
    request: async (_input, init) => { signal = init?.signal; return new Promise(resolve => { finish = resolve }) },
    delayMs: 0,
  })
  const stop = startSessionSoundMonitor({
    base: 'http://fixture', state, live: {}, notify: () => assert.fail('No sound after disposal'), error() {},
  })
  await settle()
  stop()
  assert.equal(signal?.aborted, true)
  finish(Response.json({ projects: [{ id: 'a', name: 'A', createdAt: '' }] }))
  await settle()
  assert.equal(subscriptions, 0)
  state.dispose()
})
