/**
 * Remote command console.
 *
 * The agent dials out, so a command is queued and answered on a later report:
 * expect up to two report intervals of latency, which the section states plainly
 * rather than pretending it is instant. Output is kept per request so an
 * operator can scroll back through what they ran.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ProbeApi, ProbeCommand, ProbeHost } from '../api'
import { errorMessage, tt } from './helpers'
import css from './panel.module.css'

/** How often to poll for a pending command's output. */
const POLL_MS = 1500

/** Format one timestamp. */
function clock(at: number | undefined): string {
  return at === undefined ? '' : new Date(at).toLocaleTimeString()
}

/** The section. */
export function RemoteTab({ api, hosts }: { api: ProbeApi; hosts: ProbeHost[] }) {
  const [hostId, setHostId] = useState(hosts[0]?.id ?? '')
  const [command, setCommand] = useState('')
  const [items, setItems] = useState<ProbeCommand[]>([])
  const [error, setError] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const endRef = useRef<HTMLDivElement | null>(null)

  const host = hosts.find(candidate => candidate.id === hostId)

  const load = useCallback(async (): Promise<void> => {
    if (hostId === '') return
    try {
      setItems(await api.listCommands(hostId))
      setError(null)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }, [api, hostId])

  useEffect(() => { void load() }, [load])

  // Poll only while something is outstanding, so an idle console is quiet.
  useEffect(() => {
    const pending = items.some(item => item.state === 'pending')
    if (!pending) return undefined
    const timer = setInterval(() => { void load() }, POLL_MS)
    return () => clearInterval(timer)
  }, [items, load])

  const run = async (): Promise<void> => {
    const text = command.trim()
    if (text === '' || hostId === '') return
    setSending(true)
    setError(null)
    try {
      await api.runCommand(hostId, text)
      setCommand('')
      await load()
      endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setSending(false)
    }
  }

  return (
    <div className={css.tabBody}>
      <div className={css.section}>
        {error !== null && <div className={css.errorBar}>{tt('error.action', { message: error })}</div>}
        <div className={css.sectionHeader}>
          <span className={css.sectionTitle}>{tt('remote.title')}</span>
          <span className={css.sectionHint}>{tt('remote.desc')}</span>
        </div>

        <div className={css.fieldRow}>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('remote.host')}</span>
            <select className={css.input} value={hostId} onChange={event => { setHostId(event.target.value) }}>
              {hosts.map(candidate => (
                <option key={candidate.id} value={candidate.id}>{candidate.name}</option>
              ))}
            </select>
          </label>
        </div>

        <div className={css.remoteInput}>
          <span className={css.remotePrompt} aria-hidden="true">$</span>
          <input
            className={css.remoteField}
            value={command}
            placeholder={host === undefined ? '' : `${host.name}: uname -a`}
            spellCheck={false}
            onChange={event => { setCommand(event.target.value) }}
            onKeyDown={event => { if (event.key === 'Enter') void run() }}
          />
          <button type="button" className={css.primaryButton} disabled={sending || command.trim() === ''} onClick={() => { void run() }}>
            {sending ? tt('remote.sending') : tt('remote.run')}
          </button>
        </div>
        <p className={css.hint}>{tt('remote.hint')}</p>

        {items.length > 0 && (
          <div className={css.saveRow}>
            <button type="button" className={css.ghostButton} onClick={() => { void api.clearCommands(hostId).then(load) }}>
              {tt('remote.clear')}
            </button>
          </div>
        )}
      </div>

      {items.length === 0
        ? <p className={css.muted}>{tt('remote.empty')}</p>
        : (
          <div className={css.commandLog}>
            {[...items].reverse().map(item => (
              <div key={item.id} className={css.commandEntry} data-state={item.state}>
                <div className={css.commandHead}>
                  <span className={css.commandPrompt}>$</span>
                  <code className={css.commandLine}>{item.command}</code>
                  <span className={css.commandMeta}>
                    {item.state === 'pending'
                      ? tt('remote.pending')
                      : `${tt('remote.exit', { code: item.code ?? -1 })} · ${clock(item.endedAt)}`}
                  </span>
                </div>
                {item.stdout !== undefined && item.stdout !== '' && (
                  <pre className={css.commandOut}>{item.stdout}</pre>
                )}
                {item.stderr !== undefined && item.stderr !== '' && (
                  <pre className={`${css.commandOut} ${css.commandErr}`}>{item.stderr}</pre>
                )}
              </div>
            ))}
            <div ref={endRef} />
          </div>
        )}
    </div>
  )
}
