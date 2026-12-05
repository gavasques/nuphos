// "Send now" on a waiting message takes it off the queue, then steers it. A refused steer puts
// it back at the head; this covers that write failing in Redis.
import '@/routes/agent'

import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { Hono } from 'hono'

import { config } from '@/config'
import { installQueuedTurnStarter } from '@/lib/agent/session-released'
import { AppError, errorHandler } from '@/lib/errors'
import { useAgentDb } from '@/lib/test/doubles/agent-db'
import { useAgentRunStore } from '@/lib/test/doubles/agent-run-store'
import { useConversationComputer } from '@/lib/test/doubles/conversation-computer'
import { useIdentity } from '@/lib/test/doubles/identity'
import { useRedis } from '@/lib/test/doubles/redis'
import { useSessionExecutionState } from '@/lib/test/doubles/session-execution-state'

import { agent } from './router'

const teamId = 'aaaaaaaaaaaaaaaaaaaaaaaa'
const userId = 'bbbbbbbbbbbbbbbbbbbbbbbb'
const conversation = { sessionId: 'steer-1', userId, teamId, title: 'Chat' }
const waiting = { id: 'q1', source: 'app', actorUserId: userId, renderedText: 'also this' }

/** The session's queue as Redis holds it. */
let list: string[] = []
/** Whether Redis fails the write that puts a message back at the head. */
let requeueFails = false

const redis = {
  lrange: async () => [...list],
  // Two scripts reach it: removing one message (one key) and putting messages back (two keys).
  eval: async (_script: string, keys: number, ...args: string[]) => {
    if (keys === 1) {
      const kept = list.filter((raw) => (JSON.parse(raw) as { id: string }).id !== args[1])
      const removed = kept.length === list.length ? 0 : 1

      list = kept

      return removed
    }
    if (requeueFails) throw new Error('Command timed out')
    list = [...args.slice(4), ...list]

    return 1
  },
}

useRedis({
  withRedis: (async (op: (client: unknown) => Promise<unknown>) => {
    try {
      return await op(redis)
    } catch {
      return null
    }
  }) as never,
})
useIdentity({
  authenticateToken: async () => ({ user: { id: userId } }),
  getTeamMembership: async () => ({ role: 'MEMBER' }),
})
useAgentDb({ getReadableConversation: async () => conversation })
useConversationComputer({ canReplyIn: async () => true })
useAgentRunStore({ getActiveAgentRunForSession: async () => null })
useSessionExecutionState({
  conversationExecutionState: async () => ({ state: 'active', actions: { steer: true } }),
  // The turn ended just before the steer landed.
  steerConversationRuntime: async () => {
    throw new AppError(409, 'runtime_steering_unavailable', 'No turn is running', {
      outcome: 'noRunningTurn',
    })
  },
})

const app = new Hono().route('/agent', agent).onError(errorHandler)
const steerWaiting = () =>
  app.request(`/agent/conversations/steer-1/steer?teamId=${teamId}`, {
    method: 'POST',
    headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'also this', queuedId: 'q1' }),
  })
const queued = () => list.map((raw) => (JSON.parse(raw) as { id: string }).id)

const enabled = config.redis.enabled

beforeAll(() => {
  config.redis.enabled = true
  installQueuedTurnStarter(null)
})
afterAll(() => {
  config.redis.enabled = enabled
})
beforeEach(() => {
  list = [JSON.stringify(waiting)]
  requeueFails = false
})

test('a waiting message a refused steer took goes back to the queue', async () => {
  const res = await steerWaiting()

  expect(res.status).toBe(409)
  expect(queued()).toEqual(['q1'])
})

test('a waiting message a refused steer took is not lost when Redis fails to put it back', async () => {
  requeueFails = true
  const res = await steerWaiting()
  const body = await res.text()

  expect(res.status).toBe(409)
  // Neither the queue nor the answer has it: nothing can send it again.
  expect({ queued: queued(), answerHasIt: body.includes('also this') }).not.toEqual({
    queued: [],
    answerHasIt: false,
  })
})
