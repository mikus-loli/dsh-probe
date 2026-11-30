/**
 * Interactive terminal sessions, ported from Komari's terminal hub.
 *
 * One session pairs two sockets that the panel never initiates:
 *
 * - the **agent** socket (`/auth/dsh-probe/terminal?id=…`, token-authenticated),
 *   opened by the agent after the panel asks for it over the control socket;
 * - the **browser** socket (`/api/dsh-probe/terminal?id=…`, session-gated), opened
 *   by the page when the operator clicks connect.
 *
 * Frames are the protocol: binary is terminal bytes in both directions, text is
 * a control message (`ready`, `resize`, `terminate`). The panel does not parse
 * the byte stream at all — it is a switch, which is why the terminal behaves like
 * a real one: colours, prompts and full-screen programs survive.
 *
 * A session outlives either socket briefly: output is buffered while no browser
 * is attached, and a dropped agent socket keeps the PTY alive for the agent's
 * retention window, so both sides can reattach to the same shell.
 */

import { randomUUID } from 'node:crypto'

/** Output held for a browser that has not attached yet; older bytes dropped. */
const MAX_BUFFER = 256 * 1024

/** How long a session survives without either socket before it is destroyed. */
const RETENTION_MS = 5 * 60 * 1000

/** Sessions by id. */
const sessions = new Map()

/** Control messages the panel itself may send. */
export const CONTROL = { ready: 'ready', resize: 'resize', terminate: 'terminate' }

/** Build one session record. */
function makeSession(hostId) {
  return {
    id: randomUUID(),
    hostId,
    createdAt: Date.now(),
    lastSeen: Date.now(),
    agent: null,
    browser: null,
    /** Buffered agent output as Buffers, plus their total size. */
    buffer: [],
    bufferBytes: 0,
    ready: false,
    closed: false,
    retention: null,
  }
}

/** Append agent output to the browser-less buffer, trimming from the front. */
function bufferOutput(session, chunk) {
  session.buffer.push(chunk)
  session.bufferBytes += chunk.length
  while (session.bufferBytes > MAX_BUFFER && session.buffer.length > 1) {
    const dropped = session.buffer.shift()
    session.bufferBytes -= dropped.length
  }
}

/** Send one frame, ignoring a socket that is not open. */
function send(socket, payload, binary) {
  if (socket === null || socket.readyState !== 1) return false
  try {
    socket.send(payload, { binary })
    return true
  } catch {
    return false
  }
}

/** Forward one control message to a socket as JSON text. */
function sendControl(socket, type, extra) {
  return send(socket, JSON.stringify({ type, ...extra }), false)
}

/** Cancel a pending retention timer. */
function cancelRetention(session) {
  if (session.retention !== null) {
    clearTimeout(session.retention)
    session.retention = null
  }
}

/** Start the countdown that ends a session nobody is attached to. */
function startRetention(session) {
  cancelRetention(session)
  session.retention = setTimeout(() => {
    if (session.agent !== null || session.browser !== null) return
    destroy(session.id)
  }, RETENTION_MS)
  if (session.retention.unref !== undefined) session.retention.unref()
}

/** Tear one session down and tell both ends. */
function destroy(id) {
  const session = sessions.get(id)
  if (session === undefined) return
  sessions.delete(id)
  session.closed = true
  cancelRetention(session)
  try {
    if (session.agent !== null) {
      session.agent.send(JSON.stringify({ type: CONTROL.terminate }))
      session.agent.close()
    }
  } catch { /* the agent may already be gone */ }
  try {
    if (session.browser !== null) session.browser.close(1000, 'session closed')
  } catch { /* the page may already be gone */ }
  session.agent = null
  session.browser = null
}

/**
 * Create a session for a host and return its handle.
 *
 * The session exists before either socket does: the caller enqueues
 * `agent.terminal.request` for the host, and the page connects with the id.
 * @param {string} hostId
 * @returns {{id: string, hostId: string}}
 */
export function create(hostId) {
  const session = makeSession(hostId)
  sessions.set(session.id, session)
  return { id: session.id, hostId }
}

