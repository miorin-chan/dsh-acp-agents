import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { act, createElement as h } from 'react'
import { loadClientBundle } from '../fixtures/ui-primitives-stub.mts'

const { plugin } = await loadClientBundle(new URL('../client.js', import.meta.url).href, createRequire(import.meta.url))
const { window } = new JSDOM('<body></body>', { url: 'https://test.invalid/', pretendToBeVisual: true })
const { document, localStorage } = window
Object.assign(globalThis, { window, document, localStorage, getComputedStyle: window.getComputedStyle, IS_REACT_ACT_ENVIRONMENT: true })
window.ResizeObserver = class { observe() {} disconnect() {} }
window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
window.HTMLDialogElement.prototype.close = function () { this.open = false }
const { createRoot } = await import('react-dom/client')

function mountClient(t, initialState, opts = {}) {
  document.body.innerHTML = '<div id="root"></div>'
  const root = createRoot(document.querySelector('#root'))
  const slots = new Map()
  const iconSlots = new Map()
  const composerRegs = new Map()
  const contextMenuRegs = new Map()
  const openedMenus = []
  const labels = {}
  const effects = []
  const actions = []
  const panels = []
  const openedSessions = []
  const statusCalls = []
  const sessionListListeners = new Set()
  const publishedInteractions = new Map()
  const sessionInputs = new Map()
  const nativeDraftWrites = []
  let failNextAction = undefined
  let failNextMessage = undefined
  let sessionById = { ...(opts.byId ?? {}) }
  let sessionListPhase = opts.listPhase
  let nativeRefreshCalls = 0
  let seq = 0
  let events
  let currentState = initialState
  const details = {}

  const emitSessionsList = () => {
    for (const listener of [...sessionListListeners]) listener()
  }
  const sessionsService = {
    list: {
      getSnapshot: () => ({ ...sessionListPhase === undefined ? {} : { phase: sessionListPhase }, byId: sessionById }),
      subscribe(listener) {
        sessionListListeners.add(listener)
        return () => { sessionListListeners.delete(listener) }
      },
    },
    handleSessionStatus(sessionId, running) {
      statusCalls.push({ sessionId, running })
      const row = sessionById[sessionId]
      if (!row || row.running === running) return
      sessionById = { ...sessionById, [sessionId]: { ...row, running } }
      emitSessionsList()
    },
    scope(sessionId) {
      return sessionInputs.has(sessionId) ? { sessionId } : undefined
    },
    binding(sessionId) {
      return sessionInputs.has(sessionId) ? { ctx: { sessionId } } : undefined
    },
    async refresh() {
      nativeRefreshCalls += 1
      if (opts.onRefresh) {
        await opts.onRefresh({
          setById: next => {
            sessionById = { ...next }
            emitSessionsList()
          },
        })
      }
    },
  }
  const ensureSessionInput = (sessionId, initialDraft = '') => {
    let record = sessionInputs.get(sessionId)
    if (record) return record
    let draft = initialDraft
    const listeners = new Set()
    record = {
      getDraft: () => draft,
      setDraft(next) {
        nativeDraftWrites.push({ sessionId, text: next })
        if (draft === next) return
        draft = next
        for (const listener of [...listeners]) listener()
      },
      setExternal(next) {
        if (draft === next) return
        draft = next
        for (const listener of [...listeners]) listener()
      },
      useInput(selector) {
        const snap = { draft }
        return selector(snap)
      },
      subscribe(listener) {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      state: { getSnapshot: () => ({ draft }) },
    }
    sessionInputs.set(sessionId, record)
    return record
  }

  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.pathname.endsWith('/state')) return Response.json(currentState)
    if (url.pathname.endsWith('/conversation')) {
      const id = url.searchParams.get('id')
      const conv = details[id] ?? currentState.conversations.find(c => c.id === id)
      return Response.json({ revision: conv.revision, conversation: { configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [], ...conv } })
    }
    if (url.pathname.endsWith('/action')) {
      const body = JSON.parse(init.body)
      actions.push(body)
      if (opts.onAction) {
        const res = await opts.onAction(body)
        if (res !== undefined) return res
      }
      if (failNextAction !== undefined && body.action === failNextAction) {
        const message = failNextMessage
        failNextAction = undefined
        failNextMessage = undefined
        return Response.json(
          message === undefined ? { ok: false, error: 'send failed' } : { ok: false, error: { code: 'session', message } },
          { status: message === undefined ? 500 : 409 },
        )
      }
      if (body.action === 'create') {
        const createdId = 'session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
        const conv = {
          id: createdId,
          title: body.initialPrompt,
          profileId: body.profileId,
          profileLabel: 'Codex',
          cwd: body.cwd,
          status: 'running',
          live: true,
          hasSession: true,
          pendingPermission: false,
          pendingQuestion: false,
          cancelling: false,
          updatedAt: Date.now(),
          revision: 1,
          createdAt: Date.now(),
          configOptions: [],
          pendingPermissionRequests: [],
          pendingQuestionRequests: [],
        }
        details[createdId] = conv
        currentState = { ...currentState, revision: currentState.revision + 1, conversations: [conv, ...currentState.conversations] }
        return Response.json({ ok: true, id: createdId })
      }
      if (body.action === 'release') {
        currentState = {
          ...currentState,
          revision: currentState.revision + 1,
          conversations: currentState.conversations.map(c => c.id === body.id ? { ...c, released: true, status: 'released' } : c),
        }
        return Response.json({ ok: true })
      }
      return Response.json({ ok: true })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  })

  globalThis.EventSource = class extends EventTarget {
    constructor() { super(); events = this }
    close() { this.closed = true }
  }

  const contextMenusService = {
    register(contribution) {
      const key = `${contribution.target}/${contribution.id}`
      assert.equal(contextMenuRegs.has(key), false, `duplicate menu contribution ${key}`)
      contextMenuRegs.set(key, contribution)
      return () => { contextMenuRegs.delete(key) }
    },
    open(target, point) {
      openedMenus.push({ target, point })
    },
    close() {},
  }

  const localeId = opts.locale ?? 'zh'
  const bind = ns => (key, args) => (labels[ns]?.[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => String(args?.[k] ?? ''))
  const scope = {
    locale: {
      bind,
      getLocale: () => ({ active: localeId, locales: [{ id: localeId }] }),
      register(ns, locales) { labels[ns] = locales[localeId]; return () => {} },
    },
    slots: {
      inject: (_, install) => install(),
      register(meta, component) {
        if (meta.name === 'conversation.composer') {
          const token = ++seq
          composerRegs.set(token, { priority: meta.priority ?? 0, select: meta.select, component })
          return () => { composerRegs.delete(token) }
        }
        if (meta.name === 'contextMenu.icon') {
          iconSlots.set(meta.key, component)
          return () => { iconSlots.delete(meta.key) }
        }
        slots.set(meta.name, { meta, component })
        return () => { slots.delete(meta.name) }
      },
    },
    layout: { selectPanel: id => panels.push(id) },
    serial: opts.serial ?? (async () => undefined),
    get(name) {
      if (name === 'remote:speech' || name === 'remote.speech') return opts.speech
      if (name === 'contextMenus') return contextMenusService
      if (name === 'uiWorkspace') return { openSession: id => openedSessions.push(id) }
      if (name === 'sessions') return sessionsService
      if (name === 'conversation') {
        return {
          input: {
            for(actx) {
              return sessionInputs.get(actx.sessionId)
            },
          },
        }
      }
      if (name === 'uiSession') {
        return {
          registerPendingInteraction() {
            return interaction => {
              assert.equal(publishedInteractions.has(interaction.key), false, `duplicate key ${interaction.key}`)
              publishedInteractions.set(interaction.key, interaction)
              return () => { publishedInteractions.delete(interaction.key) }
            }
          },
        }
      }
      return undefined
    },
    effect: install => effects.push(install()),
    inject([name], callback) {
      if (name === 'layout' || name === 'contextMenus' || ((name === 'remote:speech' || name === 'remote.speech') && opts.speech)) callback(scope)
    },
  }

  t.after(async () => {
    await act(async () => root.unmount())
    for (const stop of effects.reverse()) stop()
    localStorage.clear()
    delete globalThis.EventSource
  })

  const renderComposer = sessionId => {
    for (const reg of composerRegs.values()) {
      const matched = reg.select({ sessionId })
      if (matched !== null) {
        const input = sessionInputs.get(sessionId)
        return h(reg.component, { matched, useInput: input?.useInput, renderFactorySlot: opts.renderFactorySlot })
      }
    }
    return null
  }

  const renderHeader = sessionId => {
    const entry = slots.get('conversation.session.header.actions')
    return entry ? h(entry.component, { sessionId }) : null
  }

  const renderWake = source => {
    const entry = slots.get('conversation.chat.user.before')
    if (!entry) return null
    const matched = entry.meta.select({ source })
    return matched !== null ? h(entry.component, { matched }) : null
  }

  const renderHero = () => {
    const entry = slots.get('main')
    return entry ? h(entry.component, { t: bind('acpSessions'), renderFactorySlot: opts.renderFactorySlot }) : null
  }

  const renderOverlay = () => {
    const entry = slots.get('shell.overlay')
    return entry ? h(entry.component, { t: bind('acpSessions') }) : null
  }

  const resolveMenu = (target, value) => {
    const signal = new AbortController().signal
    return [...contextMenuRegs.values()]
      .filter(entry => entry.target === target)
      .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
      .flatMap(entry => entry.resolve(value, signal))
  }

  const runMenuAction = async (target, value, actionId) => {
    const action = resolveMenu(target, value).find(item => item.id === actionId)
    assert.ok(action, `expected menu action "${actionId}" on target "${target}"`)
    assert.notEqual(action.disabled, true, `expected menu action "${actionId}" to be enabled`)
    await act(async () => { await action.run?.() })
  }

  return {
    root,
    scope,
    slots,
    iconSlots,
    composerRegs,
    contextMenuRegs,
    openedMenus,
    actions,
    panels,
    openedSessions,
    statusCalls,
    publishedInteractions,
    nativeDraftWrites,
    ensureSessionInput,
    failNextAction: (action, message) => { failNextAction = action; failNextMessage = message },
    nativeRefreshCalls: () => nativeRefreshCalls,
    getSessionRow: id => sessionById[id],
    setSessionListPhase: next => act(async () => {
      sessionListPhase = next
      emitSessionsList()
    }),
    setSessionById: next => act(async () => {
      sessionById = { ...next }
      emitSessionsList()
    }),
    effects,
    details,
    events: () => events,
    setState: next => { currentState = next },
    renderComposer,
    renderHeader,
    renderWake,
    renderHero,
    renderOverlay,
    resolveMenu,
    runMenuAction,
    pushState: next => act(async () => {
      currentState = next
      events.dispatchEvent(new MessageEvent('state', { data: JSON.stringify(next) }))
    }),
  }
}

