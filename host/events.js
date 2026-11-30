/**
 * Server-to-agent event queue, ported from Komari's `web/agent/v2_events.go`.
 *
 * The agent dials out and never listens, so a command reaches it one of two
 * ways, exactly as upstream does it: pushed over the open WebSocket the moment
 * it is queued, or left in this queue and handed back in the reply to the
 * agent's next report / pull when no socket is up. The push never removes the
 * event — it leaves the queue only when the agent acknowledges its id — so a
 * socket that dies mid-flight cannot lose work. The agent deduplicates by id,
 * which is what makes the at-least-once delivery safe to repeat.
 *
 * Expiry keeps a dead agent from accumulating work forever.
 */

import { randomUUID } from 'node:crypto'

/** Maximum events held per host (upstream uses 128). */
const QUEUE_LIMIT = 128

/** How long an ordinary event stays deliverable. */
const EVENT_TTL_MS = 5 * 60 * 1000

/**
 * Ping events expire almost immediately: a latency sample that arrives after a
 * few seconds describes a moment nobody is looking at any more.
 */
const PING_TTL_MS = 3 * 1000

/** Per-host queues, keyed by host id. */
const queues = new Map()

/** Pushers, one per host, installed by the WebSocket hub. */
const sinks = new Map()

/** Resolvers of `agent.pull`, per host. */
const waiters = new Map()

/** Queue for one host, created on demand. */
function queueFor(hostId) {
  let queue = queues.get(hostId)
  if (queue === undefined) {
    queue = []
    queues.set(hostId, queue)
  }
  return queue
}

/** Drop expired events in place. */
function prune(queue, now) {
  for (let index = queue.length - 1; index >= 0; index -= 1) {
    if ((queue[index]?.expiresAt ?? 0) <= now) queue.splice(index, 1)
  }
}

/** Wake a `agent.pull` waiting on this host. */
function wake(hostId) {
  const pending = waiters.get(hostId)
  if (pending === undefined) return
  waiters.delete(hostId)
  pending()
}

/**
 * Install (or clear) the push function for one host.
 * @param {string} hostId
 * @param {((message: object) => boolean)|undefined} sink - sends one JSON-RPC
 *   notification, returning false when the socket refused it.
 */
export function setSink(hostId, sink) {
  if (sink === undefined) sinks.delete(hostId)
  else sinks.set(hostId, sink)
}

/**
 * Deliver one event: straight over the socket when the host is connected, and
 * through the queue otherwise — the same choice Komari makes, which keeps a live
 * command out of the fallback queue and off the agent's dedup path.
 * @param {string} hostId - target host.
 * @param {string} method - agent-side method name, e.g. `agent.ping`.
 * @param {object} params - method payload.
 * @param {number} [ttlMs] - override the default lifetime.
 * @returns {object} the event.
 */
export function enqueue(hostId, method, params, ttlMs) {
  const now = Date.now()
  const event = {
    id: randomUUID(),
    method,
    params,
    createdAt: now,
    expiresAt: now + (ttlMs ?? (method === 'agent.ping' ? PING_TTL_MS : EVENT_TTL_MS)),
  }
  const sink = sinks.get(hostId)
  if (sink !== undefined) {
    let sent = false
    try {
      sent = sink(event)
    } catch {
      sent = false
    }
    if (sent) return event
  }
  const queue = queueFor(hostId)
  prune(queue, now)
  queue.push(event)
  // Keep the newest work: a flood must not starve the latest command.
  while (queue.length > QUEUE_LIMIT) queue.shift()
  wake(hostId)
  return event
}

/**
 * Take the events owed to a host and drop the ones it just acknowledged.
 * @param {string} hostId - reporting host.
 * @param {string[]} ackIds - ids the agent reports as handled.
 * @param {number} [limit] - maximum events returned (upstream uses 8).
 * @returns {object[]} events to deliver now.
 */
export function take(hostId, ackIds, limit = 8) {
  const now = Date.now()
  const queue = queueFor(hostId)
  if (Array.isArray(ackIds) && ackIds.length > 0) {
    const acked = new Set(ackIds.map(String))
    for (let index = queue.length - 1; index >= 0; index -= 1) {
      if (acked.has(String(queue[index]?.id))) queue.splice(index, 1)
    }
  }
  prune(queue, now)
  return queue.slice(0, Math.max(0, limit))
}

/** Drop events the agent says it handled (the socket path acks here). */
export function ack(hostId, ackIds) {
  if (!Array.isArray(ackIds) || ackIds.length === 0) return
  const queue = queueFor(hostId)
  const acked = new Set(ackIds.map(String))
  for (let index = queue.length - 1; index >= 0; index -= 1) {
    if (acked.has(String(queue[index]?.id))) queue.splice(index, 1)
  }
}

/**
 * Wait until this host has work (or the wait expires), then take it.
 * @param {string} hostId
 * @param {number} timeoutMs
 * @returns {Promise<object[]>} events to deliver now.
 */
export function wait(hostId, timeoutMs) {
  const queue = queueFor(hostId)
  prune(queue, Date.now())
  if (queue.length > 0) return Promise.resolve(take(hostId, [], 8))
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      if (waiters.get(hostId) === wakeOnce) waiters.delete(hostId)
      resolve(take(hostId, [], 8))
    }, Math.max(0, timeoutMs))
    if (timer.unref !== undefined) timer.unref()
    function wakeOnce() {
      clearTimeout(timer)
      resolve(take(hostId, [], 8))
    }
    waiters.set(hostId, wakeOnce)
  })
}

/** Forget a host's queue (used when the host is removed). */
export function dropHost(hostId) {
  queues.delete(hostId)
  sinks.delete(hostId)
  wake(hostId)
}

/** Queue depth for one host, for the panel. */
export function depth(hostId) {
  const queue = queues.get(hostId)
  if (queue === undefined) return 0
  prune(queue, Date.now())
  return queue.length
}
