/**
 * Web terminal.
 *
 * A real PTY on the host, bridged over two WebSockets: the agent's half carries
 * the shell's byte stream, this page's half carries keystrokes and resizes. The
 * renderer is xterm.js, the same choice Komari makes, so colours, the prompt and
 * full-screen programs (`vim`, `top`) behave like a terminal rather than a log.
 *
 * The panel is a switch: no session state is kept here, and a dropped connection
 * can reattach to the same shell while the agent keeps it alive.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import type { ProbeApi, ProbeHost } from '../api'
import { errorMessage, tt } from './helpers'
import css from './panel.module.css'
import xtermStyles from '@xterm/xterm/css/xterm.css'

/** Inject xterm's stylesheet once; its class names are an API and must not be scoped. */
const XTERM_TAG = 'data-dsh-probe-xterm-css'
function ensureXtermStyles(): void {
  if (typeof document === 'undefined') return
  if (document.querySelector(`style[${XTERM_TAG}]`) !== null) return
  const tag = document.createElement('style')
  tag.setAttribute(XTERM_TAG, '')
  tag.textContent = xtermStyles
  document.head.appendChild(tag)
}

/** What the page says to the panel over the text frame. */
type Control = { type: 'resize'; cols: number; rows: number } | { type: 'terminate' }

/** Connection state shown next to the buttons. */
type LinkState = 'idle' | 'opening' | 'waiting' | 'live' | 'ended'

