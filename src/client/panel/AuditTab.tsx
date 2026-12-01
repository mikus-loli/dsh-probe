/**
 * The audit trail, as a page.
 *
 * Remote control runs as the agent's user, so this is the record of who asked for
 * what: commands, terminal sessions, and every file mutation. Reads are not here
 * on purpose — they would bury the lines that matter, which is the same line
 * Komari draws.
 */
import { useCallback, useEffect, useState } from 'react'
import type { ProbeApi, ProbeAuditEntry, ProbeHost } from '../api'
import { errorMessage, tt } from './helpers'
import css from './panel.module.css'

/** How often the page refreshes while it is open. */
const REFRESH_MS = 5000

/** One action's colour, so a destructive line stands out without reading it. */
function tone(action: string): string | undefined {
  if (action === 'exec' || action === 'terminal.open') return css.auditExec
  if (action === 'file.delete' || action === 'file.chmod' || action === 'file.chown') return css.auditDanger
  return undefined
}

/** The section. */
export function AuditTab({ api, hosts }: { api: ProbeApi; hosts: ProbeHost[] }) {
  const [entries, setEntries] = useState<ProbeAuditEntry[]>([])
  const [hostId, setHostId] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async (): Promise<void> => {
    try {
      const result = await api.auditLog(hostId === '' ? {} : { hostId })
      setEntries(result.entries)
      setError(null)
    } catch (cause) {
      setError(errorMessage(cause))
    }
  }, [api, hostId])

  useEffect(() => {
    void load()
    const timer = setInterval(() => { void load() }, REFRESH_MS)
    return () => clearInterval(timer)
  }, [load])

  const clear = async (): Promise<void> => {
    if (!window.confirm(tt('audit.confirmClear'))) return
    setBusy(true)
    try {
      await api.clearAudit()
      await load()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  // Newest first: an operator opening this page wants the last thing that ran.
  const ordered = [...entries].reverse()

  return (
    <div className={css.tabBody}>
      <div className={css.section}>
        {error !== null && <div className={css.errorBar}>{tt('error.action', { message: error })}</div>}
        <div className={css.sectionHeader}>
          <span className={css.sectionTitle}>{tt('audit.title')}</span>
          <span className={css.sectionHint}>{tt('audit.desc')}</span>
        </div>

        <div className={css.fieldRow}>
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('remote.host')}</span>
            <select className={css.input} value={hostId} onChange={event => { setHostId(event.target.value) }}>
              <option value="">{tt('audit.allHosts')}</option>
              {hosts.map(candidate => (
                <option key={candidate.id} value={candidate.id}>{candidate.name}</option>
              ))}
            </select>
          </label>
        </div>

        <div className={css.saveRow}>
          <button type="button" className={css.ghostButton} disabled={busy} onClick={() => { void load() }}>
            {tt('audit.refresh')}
          </button>
          <button type="button" className={css.ghostButton} disabled={busy || entries.length === 0} onClick={() => { void clear() }}>
            {tt('audit.clear')}
          </button>
          <span className={css.hint}>{tt('audit.retention')}</span>
        </div>

        {ordered.length === 0
          ? <p className={css.muted}>{tt('audit.empty')}</p>
          : (
            <div className={css.tableWrap}>
              <table className={`${css.table} ${css.stackTable}`}>
                <thead>
                  <tr>
                    <th>{tt('audit.when')}</th>
                    <th>{tt('audit.action')}</th>
                    <th>{tt('audit.actor')}</th>
                    <th>{tt('audit.host')}</th>
                    <th>{tt('audit.target')}</th>
                  </tr>
                </thead>
                <tbody>
                  {ordered.map((entry, index) => (
                    <tr key={`${entry.at}-${index}`}>
                      <td className={`${css.mono} ${css.stackPrimary}`} data-label={tt('audit.when')}>
                        {new Date(entry.at).toLocaleString()}
                      </td>
                      <td className={css.mono} data-label={tt('audit.action')}>
                        <span className={tone(entry.action)}>{entry.action}</span>
                      </td>
                      <td className={css.mono} data-label={tt('audit.actor')}>{entry.actor}</td>
                      <td className={css.mono} data-label={tt('audit.host')}>{entry.host ?? entry.hostId ?? ''}</td>
                      <td className={css.auditTarget} data-label={tt('audit.target')}>
                        {entry.target}
                        {entry.detail !== '' && <span className={css.auditDetail}>{entry.detail}</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </div>
    </div>
  )
}
