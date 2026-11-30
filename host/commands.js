/**
 * Remote command channel.
 *
 * The agent dials out and never listens, so a command travels the only way that
 * exists: the panel queues an `agent.exec` event, hands it back on the response
 * to the next report, and the agent returns the output on the report after that.
 * Round-trip time is therefore up to two report intervals — acceptable for
 * "run this and show me", which is what this channel is for.
 *
 * Requests are matched with responses by id, and a request that is never answered
 * expires instead of leaking.
 */

import { randomUUID } from 'node:crypto'

/** How long a submitted command may take before it is reported as expired. */
const REQUEST_TTL_MS = 90 * 1000

/** Per-host request records, newest last. */
const hosts = new Map()

/** Queue record list for one host. */
function listFor(hostId) {
  let list = hosts.get(hostId)
  if (list === undefined) {
    list = []
    hosts.set(hostId, list)
  }
  return list
}

/** Drop entries that can no longer change state. */
function prune(list, now) {
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const entry = list[index]
    if (entry === undefined) continue
    const settled = entry.state !== 'pending'
    if (settled ? now - entry.at > 10 * 60 * 1000 : now - entry.at > REQUEST_TTL_MS) {
      list.splice(index, 1)
    }
  }
}

/**
 * Register one command and return its id.
 * @param {string} hostId
 * @param {string} command
 * @returns {{id: string, at: number}}
 */
export function submit(hostId, command) {
  const now = Date.now()
  const list = listFor(hostId)
  prune(list, now)
  const entry = {
    id: randomUUID(),
    command,
    at: now,
    state: 'pending',
  }
  list.push(entry)
  // Keep the history bounded; the UI shows the tail anyway.
  while (list.length > 50) list.shift()
  return { id: entry.id, at: entry.at }
}

/**
 * Attach a result that arrived with a report.
 *
 * Unknown ids are ignored: an agent may retry a result after a lost response, and
 * a duplicate must not reopen a settled request.
 * @param {string} hostId
 * @param {object} result - `{eventId, ok, code, stdout, stderr}`.
 */
export function settle(hostId, result) {
  const list = listFor(hostId)
  const entry = list.find(candidate => candidate.id === result?.eventId)
  if (entry === undefined) return
  entry.state = result.ok === true ? 'done' : 'failed'
  entry.code = Number.isFinite(result.code) ? result.code : -1
  entry.stdout = typeof result.stdout === 'string' ? result.stdout : ''
  entry.stderr = typeof result.stderr === 'string' ? result.stderr : ''
  entry.endedAt = Date.now()
}

/**
 * One record, for a caller waiting on it.
 * @param {string} hostId
 * @param {string} id
 */
export function find(hostId, id) {
  return listFor(hostId).find(entry => entry.id === id)
}

/** Everything known for one host, oldest first. */
export function history(hostId) {
  const list = listFor(hostId)
  prune(list, Date.now())
  return list.map(entry => ({ ...entry }))
}

/** Forget a host (or one entry of it). */
export function clear(hostId, id) {
  const list = listFor(hostId)
  if (id === undefined) {
    hosts.delete(hostId)
    return
  }
  const index = list.findIndex(entry => entry.id === id)
  if (index >= 0) list.splice(index, 1)
}