/** The section. */
export function TerminalTab({ api, hosts }: { api: ProbeApi; hosts: ProbeHost[] }) {
  const [hostId, setHostId] = useState(hosts[0]?.id ?? '')
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [state, setState] = useState<LinkState>('idle')
  const [detail, setDetail] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const paneRef = useRef<HTMLDivElement | null>(null)
  const termRef = useRef<Terminal | null>(null)
  const fitRef = useRef<FitAddon | null>(null)
  const socketRef = useRef<WebSocket | null>(null)

  const host = hosts.find(candidate => candidate.id === hostId)

  /** Send one text control frame if the socket is open. */
  const sendControl = useCallback((control: Control): void => {
    const socket = socketRef.current
    if (socket === null || socket.readyState !== WebSocket.OPEN) return
    socket.send(JSON.stringify(control))
  }, [])

  /** Tear the terminal and its socket down. */
  const teardown = useCallback((): void => {
    const socket = socketRef.current
    socketRef.current = null
    if (socket !== null && socket.readyState <= WebSocket.OPEN) {
      try { socket.close() } catch { /* already gone */ }
    }
    termRef.current?.dispose()
    termRef.current = null
    fitRef.current = null
  }, [])

  useEffect(() => teardown, [teardown])

  /** Fit the grid to the container and tell the shell. */
  const refit = useCallback((): void => {
    const fit = fitRef.current
    const term = termRef.current
    if (fit === null || term === null) return
    try {
      fit.fit()
    } catch {
      return
    }
    sendControl({ type: 'resize', cols: term.cols, rows: term.rows })
  }, [sendControl])

  // Re-fit whenever the pane changes size, including the first layout pass.
  useEffect(() => {
    const pane = paneRef.current
    if (pane === null) return undefined
    const observer = new ResizeObserver(() => refit())
    observer.observe(pane)
    return () => observer.disconnect()
  }, [refit, state])

  /** Mount xterm and connect the browser half of the session. */
  const connect = useCallback((id: string): void => {
    const pane = paneRef.current
    if (pane === null) return
    ensureXtermStyles()
    setState('opening')
    setDetail('')

    const term = new Terminal({
      cursorBlink: true,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      fontSize: 13,
      lineHeight: 1.25,
      allowProposedApi: true,
      theme: {
        background: '#16101f',
        foreground: '#d6deeb',
        cursor: '#7dd3fc',
        selectionBackground: '#3f3355',
      },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(pane)
    termRef.current = term
    fitRef.current = fit
    try { fit.fit() } catch { /* the pane may not be laid out yet */ }

    // Binary frames are the terminal itself; the panel never parses them.
    term.onData(data => {
      const socket = socketRef.current
      if (socket === null || socket.readyState !== WebSocket.OPEN) return
      socket.send(new TextEncoder().encode(data))
    })
    term.onResize(({ cols, rows }) => sendControl({ type: 'resize', cols, rows }))

    const url = api.terminalSocketUrl(id)
    const socket = new WebSocket(url)
    socket.binaryType = 'arraybuffer'
    socketRef.current = socket
    const decoder = new TextDecoder()

    socket.addEventListener('open', () => {
      setState('live')
      sendControl({ type: 'resize', cols: term.cols, rows: term.rows })
      term.focus()
    })
    socket.addEventListener('message', event => {
      if (event.data instanceof ArrayBuffer) {
        term.write(decoder.decode(new Uint8Array(event.data), { stream: true }))
        return
      }
      if (typeof event.data !== 'string') return
      try {
        const control = JSON.parse(event.data) as { type?: string }
        if (control.type === 'ready') {
          setState('live')
        } else if (control.type === 'terminate') {
          setState('ended')
          term.write('\r\n\x1b[2m— 会话已结束 —\x1b[0m\r\n')
        }
      } catch {
        // An unparseable text frame is ignored; the byte stream is unaffected.
      }
    })
    socket.addEventListener('close', () => {
      setState(current => (current === 'ended' ? current : 'ended'))
    })
    socket.addEventListener('error', () => {
      setError(tt('term.socketFailed'))
      setState('ended')
    })
    term.focus()
  }, [api, sendControl])

  const open = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    teardown()
    setSessionId(null)
    try {
      const session = await api.openTerminal(hostId)
      setSessionId(session.id)
      setState('waiting')
      // The DOM node exists after this state update; connect on the next frame.
      requestAnimationFrame(() => connect(session.id))
    } catch (cause) {
      setError(errorMessage(cause))
      setState('idle')
    } finally {
      setBusy(false)
    }
  }

  const closeSession = async (): Promise<void> => {
    const id = sessionId
    teardown()
    setSessionId(null)
    setState('idle')
    if (id === null) return
    try {
      await api.closeTerminal(id)
    } catch { /* closing is best-effort */ }
  }

  return (
    <div className={css.tabBody}>
      <div className={css.section}>
        {error !== null && <div className={css.errorBar}>{tt('error.action', { message: error })}</div>}
        <div className={css.sectionHeader}>
          <span className={css.sectionTitle}>{tt('term.title')}</span>
          <span className={css.sectionHint}>{tt('term.desc')}</span>
        </div>

        <div className={css.fieldRow}>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('remote.host')}</span>
            <select
              className={css.input}
              value={hostId}
              disabled={sessionId !== null}
              onChange={event => { setHostId(event.target.value) }}
            >
              {hosts.map(candidate => (
                <option key={candidate.id} value={candidate.id}>{candidate.name}</option>
              ))}
            </select>
          </label>
        </div>

        <div className={css.saveRow}>
          {sessionId === null
            ? (
              <button type="button" className={css.primaryButton} disabled={busy || hosts.length === 0} onClick={() => { void open() }}>
                {busy ? tt('term.opening') : tt('term.open')}
              </button>
            )
            : (
              <button type="button" className={css.ghostButton} onClick={() => { void closeSession() }}>
                {tt('term.close')}
              </button>
            )}
          <span className={css.hint}>
            {state === 'idle' && tt('term.notOpen')}
            {state === 'opening' && tt('term.opening')}
            {state === 'waiting' && tt('term.waitingAgent')}
            {state === 'live' && tt('term.live', { name: host?.name ?? '' })}
            {state === 'ended' && tt('term.ended')}
            {detail !== '' ? ` ${detail}` : ''}
          </span>
        </div>
      </div>

      {sessionId !== null && (
        <div className={css.termCard}>
          <div ref={paneRef} className={css.termHost} />
        </div>
      )}
    </div>
  )
}