const voiceSession = 'session-10101010-1010-4010-8010-101010101010'
const otherSession = 'session-20202020-2020-4020-8020-202020202020'

async function openComposer(t, opts, hero = false) {
  const f = mountClient(t, {
    revision: 1, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }], processes: [],
    conversations: [voiceSession, otherSession].map(id => ({
      id, title: 'ACP', cwd: '/work', workspaceId: 'ws', profileId: 'codex', profileLabel: 'Codex',
      status: 'idle', live: true, hasSession: true, pendingPermission: false, cancelling: false, updatedAt: 1, revision: 1,
    })),
  }, opts)
  await act(async () => { plugin.apply(f.scope) })
  await act(async () => { f.root.render(hero ? f.renderHero() : f.renderComposer(voiceSession)) })
  return f
}

const textarea = () => document.querySelector('textarea')
const inputDraft = text => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(textarea(), text)
  textarea().dispatchEvent(new window.Event('input', { bubbles: true }))
})
const voiceButton = action => document.querySelector(`[data-voice-action="${action}"]`)
const clickVoice = action => act(async () => { voiceButton(action).click() })

function mockSpeech(t, transcribe) {
  const node = { connect() {}, disconnect() {} }
  const globals = {
    MediaRecorder: class extends EventTarget {
      start() { this.state = 'recording' }
      stop() {
        this.state = 'inactive'
        this.dispatchEvent(Object.assign(new Event('dataavailable'), { data: new Blob(['voice']) }))
        this.dispatchEvent(new Event('stop'))
      }
    },
    AudioContext: class {
      async resume() {}
      async close() {}
      createAnalyser() { return { ...node } }
      createMediaStreamSource() { return node }
      createGain() { return { ...node, gain: {} } }
      async decodeAudioData() { return { duration: 1, length: 1 } }
    },
    OfflineAudioContext: class {
      createBufferSource() { return { ...node, start() {} } }
      async startRendering() { return { getChannelData: () => new Float32Array([0.5]) } }
    },
  }
  Object.assign(globalThis, globals)
  navigator.mediaDevices = { getUserMedia: async () => ({ getTracks: () => [], getAudioTracks: () => [] }) }
  t.after(() => {
    delete navigator.mediaDevices
    for (const key of Object.keys(globals)) delete globalThis[key]
  })
  return {
    catalog: async () => ({ ok: true, value: {
      providers: [{ id: 'asr', preparation: { phase: 'ready' } }], selection: { providerId: 'asr', language: 'auto' },
    } }),
    transcribe,
  }
}

test('glossary review works without speech, guarding composition, stale text and session switches', async t => {
  let review
  const f = await openComposer(t, { renderFactorySlot(name, props) {
    if (name === 'dsh-draft-glossary.review') review = props
    return null
  } })
  assert.equal(voiceButton('start'), null)
  await inputDraft('github')
  const first = review
  assert.equal(first.workspaceId, 'ws')
  assert.equal(first.text, 'github')
  const composition = type => textarea().dispatchEvent(new window.CompositionEvent(type, { bubbles: true }))
  composition('compositionstart')
  assert.equal(first.replace('github', 'GitHub'), false)
  composition('compositionend')
  await act(async () => { assert.equal(first.replace('github', 'GitHub'), true) })
  assert.equal(textarea().value, 'GitHub')
  assert.equal(first.replace('github', 'stale'), false)
  await act(async () => { f.root.render(f.renderComposer(otherSession)) })
  await inputDraft('github')
  assert.equal(first.read(), undefined)
  assert.equal(first.replace('github', 'stale'), false)
  assert.equal(textarea().value, 'github')
})

test('Hero dictation reviews conflicting edits at the current selection and refines only once', async t => {
  const calls = []
  const result = Promise.withResolvers()
  const f = await openComposer(t, {
    speech: mockSpeech(t, () => result.promise),
    serial: async (event, sessionId) => {
      if (event === 'miorin/dictation-refine/post-process') return undefined
      assert.equal(event, 'miorin/dictation-refine/plan')
      assert.equal(sessionId, '')
      return { model: 'Model', automatic: true, termsEnabled: true, async refine(text, signal, trigger) {
        calls.push([text, trigger])
        return { status: 'polished', text: 'please keep it', termCount: 1 }
      } }
    },
  }, true)
  await inputDraft('old')
  await clickVoice('start')
  assert.equal(document.querySelector('.acp-send').disabled, true)
  await clickVoice('stop')
  await inputDraft('before old after')
  await act(async () => { result.resolve({ ok: true, value: { text: 'keep it' } }) })
  assert.equal(textarea().value, 'before old after')
  assert.equal(document.querySelector('.acp-send').disabled, true)
  textarea().setSelectionRange(7, 10)
  await clickVoice('insert')
  assert.equal(textarea().value, 'before please keep it after')
  assert.equal(textarea().selectionStart, 21)
  await inputDraft('first before please keep it after')
  assert.equal(voiceButton('undo'), null)
  await clickVoice('compare')
  assert.equal(document.querySelector('[data-voice-review]').textContent, textarea().value)
  await clickVoice('undo')
  assert.equal(textarea().value, 'first before keep it after')
  await clickVoice('redo')
  assert.deepEqual(calls, [['keep it', 'auto']])
  await inputDraft('first before manually edited after')
  assert.equal(voiceButton('undo'), null)
  assert.deepEqual(f.actions, [])
})

