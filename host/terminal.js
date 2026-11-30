/**
 * Interactive terminal sessions.
 *
 * The agent dials out, so the panel cannot open a connection to it. Instead a
 * session is a small bidirectional channel built on two long polls: the agent
 * waits on `/auth/dsh-probe/terminal/<id>` for input, and POSTs output back to
 * the same path. The browser reads the accumulated buffer and writes keystrokes
 * through the panel API.
 *
 * This is the same shape Komari reaches with a WebSocket, minus the upgrade — one
 * extra HTTP hop per keystroke batch, which is fine for a shell.
 */

import { randomUUID } from 'node:crypto'

/** Output kept per session; older bytes are dropped from the front. */
const MAX_BUFFER = 256 * 1024

/** A session nobody touches for this long is closed. */
const IDLE_TTL_MS = 30 * 60 * 1000

/** How long one agent long-poll may wait for input before returning empty. */
export const INPUT_WAIT_MS = 15_000

/** Sessions by id, plus an index from host to its sessions. */
const sessions = new Map()

/** Resolver for a pending long-poll, per session. */
function notify(session) {
  if (session.waiter !== undefined) {
    const resolve = session.waiter
    session.waiter = undefined
    resolve()
  }
}

/**
 * Open a session for one host.
 * @param {string} hostId
 * @returns {object} the session record (id, hostId, seq, ...).
 */
export function open(hostId) {
  const session = {
    id: randomUUID(),
    hostId,
    seq: 0,
    buffer: '',
    input: [],
    closed: false,
    createdAt: Date.now(),
    lastSeen: Date.now(),
    waiter: undefined,
  }
  sessions.set(session.id, session)
  return session
}

/** Look up one session, expiring idle ones first. */
export function get(id) {
  const session = sessions.get(id)
  if (session === undefined) return undefined
  if (Date.now() - session.lastSeen > IDLE_TTL_MS) {
    session.closed = true
    notify(session)
    sessions.delete(id)
    return undefined
  }
  return session
}

/** Sessions belonging to one host, newest last. */
export function forHost(hostId) {
  return [...sessions.values()].filter(session => session.hostId === hostId)
}

/**
 * Append output from the agent.
 *
 * Trimming from the front is deliberate: a runaway command (`yes`) must not grow
 * panel memory without bound, and the operator can see the tail regardless.
 * @param {object} session
 * @param {string} chunk
 */
export function appendOutput(session, chunk) {
  session.lastSeen = Date.now()
  session.buffer += chunk
  session.seq += chunk.length
  if (session.buffer.length > MAX_BUFFER) {
    session.buffer = session.buffer.slice(-MAX_BUFFER)
  }
}

/**
 * Queue input from the browser and wake the agent's long poll.
 * @param {object} session
 * @param {string} data
 */
export function pushInput(session, data) {
  if (session.closed) return
  session.lastSeen = Date.now()
  session.input.push(data)
  notify(session)
}

/**
 * Drain queued input for the agent.
 * @param {object} session
 * @returns {string} concatenated input, possibly empty.
 */
export function drainInput(session) {
  const data = session.input.join('')
  session.input = []
  session.lastSeen = Date.now()
  return data
}

/**
 * Wait until input arrives, the session closes, or the timeout expires.
 * @param {object} session
 * @param {number} timeoutMs
 * @returns {Promise<void>}
 */
export function waitForInput(session, timeoutMs = INPUT_WAIT_MS) {
  if (session.input.length > 0 || session.closed) return Promise.resolve()
  return new Promise(resolve => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      session.waiter = undefined
      finish()
    }, timeoutMs)
    session.waiter = finish
  })
}

/** Mark a session closed (agent exited, or the operator closed it). */
export function close(session) {
  session.closed = true
  session.lastSeen = Date.now()
  notify(session)
}

/** Remove a session entirely. */
export function remove(id) {
  const session = sessions.get(id)
  if (session !== undefined) close(session)
  sessions.delete(id)
}

/** Output accumulated after a given sequence offset. */
export function read(session, since) {
  const offset = Math.max(0, Math.min(since, session.seq))
  const skipped = session.seq - session.buffer.length
  const start = Math.max(0, offset - skipped)
  return {
    data: session.buffer.slice(start),
    seq: session.seq,
    closed: session.closed,
  }
}
