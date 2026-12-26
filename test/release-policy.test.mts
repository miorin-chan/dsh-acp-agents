import assert from 'node:assert/strict'
import test from 'node:test'
import { canReleaseSafely, releaseBlockers } from '../lib/release-policy.js'

function idle(overrides = {}) {
  return {
    status: 'idle',
    cancelling: false,
    pendingPermissions: 0,
    ...overrides,
  }
}

test('idle conversations with no pending work are safe to hand over', () => {
  assert.deepEqual(releaseBlockers(idle()), [])
  assert.equal(canReleaseSafely(idle()), true)
  assert.deepEqual(releaseBlockers(idle({ status: 'error' })), [])
  assert.deepEqual(releaseBlockers(idle({ status: 'closed' })), [])
})

test('every unsafe state reports its blocker in a stable order', () => {
  const conditions = {
    status: 'running',
    cancelling: true,
    pendingPermissions: 1,
    pendingQuestions: 1,
    queuedPrompts: 2,
    openTurn: true,
    activeTurn: true,
    starting: true,
    requestInFlight: true,
  }
  assert.deepEqual(releaseBlockers(conditions), [
    'starting',
    'running',
    'cancelling',
    'pending-permissions',
    'pending-questions',
    'queued-prompts',
    'request-in-flight',
  ])
  assert.equal(canReleaseSafely(conditions), false)
  assert.deepEqual(releaseBlockers(idle({ status: 'starting' })), ['starting'])
  assert.deepEqual(releaseBlockers(idle({ openTurn: true })), ['running'])
  assert.deepEqual(releaseBlockers(idle({ pendingPermissions: 1 })), ['pending-permissions'])
  assert.deepEqual(releaseBlockers(idle({ pendingQuestions: 1 })), ['pending-questions'])
  assert.deepEqual(releaseBlockers(idle({ queuedPrompts: 1 })), ['queued-prompts'])
})