test('session switch and submit both discard late refinement without changing the destination', async t => {
  const requests = []
  const f = await openComposer(t, {
    speech: mockSpeech(t, async () => ({ ok: true, value: { text: 'only this draft' } })),
    serial: async (event, sessionId, signal, workspaceId) => {
      if (event === 'miorin/dictation-refine/post-process') return undefined
      return { model: 'Model', refine() {
        const pending = Promise.withResolvers()
        requests.push({ sessionId, workspaceId, signal, ...pending })
        return pending.promise
      } }
    },
  })
  for (const id of [voiceSession, otherSession]) {
    await clickVoice('start')
    await clickVoice('stop')
    assert.equal(textarea().value, 'only this draft')
    await clickVoice('refine')
    const request = requests.at(-1)
    assert.equal(request.sessionId, id)
    assert.equal(request.workspaceId, 'ws')
    await act(async () => {
      if (id === voiceSession) f.root.render(f.renderComposer(otherSession))
      else document.querySelector('.acp-send').click()
    })
    assert.equal(request.signal.aborted, true)
    await act(async () => { request.resolve({ status: 'polished', text: 'late result' }) })
    assert.equal(textarea().value, '')
    assert.equal(voiceButton('undo'), null)
  }
  assert.equal(f.actions.length, 1)
  assert.equal(f.actions[0].id, otherSession)
})

test('AcpHeroPage creates a native session and immediately opens main.conversation', async t => {
  const createdId = 'session-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const f = mountClient(t, {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [],
    processes: [],
  }, {
    // Pre-populate so openNativeSession skips its missing-row fallback; create() itself must not refresh.
    byId: { [createdId]: { running: false } },
  })

  await act(async () => {
    plugin.apply(f.scope)
    f.root.render(f.renderHero())
  })
  const textarea = document.querySelector('textarea')
  assert.ok(textarea)
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(textarea, 'Start native ACP')
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await act(async () => {
    document.querySelector('.acp-send').click()
  })

  assert.equal(f.actions[0].action, 'create')
  assert.equal(f.actions[0].initialPrompt, 'Start native ACP')
  assert.equal(f.nativeRefreshCalls(), 0)
  assert.equal(f.getSessionRow(createdId).running, true)
  assert.deepEqual(f.openedSessions, [createdId])
  assert.deepEqual(f.panels, [null])
})

test('attachNativeTakeover dynamically mounts composer overlay, plan dock, wake banner, and unregisters on release', async t => {
  const id = 'session-11111111-1111-4111-8111-111111111111'
  const conv = {
    id,
    title: 'Active ACP',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/work',
    status: 'idle',
    live: true,
    hasSession: true,
    pendingPermission: false,
    cancelling: false,
    updatedAt: 10,
    revision: 1,
  }
  const f = mountClient(t, {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [conv],
    processes: [],
  })
  f.details[id] = {
    ...conv,
    createdAt: 1,
    configOptions: [],
    pendingPermissionRequests: [],
    pendingQuestionRequests: [],
    plan: {
      updatedAt: 5,
      entries: [{ content: 'Fix date bug', status: 'in_progress' }],
    },
  }

  const rerender = () => f.root.render(h('div', {},
    f.renderHeader(id),
    f.renderWake({ kind: 'user', acpWake: { source: 'ci-bot', summary: 'CI finished' } }),
    f.renderComposer(id),
    f.renderOverlay(),
  ))

  await act(async () => {
    plugin.apply(f.scope)
    rerender()
  })
  await act(async () => {
    f.events().dispatchEvent(new Event('open'))
    rerender()
  })

  assert.equal(f.slots.has('conversation.hero.options'), false)
  assert.equal(f.slots.get('sidebar.panellist')?.meta.label(), '新 ACP 会话')
  const headerBadge = document.querySelector('[data-acp-header-badge="codex"]')
  assert.equal(headerBadge.textContent, 'ACP · Codex')
  assert.ok(headerBadge.querySelector('[data-primitive="IconAgentPresetOutlineRegular"]'))
  assert.equal(headerBadge.querySelector('[data-primitive="StateDot"]'), null, 'idle header badge stays quiet like AgentPresetLabel')
  assert.equal(document.querySelector('[data-acp-header-menu]'), null)
  assert.match(document.querySelector('[data-acp-wake-banner="ci-bot"]').textContent, /CI finished/)
  assert.ok(document.querySelector(`[data-acp-native-composer="${id}"]`))
  // Settled idle session with zero blockers surfaces the dock takeover action,
  // while unstarted, pending-permission, or queued-prompt states keep it hidden.
  const hasDockRelease = () => document.querySelector(`[data-acp-native-composer="${id}"] [data-acp-release="dock"]`) !== null
  assert.equal(hasDockRelease(), true)
  for (const blocked of [
    { ...conv, hasSession: false, revision: 2 },
    { ...conv, pendingPermission: true, revision: 3 },
  ]) {
    await f.pushState({
      revision: blocked.revision, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
      conversations: [blocked], processes: [],
    })
    await act(async () => { rerender() })
    assert.equal(hasDockRelease(), false)
  }
  await f.pushState({
    revision: 4, defaultCwd: '/work', profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...conv, revision: 4 }], processes: [],
  })
  await act(async () => { rerender() })
  const restoredDockRelease = document.querySelector(`[data-acp-native-composer="${id}"] [data-acp-release="dock"]`)
  assert.ok(restoredDockRelease)
  assert.ok(document.querySelector('.acp-todo-header'))

  // Native contextMenus exposes takeover in both sessionHeader and sidebar session menus;
  // clicking the settled dock button opens the exact same confirmation dialog.
  assert.deepEqual(
    f.resolveMenu('sessionHeader', { sessionId: id }).map(item => item.id),
    ['release', 'disconnect', 'rename', 'delete'],
  )
  assert.deepEqual(
    f.resolveMenu('session', { sessionId: id, displayTitle: 'Active ACP' }).map(item => item.id),
    ['release', 'disconnect'],
  )
  await act(async () => { restoredDockRelease.click() })
  assert.ok(document.querySelector('[data-primitive="Modal"]'))
  assert.ok(document.querySelector('[data-acp-release-confirm]'))
  assert.equal(document.querySelector('[data-acp-release-force]'), null)
  await act(async () => {
    document.querySelector('[data-acp-release-confirm]').click()
  })
  await act(async () => { rerender() })

  assert.equal(f.actions.at(-1).action, 'release')
  assert.equal(f.composerRegs.size, 0)
  assert.equal(document.querySelector(`[data-acp-native-composer="${id}"]`), null)
  assert.ok(document.querySelector('[data-acp-provenance="codex"]'))
  assert.deepEqual(f.resolveMenu('sessionHeader', { sessionId: id }), [])
  assert.deepEqual(f.resolveMenu('session', { sessionId: id, displayTitle: 'Active ACP' }), [])
})

test('release confirmation reports blockers and requires an explicit force while work is pending', async t => {
  const id = 'session-66666666-6666-4666-8666-666666666666'
  const conv = {
    id,
    title: 'Running ACP',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/work',
    status: 'running',
    live: true,
    hasSession: true,
    pendingPermission: false,
    pendingPermissions: [],
    cancelling: false,
    updatedAt: 10,
    revision: 1,
  }
  const f = mountClient(t, {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [conv],
    processes: [],
  })
  f.details[id] = { ...conv, createdAt: 1, configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [] }
  const rerender = () => f.root.render(h('div', {}, f.renderHeader(id), f.renderComposer(id), f.renderOverlay()))
  await act(async () => {
    plugin.apply(f.scope)
    rerender()
  })
  await act(async () => {
    f.events().dispatchEvent(new Event('open'))
    rerender()
  })

  // Running session shows ongoing StateDot on header badge and hides the dock takeover action.
  assert.equal(
    document.querySelector('[data-acp-header-badge="codex"] [data-primitive="StateDot"]')?.getAttribute('data-state'),
    'ongoing',
  )
  assert.equal(document.querySelector(`[data-acp-native-composer="${id}"] [data-acp-release="dock"]`), null)

  // Queue a follow-up while the turn is running.
  const textarea = document.querySelector('textarea')
  assert.ok(textarea)
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(textarea, 'Queued follow-up')
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await act(async () => { document.querySelector('.acp-send').click() })
  await act(async () => { rerender() })

  await f.runMenuAction('sessionHeader', { sessionId: id }, 'release')

  const blockers = document.querySelector('.acp-release-blockers')
  assert.ok(blockers)
  assert.match(blockers.textContent, /当前回合尚未结束/)
  assert.match(blockers.textContent, /仍有待发送的追问/)
  assert.equal(document.querySelector('[data-acp-release-confirm]'), null)
  const force = document.querySelector('[data-acp-release-force]')
  assert.ok(force)

  await act(async () => { force.click() })
  assert.deepEqual(f.actions, [{ action: 'release', id, force: true }])
})

