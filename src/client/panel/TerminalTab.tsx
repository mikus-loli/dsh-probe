/**
 * Web terminal.
 *
 * A persistent shell on the host, reached through the panel: the agent holds one
 * `sh` process per session and pumps it over a long-poll channel. Because there is
 * no PTY, this is a line-oriented shell — `cd`, variables and history persist
 * inside the session, but full-screen programs (vim, top) will not render. That
 * limitation is stated in the UI rather than left to surprise someone.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ProbeApi, ProbeHost } from '../api'
import { errorMessage, tt } from './helpers'
import css from './panel.module.css'

/** How often to pull new output. */
const POLL_MS = 400

/** The section. */
export function TerminalTab({ api, hosts }: { api: ProbeApi; hosts: ProbeHost[] }) {
  const [hostId, setHostId] = useState(hosts[0]?.id ?? '')
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [output, setOutput] = useState('')
  const [line, setLine] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [closed, setClosed] = useState(false)
  const [busy, setBusy] = useState(false)
  const seq = useRef(0)
  const paneRef = useRef<HTMLPreElement | null>(null)

  const host = hosts.find(candidate => candidate.id === hostId)

  const open = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    setOutput('')
    setClosed(false)
    seq.current = 0
    try {
      const session = await api.openTerminal(hostId)
      setSessionId(session.id)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  const pull = useCallback(async (): Promise<void> => {
    if (sessionId === null) return
    try {
      const chunk = await api.readTerminal(sessionId, seq.current)
      if (chunk.data !== '') {
        seq.current = chunk.seq
        setOutput(current => (current + chunk.data).slice(-60_000))
      }
      if (chunk.closed) setClosed(true)
    } catch {
      /* a transient failure is retried by the next tick */
    }
  }, [api, sessionId])

  useEffect(() => {
    if (sessionId === null || closed) return undefined
    const timer = setInterval(() => { void pull() }, POLL_MS)
    return () => clearInterval(timer)
  }, [sessionId, closed, pull])

  // Keep the view pinned to the newest output.
  useEffect(() => {
    const pane = paneRef.current
    if (pane !== null) pane.scrollTop = pane.scrollHeight
  }, [output])

  const send = async (text: string): Promise<void> => {
    if (sessionId === null || text === '') return
    try {
      await api.writeTerminal(sessionId, text)
      // The shell does not echo without a PTY, so the command is mirrored here.
      setOutput(current => (current + `$ ${text}`).slice(-60_000))
      setLine('')
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }

  const closeSession = async (): Promise<void> => {
    if (sessionId === null) return
    try {
      await api.closeTerminal(sessionId)
    } catch { /* closing is best-effort */ }
    setSessionId(null)
    setClosed(true)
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
              <button type="button" className={css.primaryButton} disabled={busy} onClick={() => { void open() }}>
                {busy ? tt('term.opening') : tt('term.open')}
              </button>
            )
            : (
              <button type="button" className={css.ghostButton} onClick={() => { void closeSession() }}>
                {tt('term.close')}
              </button>
            )}
          <span className={css.hint}>
            {sessionId === null
              ? tt('term.notOpen')
              : closed ? tt('term.ended') : tt('term.live', { name: host?.name ?? '' })}
          </span>
        </div>
      </div>

      {sessionId !== null && (
        <div className={css.termCard}>
          <pre ref={paneRef} className={css.termPane}>{output === '' ? tt('term.waiting') : output}</pre>
          <div className={css.termInput}>
            <span className={css.remotePrompt} aria-hidden="true">$</span>
            <input
              className={css.remoteField}
              value={line}
              disabled={closed}
              spellCheck={false}
              autoComplete="off"
              placeholder={tt('term.placeholder')}
              onChange={event => { setLine(event.target.value) }}
              onKeyDown={event => {
                if (event.key === 'Enter') void send(`${line}\n`)
                if (event.key === 'c' && event.ctrlKey) void send('\u0003')
              }}
            />
            <button type="button" className={css.ghostButton} disabled={closed} onClick={() => { void send(`${line}\n`) }}>
              {tt('term.send')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
