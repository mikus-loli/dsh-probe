/**
 * Remote file operations.
 *
 * Same channel as commands: the panel queues an `agent.file` event, the agent
 * answers on a later report. Requests are tracked by id so the UI can show the
 * result of the one it just asked for, and they expire rather than accumulate.
 */

import { randomUUID } from 'node:crypto'

/**
 * How long a file request may stay unanswered.
 *
 * One window of a transfer is one request, so this only has to cover a single
 * chunk — a large file is many requests, not one long one.
 */
const REQUEST_TTL_MS = 60 * 1000

/** Per-host request records. */
const hosts = new Map()

/** Record list for one host. */
function listFor(hostId) {
  let list = hosts.get(hostId)
  if (list === undefined) {
    list = []
    hosts.set(hostId, list)
  }
  return list
}

/** Drop settled records after a while and stale pending ones. */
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
 * Register one request and return its id.
 * @param {string} hostId
 * @param {string} op - list / stat / read / write / mkdir / delete.
 * @param {object} args - `{path, content?, mode?}`.
 */
export function submit(hostId, op, args) {
  const now = Date.now()
  const list = listFor(hostId)
  prune(list, now)
  const entry = { id: randomUUID(), op, args, at: now, state: 'pending' }
  list.push(entry)
  while (list.length > 40) list.shift()
  return { id: entry.id, at: entry.at }
}

/** Attach the agent's answer to a pending request. */
export function settle(hostId, result) {
  const list = listFor(hostId)
  const entry = list.find(candidate => candidate.id === result?.requestId)
  if (entry === undefined) return
  entry.state = result.ok === true ? 'done' : 'failed'
  entry.result = result.result
  entry.error = typeof result.error === 'string' ? result.error : undefined
  entry.endedAt = Date.now()
}

/**
 * One request by id.
 * @param {string} hostId
 * @param {string} id
 */
export function find(hostId, id) {
  return listFor(hostId).find(entry => entry.id === id)
}

/** Every request for one host, oldest first. */
export function history(hostId) {
  const list = listFor(hostId)
  prune(list, Date.now())
  return list.map(entry => ({ ...entry }))
}

/** Forget a host's history. */
export function clear(hostId) {
  hosts.delete(hostId)
}