test('header badge tooltip matches composer runtime wording while native contextMenus offers disconnect', async t => {
  const id = 'session-22222222-2222-4222-8222-222222222222'
  const conv = {
    id,
    title: 'Idle ACP',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/work',
    status: 'idle',
    live: true,
    hasSession: true,
    pendingPermission: false,
    cancelling: false,
    updatedAt: 10,
    revision: 1,
  }
  const f = mountClient(t, {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [conv],
    processes: [{ id: 'proc-1', conversationId: id, profileId: 'codex', profileLabel: 'Codex', cwd: '/work', startedAt: 1, status: 'idle' }],
  })
  f.details[id] = { ...conv, createdAt: 1, configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [] }

  const rerender = () => f.root.render(h('div', {}, f.renderHeader(id), f.renderComposer(id), f.renderOverlay()))
  await act(async () => {
    plugin.apply(f.scope)
    rerender()
  })
  await act(async () => {
    f.events().dispatchEvent(new Event('open'))
    rerender()
  })

  const dock = document.querySelector('[data-acp-runtime]')
  assert.equal(dock.getAttribute('data-acp-runtime'), 'live')
  const badge = document.querySelector('[data-acp-header-badge="codex"]')
  const tooltip = badge?.closest('[data-primitive="Tooltip"]')
  assert.equal(badge?.getAttribute('data-acp-runtime-summary'), dock.textContent)
  assert.equal(tooltip?.getAttribute('data-tooltip-label'), `/work · ${dock.textContent}`)
  assert.notEqual(badge?.getAttribute('data-acp-runtime-summary'), '空闲保活')
  assert.ok(f.resolveMenu('sessionHeader', { sessionId: id }).some(item => item.id === 'disconnect'))
  assert.ok(f.resolveMenu('acpProcess', { processId: 'proc-1' }).some(item => item.id === 'disconnect'))
})

test('composer mode chip and menu localize known ACP mode values and keep agent names otherwise', async t => {
  const id = 'session-33333333-3333-4333-8333-333333333333'
  const conv = {
    id,
    title: 'Mode ACP',
    profileId: 'antigravity',
    profileLabel: 'Antigravity',
    cwd: '/work',
    status: 'idle',
    live: true,
    hasSession: true,
    pendingPermission: false,
    cancelling: false,
    updatedAt: 10,
    revision: 1,
  }
  const f = mountClient(t, {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'antigravity', label: 'Antigravity' }],
    conversations: [conv],
    processes: [],
  })
  // Value spellings as the verified adapters send them (docs/VERIFICATION.md, 会话模式).
  const mode = {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: 'auto',
    options: [
      { value: 'default', name: 'Default' },
      { value: 'accept-edits', name: 'Accept edits' },
      { value: 'bypassPermissions', name: 'Bypass Permissions' },
      { value: 'agent-full-access', name: 'Agent (full access)' },
      { value: 'auto', name: 'Auto' },
      { value: 'vendor-review', name: 'Vendor review' },
    ],
  }
  // A non-mode option whose value collides with a mode value keeps the agent's name.
  const sandbox = {
    id: 'sandbox',
    name: 'Sandbox',
    type: 'select',
    currentValue: 'default',
    options: [{ value: 'default', name: 'Vendor default' }],
  }
  f.details[id] = { ...conv, createdAt: 1, configOptions: [mode, sandbox], pendingPermissionRequests: [], pendingQuestionRequests: [] }

  const rerender = () => f.root.render(h('div', {}, f.renderComposer(id)))
  await act(async () => {
    plugin.apply(f.scope)
    rerender()
  })
  await act(async () => {
    f.events().dispatchEvent(new Event('open'))
    rerender()
  })

  const trigger = document.querySelector('button.acp-chip-btn[aria-haspopup="menu"]')
  assert.equal(trigger.querySelector('.acp-chip-label').textContent, '自动')
  assert.equal(trigger.getAttribute('aria-label'), '模式: 自动')

  await act(async () => { trigger.click() })
  // Menu ids join option and value with NUL, which CSS selectors cannot match.
  const byAttr = (attr, value) => [...document.querySelectorAll(`[${attr}]`)].find(el => el.getAttribute(attr) === value)
  const item = value => byAttr('data-menu-item', `mode\u0000${value}`).textContent
  assert.equal(item('default'), '默认')
  assert.equal(item('accept-edits'), '自动接受编辑')
  assert.equal(item('bypassPermissions'), '跳过权限确认')
  assert.equal(item('agent-full-access'), '智能体（完全权限）')
  assert.equal(item('vendor-review'), 'Vendor review')

  await act(async () => { byAttr('data-menu-item', 'mode\u0000vendor-review').click() })
  assert.deepEqual(f.actions.at(-1), { action: 'config', id, optionId: 'mode', value: 'vendor-review' })

  await act(async () => { document.querySelector('[aria-label="配置"]').click() })
  const extra = byAttr('data-submenu', 'sandbox\u0000current')
  assert.ok([...extra.children].some(child => child.textContent === 'Sandbox: Vendor default'))
  assert.equal(byAttr('data-menu-item', 'sandbox\u0000default').textContent, 'Vendor default')
})

test('reconciles active ACP running status across sessions.list refreshes and clears it on idle, release, or dispose', async t => {
  const acpId = 'session-44444444-4444-4444-8444-444444444444'
  const otherId = 'session-55555555-5555-4555-8555-555555555555'
  const baseConv = {
    id: acpId,
    title: 'Running ACP',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/work',
    status: 'starting',
    live: false,
    hasSession: true,
    pendingPermission: false,
    cancelling: false,
    updatedAt: 10,
    revision: 1,
  }
  const f = mountClient(t, {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [baseConv],
    processes: [],
  }, {
    byId: {
      [acpId]: { running: false },
      [otherId]: { running: true },
    },
  })

  await act(async () => { plugin.apply(f.scope) })
  await act(async () => { f.events().dispatchEvent(new Event('open')) })
  assert.equal(f.getSessionRow(acpId).running, true)
  assert.equal(f.getSessionRow(otherId).running, true)

  // A host sessions.list refresh overwriting running: false is immediately reconciled back to true.
  await f.setSessionById({ [acpId]: { running: false }, [otherId]: { running: true } })
  assert.equal(f.getSessionRow(acpId).running, true)
  assert.equal(f.getSessionRow(otherId).running, true)

  // Active running turn stays true; transition to idle clears only the ACP row once.
  await f.pushState({
    revision: 2,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, status: 'running', live: true, revision: 2 }],
    processes: [],
  })
  assert.equal(f.getSessionRow(acpId).running, true)

  await f.pushState({
    revision: 3,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, status: 'idle', live: true, revision: 3 }],
    processes: [],
  })
  assert.equal(f.getSessionRow(acpId).running, false)
  assert.equal(f.getSessionRow(otherId).running, true)

  // Error also keeps running false, while a new running turn followed by release clears it back to false.
  await f.pushState({
    revision: 4,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, status: 'running', live: true, revision: 4 }],
    processes: [],
  })
  assert.equal(f.getSessionRow(acpId).running, true)
  await f.pushState({
    revision: 5,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, status: 'released', released: true, live: false, revision: 5 }],
    processes: [],
  })
  assert.equal(f.getSessionRow(acpId).running, false)

  // Teardown clears an active ACP assertion without touching unrelated running sessions.
  const f2 = mountClient(t, {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, status: 'running', live: true, revision: 1 }],
    processes: [],
  }, {
    byId: {
      [acpId]: { running: false },
      [otherId]: { running: true },
    },
  })
  await act(async () => { plugin.apply(f2.scope) })
  await act(async () => { f2.events().dispatchEvent(new Event('open')) })
  assert.equal(f2.getSessionRow(acpId).running, true)
  for (const stop of f2.effects.splice(0).reverse()) stop()
  assert.equal(f2.getSessionRow(acpId).running, false)
  assert.equal(f2.getSessionRow(otherId).running, true)
})