/** One session, or undefined when it never existed or has ended. */
export function get(id) {
  const session = sessions.get(id)
  if (session === undefined) return undefined
  session.lastSeen = Date.now()
  return session
}

/** Sessions belonging to one host, newest last. */
export function forHost(hostId) {
  return [...sessions.values()].filter(session => session.hostId === hostId)
}

/**
 * Attach the agent's socket to a session.
 * @param {string} id - session id from the request.
 * @param {string} hostId - the host the token authenticated.
 * @param {object} socket - the WebSocket.
 * @returns {{ok: boolean, status?: number, error?: string}}
 */
export function attachAgent(id, hostId, socket) {
  const session = sessions.get(id)
  if (session === undefined) return { ok: false, status: 404, error: 'unknown session' }
  if (session.hostId !== hostId) return { ok: false, status: 403, error: 'session belongs to another host' }
  cancelRetention(session)
  if (session.agent !== null) {
    // A reconnect lands here: replace the dead socket rather than refusing the
    // one that is alive.
    try { session.agent.close() } catch { /* ignore */ }
  }
  session.agent = socket

  socket.on('message', (data, isBinary) => {
    session.lastSeen = Date.now()
    if (!isBinary) {
      // Control messages from the agent are forwarded untouched: the agent says
      // `ready` or `terminate`, and the page reacts.
      if (send(session.browser, data, false)) return
      try {
        if (JSON.parse(data.toString('utf8'))?.type === CONTROL.terminate) destroy(id)
      } catch { /* not JSON: ignore */ }
      return
    }
    if (!send(session.browser, data, true)) bufferOutput(session, data)
  })
  socket.on('close', () => {
    if (session.agent !== socket) return
    session.agent = null
    session.ready = false
    sendControl(session.browser, CONTROL.terminate)
    startRetention(session)
  })
  socket.on('error', () => { /* close follows */ })
  return { ok: true }
}

/**
 * Attach the page's socket to a session and flush whatever the shell printed
 * before it arrived.
 * @param {string} id - session id.
 * @param {object} socket - the WebSocket.
 * @returns {{ok: boolean, status?: number, error?: string}}
 */
export function attachBrowser(id, socket) {
  const session = sessions.get(id)
  if (session === undefined) return { ok: false, status: 404, error: 'unknown session' }
  cancelRetention(session)
  if (session.browser !== null) {
    try { session.browser.close() } catch { /* ignore */ }
  }
  session.browser = socket

  // Anything the shell printed while the page was away.
  for (const chunk of session.buffer) send(socket, chunk, true)
  session.buffer = []
  session.bufferBytes = 0
  if (session.agent !== null) sendControl(socket, CONTROL.ready)

  socket.on('message', (data, isBinary) => {
    session.lastSeen = Date.now()
    if (session.agent === null) return
    if (isBinary) {
      send(session.agent, data, true)
      return
    }
    // Text from the page is a control message: `resize` is the only one that
    // needs interpreting, and it is passed through as the agent expects.
    try {
      const control = JSON.parse(data.toString('utf8'))
      if (control?.type === CONTROL.resize) {
        send(session.agent, JSON.stringify({ type: CONTROL.resize, cols: control.cols, rows: control.rows }), false)
        return
      }
      if (control?.type === CONTROL.terminate) {
        destroy(id)
      }
    } catch {
      // A page that sends something unexpected is ignored rather than fatal.
    }
  })
  socket.on('close', () => {
    if (session.browser !== socket) return
    session.browser = null
    startRetention(session)
  })
  socket.on('error', () => { /* close follows */ })
  return { ok: true }
}

/** Close one session explicitly (the operator pressed disconnect). */
export function close(id) {
  destroy(id)
}

/** Whether a session currently has a live agent socket. */
export function ready(id) {
  const session = sessions.get(id)
  return session !== undefined && session.agent !== null
}

/** Public description of one session, for the page. */
export function describe(id) {
  const session = sessions.get(id)
  if (session === undefined) return undefined
  return {
    id: session.id,
    hostId: session.hostId,
    createdAt: session.createdAt,
    agentConnected: session.agent !== null,
    browserConnected: session.browser !== null,
    bufferedBytes: session.bufferBytes,
  }
}
