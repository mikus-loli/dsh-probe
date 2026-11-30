/**
 * JSON-RPC 2.0 — the agent plane's framing, copied from Komari.
 *
 * Upstream reaches a monitor agent over a WebSocket that speaks JSON-RPC 2.0 and
 * keeps a POST endpoint for the same envelope, so a machine that cannot hold a
 * socket open still works. The probe does the same:
 *
 * - the panel may *send* work as a notification (`agent.exec`, `agent.file`,
 *   `agent.ping`, `agent.terminal.open`, `agent.switchVersion`);
 * - the agent *reports* with the notification `agent.report`, and the same
 *   method as a request when it is on the POST path and wants the queued work
 *   back in the reply;
 * - results come back as notifications (`agent.taskResult`,
 *   `agent.file.result`) on their own POST, so a broken socket never swallows
 *   the output of a command that already ran.
 *
 * Nothing here knows about sockets: the WebSocket hub and the POST route both
 * hand parsed messages to the same dispatcher, which is what keeps the two
 * transports from drifting apart.
 */

import { settle as settleCommand } from './commands.js'
import { settle as settleFile } from './files.js'
import * as events from './events.js'

/** The only protocol version that exists. */
export const RPC_VERSION = '2.0'

/** Path of the agent RPC endpoint: POST for a single exchange, GET to upgrade. */
export const RPC_PATH = '/auth/dsh-probe/rpc'

/** Methods the agent calls, named exactly as Komari names them. */
export const AGENT_METHODS = {
  /** Metrics, one per interval. */
  report: 'agent.report',
  /** POST fallback: hold the request open until there is work. */
  pull: 'agent.pull',
  /** Output of an `agent.exec` command. */
  taskResult: 'agent.taskResult',
  /** Outcome of an `agent.file` operation. */
  fileResult: 'agent.file.result',
}

/** How long a `agent.pull` may wait before answering with no events. */
export const PULL_WAIT_MS = 25_000

/** JSON-RPC error codes, the standard set. */
export const RPC_ERROR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
}

/** A notification: no id, no reply expected. */
export function notification(method, params) {
  return { jsonrpc: RPC_VERSION, method, params }
}

/** A successful response. */
export function response(id, result) {
  return { jsonrpc: RPC_VERSION, id: id ?? null, result }
}

/** A failed response. */
export function errorResponse(id, code, message, data) {
  const error = { code, message }
  if (data !== undefined) error.data = data
  return { jsonrpc: RPC_VERSION, id: id ?? null, error }
}

/** Whether a parsed message is a request (expects a reply) rather than a notification. */
export function isRequest(message) {
  return typeof message?.method === 'string' && message.id !== undefined && message.id !== null
}

/**
 * Parse a batch or single envelope the way JSON-RPC 2.0 defines it.
 * @param {string} text - raw body.
 * @returns {object|object[]} one message or an array of them.
 * @throws {Error} when the body is not JSON or not an object/array of objects.
 */
export function parseEnvelope(text) {
  const parsed = JSON.parse(text)
  if (Array.isArray(parsed)) {
    if (parsed.length === 0) throw new Error('empty batch')
    for (const message of parsed) {
      if (message === null || typeof message !== 'object') throw new Error('batch entry is not an object')
    }
    return parsed
  }
  if (parsed === null || typeof parsed !== 'object') throw new Error('envelope is not an object')
  return parsed
}

/**
 * Build the dispatcher shared by both transports.
 *
 * The dispatcher owns no state: reports go to the service, results to the
 * request registries, and `agent.pull` to the event queue. A transport only
 * supplies the host it authenticated and where the report came from.
 * @param options.service - probe operations (`ingestFor`, `hostByToken`).
 * @param options.log - `(level, message) => void`.
 */
export function createRpc(options) {
  const log = options.log ?? (() => {})

  /**
   * Run one message for one authenticated host.
   * @param host - the host whose token authenticated the call.
   * @param message - parsed JSON-RPC message.
   * @param context - `{sourceAddress, transport}`.
   * @returns {object|null} the reply, or null for a notification.
   */
  async function dispatch(host, message, context) {
    const transport = context?.transport ?? 'ws'
    if (message === null || typeof message !== 'object' || typeof message.method !== 'string') {
      return isRequest(message) || message?.id !== undefined
        ? errorResponse(message?.id, RPC_ERROR.invalidRequest, 'method is required')
        : null
    }
    if (message.jsonrpc !== RPC_VERSION) {
      return isRequest(message)
        ? errorResponse(message.id, RPC_ERROR.invalidRequest, `unsupported jsonrpc version: ${String(message.jsonrpc)}`)
        : null
    }

    const params = message.params !== null && typeof message.params === 'object' ? message.params : {}
    const reply = isRequest(message)

    switch (message.method) {
      case AGENT_METHODS.report: {
        const report = params.report !== null && typeof params.report === 'object' ? params.report : null
        if (report === null) {
          return reply ? errorResponse(message.id, RPC_ERROR.invalidParams, 'report is required') : null
        }
        try {
          const result = options.service.ingestFor(host, report, context?.sourceAddress ?? '')
          // On the POST path the reply carries the work queued for the agent;
          // on a socket the same events are pushed as they are created.
          return reply ? response(message.id, { events: result.events ?? [] }) : null
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error)
          if (reply) return errorResponse(message.id, RPC_ERROR.internal, text)
          log('warn', `${host.name}: report rejected: ${text}`)
          return null
        }
      }

      case AGENT_METHODS.pull: {
        if (!reply) return null
        const queued = await events.wait(host.id, PULL_WAIT_MS)
        return response(message.id, { events: queued })
      }

      case AGENT_METHODS.taskResult: {
        settleCommand(host.id, params)
        const state = params.ok === true ? 'ok' : 'failed'
        log('info', `${host.name}: exec ${state}`)
        return reply ? response(message.id, { ok: true }) : null
      }

      case AGENT_METHODS.fileResult: {
        settleFile(host.id, params)
        log('info', `${host.name}: file ${String(params.op ?? 'op')} ${params.ok === true ? 'ok' : 'failed'}`)
        return reply ? response(message.id, { ok: true }) : null
      }

      default:
        return reply
          ? errorResponse(message.id, RPC_ERROR.methodNotFound, `unknown method: ${message.method}`)
          : null
    }
  }

  return { dispatch }
}