test('publishes pending ACP approvals to uiSession and elects AcpNativeComposer ahead of priority-0 approval composers', async t => {
  const id = 'session-66666666-6666-4666-8666-666666666666'
  const baseConv = {
    id,
    title: 'Approval ACP',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/work',
    status: 'running',
    live: true,
    hasSession: true,
    pendingPermission: true,
    pendingPermissions: [
      { requestId: 'req-1', title: 'Run shell', at: 1 },
      { requestId: 'req-2', title: 'Write file', at: 2 },
    ],
    cancelling: false,
    updatedAt: 10,
    revision: 1,
  }
  const f = mountClient(t, {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [baseConv],
    processes: [],
  })

  await act(async () => { plugin.apply(f.scope) })
  await act(async () => { f.events().dispatchEvent(new Event('open')) })

  // Ascending chain priority puts AcpNativeComposer (-10) before approval-inbox (0) and native approval (1).
  const acpReg = [...f.composerRegs.values()][0]
  assert.equal(acpReg.priority, -10)
  const competitors = [
    { name: 'approval-inbox', priority: 0, select: owner => (owner.pendingInteraction?.kind === 'approval' ? 'inbox' : null) },
    { name: 'acp', priority: acpReg.priority, select: acpReg.select },
  ].sort((a, b) => a.priority - b.priority)
  const elected = competitors.find(entry => entry.select({ sessionId: id, pendingInteraction: { kind: 'approval' } }) !== null)
  assert.equal(elected.name, 'acp')
  assert.equal(f.slots.get('conversation.chat.user.before').meta.priority, -10)

  // Published approval has kind 'approval' without answerable or PendingApproval prototype.
  const firstKey = `acp-permission:${id}:req-1`
  assert.deepEqual([...f.publishedInteractions.keys()], [firstKey])
  const published = f.publishedInteractions.get(firstKey)
  assert.equal(published.kind, 'approval')
  assert.equal(published.sessionId, id)
  assert.equal('answerable' in published, false)
  assert.equal(Object.getPrototypeOf(published), Object.prototype)

  // Rotating the head requestId replaces the published key cleanly.
  await f.pushState({
    revision: 2,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{
      ...baseConv,
      pendingPermissions: [{ requestId: 'req-2', title: 'Write file', at: 2 }],
      revision: 2,
    }],
    processes: [],
  })
  assert.deepEqual([...f.publishedInteractions.keys()], [`acp-permission:${id}:req-2`])

  // Cancelling withdraws the approval.
  await f.pushState({
    revision: 3,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, cancelling: true, revision: 3 }],
    processes: [],
  })
  assert.equal(f.publishedInteractions.size, 0)

  // Released withdraws an active approval.
  await f.pushState({
    revision: 4,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, cancelling: false, revision: 4 }],
    processes: [],
  })
  assert.equal(f.publishedInteractions.size, 1)
  await f.pushState({
    revision: 5,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, released: true, status: 'released', live: false, revision: 5 }],
    processes: [],
  })
  assert.equal(f.publishedInteractions.size, 0)

  // Settled permission or conversation deletion stays empty, and teardown withdraws live approvals.
  await f.pushState({
    revision: 6,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, pendingPermission: false, pendingPermissions: [], revision: 6 }],
    processes: [],
  })
  assert.equal(f.publishedInteractions.size, 0)
  await f.pushState({
    revision: 7,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, revision: 7 }],
    processes: [],
  })
  assert.equal(f.publishedInteractions.size, 1)
  await f.pushState({
    revision: 8,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [],
    processes: [],
  })
  assert.equal(f.publishedInteractions.size, 0)
  await f.pushState({
    revision: 9,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...baseConv, revision: 9 }],
    processes: [],
  })
  assert.equal(f.publishedInteractions.size, 1)
  for (const stop of f.effects.splice(0).reverse()) stop()
  assert.equal(f.publishedInteractions.size, 0)
})

test('syncs ACP composer drafts bidirectionally with native SessionInput across hydration, send, failure, enqueue, remove, and release', async t => {
  const id = 'session-77777777-7777-4777-8777-777777777777'
  const conv = {
    id,
    title: 'Draft ACP',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/work',
    status: 'idle',
    live: true,
    hasSession: true,
    pendingPermission: false,
    cancelling: false,
    updatedAt: 10,
    revision: 1,
  }
  const f = mountClient(t, {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [conv],
    processes: [],
  })
  f.details[id] = { ...conv, createdAt: 1, configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [] }
  const input = f.ensureSessionInput(id, 'Restored draft')
  const rerender = () => f.root.render(h('div', {}, f.renderHeader(id), f.renderComposer(id), f.renderOverlay()))
  const typeText = async text => {
    const textarea = document.querySelector('textarea')
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(textarea, text)
      textarea.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    await act(async () => { rerender() })
  }

  // Hydration reads the persisted native SessionInput draft without echoing a redundant write back.
  await act(async () => {
    plugin.apply(f.scope)
    rerender()
  })
  await act(async () => {
    f.events().dispatchEvent(new Event('open'))
    rerender()
  })
  assert.equal(document.querySelector('textarea').value, 'Restored draft')
  assert.deepEqual(f.nativeDraftWrites, [])

  // Typing updates native SessionInput directly.
  await typeText('Edited in ACP')
  assert.equal(input.getDraft(), 'Edited in ACP')
  assert.equal(document.querySelector('textarea').value, 'Edited in ACP')

  // Failed send keeps both ACP and native SessionInput drafts intact.
  f.failNextAction('prompt')
  await act(async () => { document.querySelector('.acp-send').click() })
  await act(async () => { rerender() })
  assert.equal(input.getDraft(), 'Edited in ACP')
  assert.equal(document.querySelector('textarea').value, 'Edited in ACP')

  // Successful send clears native SessionInput.
  await act(async () => { document.querySelector('.acp-send').click() })
  await act(async () => { rerender() })
  assert.equal(input.getDraft(), '')
  assert.equal(document.querySelector('textarea').value, '')

  // Running turn enqueue clears native SessionInput.
  await f.pushState({
    revision: 2,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...conv, status: 'running', revision: 2 }],
    processes: [],
  })
  await act(async () => { rerender() })
  await typeText('Follow-up queued')
  assert.equal(input.getDraft(), 'Follow-up queued')
  await act(async () => { document.querySelector('.acp-send').click() })
  await act(async () => { rerender() })
  assert.equal(document.querySelectorAll('.acp-queue-row').length, 1)
  assert.equal(input.getDraft(), '')

  // Unsent draft survives release ("由 DSH 接管") inside native SessionInput;
  // a queued follow-up keeps the dock takeover button hidden until cleared.
  await f.pushState({
    revision: 3,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{ ...conv, status: 'idle', revision: 3 }],
    processes: [],
  })
  await act(async () => { rerender() })
  assert.equal(document.querySelector(`[data-acp-native-composer="${id}"] [data-acp-release="dock"]`) !== null, false)
  await act(async () => { [...document.querySelectorAll('.acp-queue-action')].at(-1).click() })
  await act(async () => { rerender() })
  assert.equal(document.querySelectorAll('.acp-queue-row').length, 0)
  assert.equal(document.querySelector(`[data-acp-native-composer="${id}"] [data-acp-release="dock"]`) !== null, true)
  await typeText('Carry to DSH')
  assert.equal(input.getDraft(), 'Carry to DSH')
  await f.runMenuAction('sessionHeader', { sessionId: id }, 'release')
  await act(async () => { document.querySelector('[data-acp-release-confirm]').click() })
  await act(async () => { rerender() })
  assert.equal(input.getDraft(), 'Carry to DSH')
  assert.equal(document.querySelector(`[data-acp-native-composer="${id}"]`), null)

  // Deleting an unretained conversation clears its persisted localStorage key.
  const orphanId = 'session-88888888-8888-4888-8888-888888888888'
  const orphanConv = { ...conv, id: orphanId, revision: 4 }
  const f2 = mountClient(t, {
    revision: 4,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [orphanConv],
    processes: [],
  })
  f2.details[orphanId] = { ...orphanConv, createdAt: 1, configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [] }
  localStorage.setItem(`dsh.conversation.${orphanId}`, JSON.stringify({ draft: 'stale' }))
  const rerender2 = () => f2.root.render(h('div', {}, f2.renderHeader(orphanId), f2.renderComposer(orphanId), f2.renderOverlay()))
  await act(async () => {
    plugin.apply(f2.scope)
    rerender2()
  })
  await act(async () => {
    f2.events().dispatchEvent(new Event('open'))
    rerender2()
  })
  const orphanTextarea = document.querySelector('textarea')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(orphanTextarea, 'Delete me')
    orphanTextarea.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await f2.runMenuAction('sessionHeader', { sessionId: orphanId }, 'delete')
  const confirmBtn = document.querySelectorAll('[data-primitive="Modal"] .acp-modal-footer button')[1]
  assert.ok(confirmBtn)
  await act(async () => { confirmBtn.click() })
  assert.equal(localStorage.getItem(`dsh.conversation.${orphanId}`), null)
})

test('sidebar global panel uses the localized New ACP Session label while Hero badge stays ACP', async t => {
  const f = mountClient(t, {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [],
    processes: [],
  }, { locale: 'en' })

  await act(async () => {
    plugin.apply(f.scope)
    f.root.render(f.renderHero())
  })

  assert.equal(f.slots.get('sidebar.panellist')?.meta.label(), 'New ACP Session')
  assert.equal(document.querySelector('.acp-hero-badge')?.textContent, 'ACP')
})

test('AcpHeroPage aligns DOM structure with native Hero, syncs contentWidth, and places preload chip in composer toolbar', async t => {
  localStorage.setItem('dsh.conversation.contentWidth', '760')
  const f = mountClient(t, {
    revision: 1,
    defaultCwd: '/work',
    profiles: [
      { id: 'codex', label: 'Codex' },
      { id: 'claude', label: 'Claude Code' },
    ],
    conversations: [],
    processes: [],
  })

  await act(async () => {
    plugin.apply(f.scope)
    f.root.render(f.renderHero())
  })

  // Blank 40px window-drag header + flat Hero stack (no redundant wrapper divs).
  assert.ok(document.querySelector('header.acp-hero-header[data-window-drag]'))
  assert.ok(document.querySelector('.acp-composer-hero-stack > .acp-hero-headline'))
  assert.ok(document.querySelector('.acp-composer-hero-stack > .acp-composer-card.acp-composer-hero'))
  const row = document.querySelector('.acp-composer-hero-stack > .acp-hero-workspace-row')
  assert.ok(row)
  // Workspace picker and ACP profile chip sit side-by-side on the left, mirroring native WorkspaceChip + AgentPresetSeat.
  const workspaceBtn = row.querySelector(':scope > .acp-hero-workspace')
  const agentAnchor = row.querySelector(':scope > .acp-hero-agent-anchor')
  assert.ok(workspaceBtn)
  assert.ok(agentAnchor)
  assert.equal(workspaceBtn.nextElementSibling, agentAnchor)
  assert.ok(agentAnchor.querySelector('[data-acp-hero-profile]'))
  assert.equal(row.querySelector('.acp-hero-options'), null)

  // Before preload, the stage button sits inside the composer left toolbar as a native chip.
  const stageChip = document.querySelector('.acp-composer-hero .acp-composer-tools [data-acp-hero-stage="idle"]')
  assert.ok(stageChip)
  await act(async () => { stageChip.click() })
  assert.equal(f.actions.at(-1)?.action, 'stage')

  // Syncs valid persisted DSH column width onto `.acp-scroll-body` via pure CSS clamp, and rejects invalid/cleared values.
  const scroll = document.querySelector('.acp-scroll-body')
  assert.ok(scroll)
  assert.equal(
    scroll.style.getPropertyValue('--dsh-chat-user-width'),
    'clamp(640px, 760px, max(640px, calc(100cqw - 176px)))',
  )

  for (const invalid of ['', '   ', '0', '-50', 'NaN', 'Infinity', 'abc']) {
    localStorage.setItem('dsh.conversation.contentWidth', invalid)
    await act(async () => {
      window.dispatchEvent(new window.StorageEvent('storage', { key: 'dsh.conversation.contentWidth' }))
    })
    assert.equal(scroll.style.getPropertyValue('--dsh-chat-user-width'), '', `expected "${invalid}" to be ignored`)
  }

  localStorage.setItem('dsh.conversation.contentWidth', '840')
  await act(async () => {
    window.dispatchEvent(new window.StorageEvent('storage', { key: 'dsh.conversation.contentWidth' }))
  })
  assert.equal(
    scroll.style.getPropertyValue('--dsh-chat-user-width'),
    'clamp(640px, 840px, max(640px, calc(100cqw - 176px)))',
  )

  localStorage.removeItem('dsh.conversation.contentWidth')
  await act(async () => {
    window.dispatchEvent(new window.StorageEvent('storage', { key: 'dsh.conversation.contentWidth' }))
  })
  assert.equal(scroll.style.getPropertyValue('--dsh-chat-user-width'), '')

  // Once staged client is ready, config controls move into the composer toolbar and reload button appears in hero options.
  await f.pushState({
    revision: 2,
    defaultCwd: '/work',
    profiles: [
      { id: 'codex', label: 'Codex' },
      { id: 'claude', label: 'Claude Code' },
    ],
    conversations: [],
    processes: [],
    staged: {
      id: 'staged-1',
      profileId: 'codex',
      profileLabel: 'Codex',
      cwd: '/work',
      status: 'ready',
      configOptions: [
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          currentValue: 'workspace-write',
          options: [{ value: 'workspace-write', name: 'Workspace Write' }],
        },
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: 'gpt-5.4',
          options: [{ value: 'gpt-5.4', name: 'GPT-5.4' }],
        },
      ],
    },
  })

  assert.equal(document.querySelector('.acp-composer-tools [data-acp-hero-stage]'), null)
  assert.ok(document.querySelector('.acp-hero-workspace-row .acp-hero-options [data-acp-hero-stage="loaded"]'))
  assert.ok(document.querySelector('.acp-composer-trailing [data-acp-model-trigger]'))
  await act(async () => {
    document.querySelector('.acp-hero-options [data-acp-hero-stage="loaded"]').click()
  })
  assert.equal(f.actions.at(-1)?.action, 'unstage')
})

test('native contextMenus registers icons, header/sidebar/process actions, and shared rename dialog', async t => {
  const id = 'session-99999999-9999-4999-8999-999999999999'
  const f = mountClient(t, {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [{
      id, title: 'Header menu ACP', profileId: 'codex', profileLabel: 'Codex', cwd: '/work',
      status: 'idle', live: false, hasSession: true, canLoadSession: true,
      pendingPermission: false, cancelling: false, updatedAt: 10, revision: 1,
    }],
    processes: [{
      id: 'staged-proc', profileId: 'codex', profileLabel: 'Codex', cwd: '/work', startedAt: 1, status: 'idle',
    }],
  })

  await act(async () => {
    plugin.apply(f.scope)
    f.root.render(h('div', {}, f.renderHeader(id), f.renderOverlay()))
  })
  await act(async () => { f.events().dispatchEvent(new Event('open')) })

  // Read-only badge mirrors AgentPresetLabel styling without custom menu chrome or stale CSS rules.
  const badge = document.querySelector('[data-acp-header-badge="codex"]')
  assert.ok(badge)
  assert.ok(badge.querySelector('[data-primitive="IconAgentPresetOutlineRegular"]'))
  assert.equal(document.querySelector('[data-acp-header-menu]'), null)
  const styleText = document.querySelector('style[data-dsh-acp-agents-sessions="true"]')?.textContent ?? ''
  assert.doesNotMatch(styleText, /\.acp-header-menu/u)
  assert.match(styleText, /\.acp-header-badge\s*\{[^}]*height:\s*22px;[^}]*--dsw-alias-fill-tsp-secondary/u)
  assert.match(styleText, /@container\s*\(max-width:\s*540px\)\s*\{\s*\.acp-header-badge\s*\{\s*display:\s*none;?\s*\}\s*\}/u)

  // Every ACP menu icon key is registered in `contextMenu.icon`.
  assert.deepEqual(
    [...f.iconSlots.keys()].sort(),
    ['acp.delete', 'acp.disconnect', 'acp.open', 'acp.release', 'acp.rename', 'acp.wake'],
  )

  // Sleeping resumable session offers wake + release in `session` (no duplicate rename/delete),
  // and full actions in `sessionHeader`. Non-ACP sessions receive empty arrays.
  const headerActions = f.resolveMenu('sessionHeader', { sessionId: id })
  assert.deepEqual(headerActions.map(item => item.id), ['release', 'wake', 'rename', 'delete'])
  assert.equal(headerActions[0].separatorBefore, true)
  assert.equal(headerActions[2].separatorBefore, true)
  assert.equal(headerActions[3].danger, true)
  assert.deepEqual(f.resolveMenu('session', { sessionId: id, displayTitle: 'Header menu ACP' }).map(item => item.id), ['release', 'wake'])
  assert.deepEqual(f.resolveMenu('sessionHeader', { sessionId: 'session-non-acp' }), [])

  // Staged process row menu offers only stopProcess disconnect.
  const stagedActions = f.resolveMenu('acpProcess', { processId: 'staged-proc' })
  assert.deepEqual(stagedActions.map(item => item.id), ['disconnect'])
  await f.runMenuAction('acpProcess', { processId: 'staged-proc' }, 'disconnect')
  assert.deepEqual(f.actions.at(-1), { action: 'stop_process', id: 'staged-proc' })

  // Rename action opens the shared modal, rejects blank titles, and submits trimmed title.
  await f.runMenuAction('sessionHeader', { sessionId: id }, 'rename')
  const input = document.querySelector('[data-primitive="Modal"] input')
  assert.equal(input?.value, 'Header menu ACP')
  const saveBtn = document.querySelectorAll('[data-primitive="Modal"] .acp-modal-footer button')[1]
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, '   ')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  assert.equal(saveBtn.disabled, true)
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, '  Renamed natively  ')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  assert.equal(saveBtn.disabled, false)
  await act(async () => { saveBtn.click() })
  assert.deepEqual(f.actions.at(-1), { action: 'rename', id, title: 'Renamed natively' })
  assert.equal(document.querySelector('[data-primitive="Modal"]'), null)
})

test('Hero persists selected ACP profile across reloads and drops new-same-config from recovery banners', async t => {
  const failedId = 'session-abababab-abab-4bab-8bab-abababababab'
  const stoppedId = 'session-cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd'
  const state = {
    revision: 1,
    defaultCwd: '/work',
    profiles: [
      { id: 'codex', label: 'Codex' },
      { id: 'claude', label: 'Claude Code' },
    ],
    conversations: [
      {
        id: failedId, title: 'Failed resume', profileId: 'codex', profileLabel: 'Codex', cwd: '/work',
        status: 'error', live: false, hasSession: true, canLoadSession: true, lastError: 'session/load failed',
        pendingPermission: false, cancelling: false, updatedAt: 20, revision: 1,
      },
      {
        id: stoppedId, title: 'Stopped no-load', profileId: 'codex', profileLabel: 'Codex', cwd: '/work',
        status: 'idle', live: false, hasSession: true, canLoadSession: false,
        pendingPermission: false, cancelling: false, updatedAt: 10, revision: 1,
      },
    ],
    processes: [],
  }

  const f1 = mountClient(t, state)
  await act(async () => {
    plugin.apply(f1.scope)
    f1.root.render(f1.renderHero())
  })
  assert.equal(document.querySelector('[data-acp-hero-profile]')?.textContent?.trim(), 'Codex')

  // Pick Claude Code on Hero -> persisted in localStorage.
  await act(async () => { document.querySelector('[data-acp-hero-profile]').click() })
  await act(async () => { document.querySelector('[data-menu-item="claude"]').click() })
  assert.equal(localStorage.getItem('dsh-acp-agents.session.last-profile'), 'claude')
  assert.equal(document.querySelector('[data-acp-hero-profile]')?.textContent?.trim(), 'Claude Code')

  // Recovery strips keep only the DSH takeover button (no duplicate dock takeover button).
  await act(async () => { f1.root.render(h('div', {}, f1.renderComposer(failedId), f1.renderComposer(stoppedId), f1.renderOverlay())) })
  assert.equal(document.querySelector('[data-acp-release="dock"]'), null)
  const stripButtons = [...document.querySelectorAll('.acp-readonly-actions button')]
  assert.equal(stripButtons.length, 2)
  assert.ok(stripButtons.every(btn => btn.hasAttribute('data-acp-release')))
  await act(async () => { stripButtons[0].click() })
  assert.ok(document.querySelector('[data-acp-release-confirm]'))

  // Remounting a fresh plugin instance restores the persisted profile selection.
  await act(async () => { f1.root.unmount() })
  for (const stop of f1.effects.splice(0).reverse()) stop()
  const f2 = mountClient(t, state)
  await act(async () => {
    plugin.apply(f2.scope)
    f2.root.render(f2.renderHero())
  })
  assert.equal(document.querySelector('[data-acp-hero-profile]')?.textContent?.trim(), 'Claude Code')

  // If the persisted profile is removed/disabled, Hero falls back cleanly to the first available profile.
  await f2.pushState({
    ...state,
    revision: 2,
    profiles: [{ id: 'codex', label: 'Codex' }],
  })
  assert.equal(document.querySelector('[data-acp-hero-profile]')?.textContent?.trim(), 'Codex')
})

test('reconciles missing non-released ACP sessions once sessions.list is ready without looping', async t => {
  const activeId = 'session-71717171-7171-4171-8171-717171717171'
  const releasedId = 'session-72727272-7272-4272-8272-727272727272'
  const secondId = 'session-73737373-7373-4373-8373-737373737373'
  const makeConv = (id, extra = {}) => ({
    id, title: id, profileId: 'codex', profileLabel: 'Codex', cwd: '/work',
    status: 'error', live: false, hasSession: true, pendingPermission: false, cancelling: false,
    updatedAt: 10, revision: 1, ...extra,
  })
  const baseState = {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [makeConv(activeId), makeConv(releasedId, { status: 'released', released: true })],
    processes: [],
  }

  // Wait until sessions.list reaches ready; recover once; allow re-recovery if dropped again, but never loop if still absent.
  let restoreOnRefresh = true
  const f = mountClient(t, baseState, {
    listPhase: 'pending',
    byId: {},
    onRefresh: ({ setById }) => {
      if (restoreOnRefresh) setById({ [activeId]: { running: false } })
    },
  })
  await act(async () => { plugin.apply(f.scope) })
  await act(async () => { f.events().dispatchEvent(new Event('open')) })
  assert.equal(f.nativeRefreshCalls(), 0)

  await f.setSessionListPhase('ready')
  assert.equal(f.nativeRefreshCalls(), 1)
  assert.ok(f.getSessionRow(activeId))

  restoreOnRefresh = false
  await f.setSessionById({})
  assert.equal(f.nativeRefreshCalls(), 2)
  assert.equal(f.getSessionRow(activeId), undefined)

  // Subsequent state or list updates while activeId remains absent must not trigger another refresh.
  await f.pushState({ ...baseState, revision: 2 })
  await f.setSessionById({})
  assert.equal(f.nativeRefreshCalls(), 2)

  // Released conversations alone never trigger refresh.
  const fReleased = mountClient(t, {
    ...baseState,
    conversations: [makeConv(releasedId, { status: 'released', released: true })],
  }, { listPhase: 'ready', byId: {} })
  await act(async () => { plugin.apply(fReleased.scope) })
  await act(async () => { fReleased.events().dispatchEvent(new Event('open')) })
  assert.equal(fReleased.nativeRefreshCalls(), 0)

  // A new missing session arriving while a refresh is already in flight triggers one follow-up refresh once it settles.
  let resolveFirst
  let calls = 0
  const fInFlight = mountClient(t, {
    ...baseState,
    conversations: [makeConv(activeId)],
  }, {
    listPhase: 'ready',
    byId: {},
    onRefresh: async ({ setById }) => {
      calls += 1
      if (calls === 1) {
        await new Promise(resolve => { resolveFirst = resolve })
        setById({ [activeId]: { running: false } })
      } else {
        setById({ [activeId]: { running: false }, [secondId]: { running: false } })
      }
    },
  })
  await act(async () => { plugin.apply(fInFlight.scope) })
  await act(async () => { fInFlight.events().dispatchEvent(new Event('open')) })
  assert.equal(fInFlight.nativeRefreshCalls(), 1)

  await fInFlight.pushState({
    ...baseState,
    revision: 2,
    conversations: [makeConv(activeId), makeConv(secondId)],
  })
  assert.equal(fInFlight.nativeRefreshCalls(), 1)

  await act(async () => {
    resolveFirst()
    await Promise.resolve()
  })
  assert.equal(fInFlight.nativeRefreshCalls(), 2)
  assert.ok(fInFlight.getSessionRow(secondId))
})

test('AcpSessionDialogs keeps release modal open with inline error on failure without firing a composer toast, closes on retry, and header keeps tooltip after release', async t => {
  const id = 'session-74747474-7474-4474-8474-747474747474'
  const conv = {
    id,
    title: 'Takeover error check',
    profileId: 'codex',
    profileLabel: 'Codex',
    cwd: '/work',
    status: 'idle',
    live: true,
    hasSession: true,
    pendingPermission: false,
    cancelling: false,
    updatedAt: 10,
    revision: 1,
  }
  const f = mountClient(t, {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [conv],
    processes: [],
  })
  f.details[id] = { ...conv, createdAt: 1, configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [] }

  // Mount header + composer + overlay so any global store.error bump would surface a Toast.
  const rerender = () => f.root.render(h('div', {}, f.renderHeader(id), f.renderComposer(id), f.renderOverlay()))
  await act(async () => {
    plugin.apply(f.scope)
    rerender()
  })
  await act(async () => {
    f.events().dispatchEvent(new Event('open'))
    rerender()
  })

  await f.runMenuAction('sessionHeader', { sessionId: id }, 'release')
  assert.ok(document.querySelector('[data-primitive="Modal"]'))

  // Failing release keeps dialog open and renders inline error alert without firing a global Toast.
  f.failNextAction('release', 'Agent preset "broken" failed to load')
  await act(async () => {
    document.querySelector('[data-acp-release-confirm]').click()
  })
  await act(async () => { rerender() })
  assert.ok(document.querySelector('[data-primitive="Modal"]'))
  const errBanner = document.querySelector('[role="alert"].acp-release-error')
  assert.ok(errBanner)
  assert.match(errBanner.textContent, /Agent preset "broken" failed to load/)
  assert.equal(document.querySelector('[data-primitive="Toast"]'), null)

  // Closing and reopening clears any previous inline error.
  await act(async () => {
    document.querySelector('[data-primitive="Modal"] [aria-label="取消"], [data-primitive="Modal"] button').click()
  })
  await f.runMenuAction('sessionHeader', { sessionId: id }, 'release')
  assert.equal(document.querySelector('[role="alert"].acp-release-error'), null)

  // Retry succeeds, closes dialog, and header provenance badge keeps Tooltip with takeover.complete.
  await act(async () => {
    document.querySelector('[data-acp-release-confirm]').click()
  })
  await act(async () => { rerender() })
  assert.equal(document.querySelector('[data-primitive="Modal"]'), null)
  const provenance = document.querySelector('[data-acp-provenance="codex"]')
  assert.ok(provenance)
  assert.equal(provenance.getAttribute('data-acp-runtime-summary'), null)
  assert.equal(provenance.getAttribute('title'), '已由 DSH 接管')
  const tooltip = provenance.closest('[data-primitive="Tooltip"]')
  assert.equal(tooltip?.getAttribute('data-tooltip-label'), '/work · 已由 DSH 接管')
})

test('ReleaseDialog stays safe while submitting and ignores stale settlements after switching dialogs', async t => {
  const idA = 'session-75757575-7575-4575-8575-757575757575'
  const idB = 'session-76767676-7676-4676-8676-767676767676'
  const makeConv = (id, title) => ({
    id, title, profileId: 'codex', profileLabel: 'Codex', cwd: '/work',
    status: 'idle', live: true, hasSession: true, pendingPermission: false,
    cancelling: false, updatedAt: 10, revision: 1,
  })
  const convA = makeConv(idA, 'Session A')
  const convB = makeConv(idB, 'Session B')
  const pendingReleases = new Map()
  let stateRef
  const f = mountClient(t, {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [convA, convB],
    processes: [],
  }, {
    onAction: body => {
      if (body.action !== 'release') return undefined
      const deferred = Promise.withResolvers()
      pendingReleases.set(body.id, deferred)
      return deferred.promise
    },
  })
  f.details[idA] = { ...convA, createdAt: 1, configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [] }
  f.details[idB] = { ...convB, createdAt: 1, configOptions: [], pendingPermissionRequests: [], pendingQuestionRequests: [] }
  stateRef = {
    revision: 1,
    defaultCwd: '/work',
    profiles: [{ id: 'codex', label: 'Codex' }],
    conversations: [convA, convB],
    processes: [],
  }

  const rerender = () => f.root.render(h('div', {}, f.renderHeader(idA), f.renderComposer(idA), f.renderOverlay()))
  await act(async () => {
    plugin.apply(f.scope)
    rerender()
  })
  await act(async () => {
    f.events().dispatchEvent(new Event('open'))
    rerender()
  })

  // While normal takeover for A is in flight, confirm is disabled without switching to force/blockers; Cancel stays enabled.
  await f.runMenuAction('sessionHeader', { sessionId: idA }, 'release')
  await act(async () => { document.querySelector('[data-acp-release-confirm]').click() })
  await act(async () => { rerender() })
  const confirmA = document.querySelector('[data-acp-release-confirm]')
  assert.ok(confirmA)
  assert.equal(confirmA.disabled, true)
  assert.equal(document.querySelector('[data-primitive="Modal"] .acp-modal-footer button').disabled, false)
  assert.equal(document.querySelector('.acp-release-blockers'), null)
  assert.equal(document.querySelector('[data-acp-release-force]'), null)

  // Switching to B's release dialog and settling A with a failure must not pollute B or fire a Toast.
  await f.runMenuAction('sessionHeader', { sessionId: idB }, 'release')
  await act(async () => {
    pendingReleases.get(idA).resolve(Response.json(
      { ok: false, error: { code: 'session', message: 'stale error from A' } },
      { status: 409 },
    ))
  })
  await act(async () => { rerender() })
  assert.ok(document.querySelector('[data-primitive="Modal"]'))
  assert.equal(document.querySelector('.acp-release-error'), null)
  assert.equal(document.querySelector('[data-primitive="Toast"]'), null)
  const confirmB = document.querySelector('[data-acp-release-confirm]')
  assert.ok(confirmB)
  assert.equal(confirmB.disabled, false)

  // Switching to A's rename dialog while B's release is in flight must not close A when B succeeds.
  await act(async () => { confirmB.click() })
  await f.runMenuAction('sessionHeader', { sessionId: idA }, 'rename')
  assert.equal(document.querySelector('[data-primitive="Modal"] input')?.value, 'Session A')
  stateRef = {
    ...stateRef,
    revision: 2,
    conversations: [convA, { ...convB, released: true, status: 'released', revision: 2 }],
  }
  f.setState(stateRef)
  await act(async () => {
    pendingReleases.get(idB).resolve(Response.json({ ok: true }))
  })
  await act(async () => { rerender() })
  assert.equal(document.querySelector('[data-primitive="Modal"] input')?.value, 'Session A')
})
