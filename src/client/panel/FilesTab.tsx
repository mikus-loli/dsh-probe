/**
 * Remote file browser.
 *
 * Every operation is a round trip (the agent answers on a later report), so the
 * UI states that explicitly and shows a spinner instead of pretending it is
 * local. Paths are absolute; the listing carries its own parent so the breadcrumb
 * is derived from the server, not from string surgery in the browser.
 */
import { useCallback, useEffect, useState } from 'react'
import type { ProbeApi, ProbeFileEntry, ProbeFileOp, ProbeHost } from '../api'
import { bytes } from './format'
import { errorMessage, tt } from './helpers'
import css from './panel.module.css'

/** How often to poll a pending operation. */
const POLL_MS = 1200

/** Format a size for the listing. */
function size(entry: ProbeFileEntry): string {
  if (entry.isDir) return '—'
  return bytes(entry.size)
}

/** Format a modification time. */
function when(at: number): string {
  return new Date(at).toLocaleString()
}

/** The section. */
export function FilesTab({ api, hosts }: { api: ProbeApi; hosts: ProbeHost[] }) {
  const [hostId, setHostId] = useState(hosts[0]?.id ?? '')
  const [path, setPath] = useState('/root')
  const [entries, setEntries] = useState<ProbeFileEntry[]>([])
  const [parent, setParent] = useState('/')
  const [viewing, setViewing] = useState<{ path: string; content: string } | null>(null)
  const [editing, setEditing] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState<string | null>(null)
  const [matches, setMatches] = useState<Array<{ name: string; path: string; isDir: boolean; line?: number; text?: string }>>([])

  /** Run one operation and wait for the agent's answer. */
  const run = useCallback(async (op: string, args: Record<string, unknown>): Promise<ProbeFileOp | null> => {
    setBusy(true)
    setError(null)
    try {
      const request = await api.submitFileOp(hostId, op, args)
      setPending(request.id)
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, POLL_MS))
        const status = await api.fileOpStatus(hostId, request.id)
        if (status.state !== 'pending') {
          setPending(null)
          if (status.state === 'failed') setError(status.error ?? tt('files.failed'))
          return status
        }
      }
      setError(tt('files.timeout'))
      return null
    } catch (cause) {
      setError(errorMessage(cause))
      return null
    } finally {
      setPending(null)
      setBusy(false)
    }
  }, [api, hostId])

  /** Open one directory. */
  const browse = useCallback(async (target: string): Promise<void> => {
    const result = await run('list', { path: target })
    if (result?.result?.entries !== undefined) {
      setEntries(result.result.entries)
      setPath(result.result.path ?? target)
      setParent(result.result.parent ?? '/')
    }
  }, [run])

  useEffect(() => { void browse(path) }, [hostId]) // eslint-disable-line react-hooks/exhaustive-deps

  const openFile = async (entry: ProbeFileEntry): Promise<void> => {
    const target = `${path.replace(/\/$/, '')}/${entry.name}`
    const result = await run('read', { path: target })
    if (result?.result?.content !== undefined) {
      // The agent sends base64 so binaries survive the hop; decode as UTF-8 here.
      const decoded = new TextDecoder().decode(
        Uint8Array.from(atob(result.result.content), char => char.charCodeAt(0)),
      )
      setViewing({ path: target, content: decoded })
      setEditing(decoded)
    }
  }

  const save = async (): Promise<void> => {
    if (viewing === null) return
    const encoded = btoa(unescape(encodeURIComponent(editing)))
    const result = await run('write', { path: viewing.path, content: encoded })
    if (result?.state === 'done') {
      setViewing({ path: viewing.path, content: editing })
      await browse(path)
    }
  }

  const remove = async (entry: ProbeFileEntry): Promise<void> => {
    const target = `${path.replace(/\/$/, '')}/${entry.name}`
    if (!window.confirm(tt('files.confirmDelete', { name: entry.name }))) return
    await run('delete', { path: target })
    await browse(path)
  }

  /** Full path of one listing row. */
  const fullPath = (entry: ProbeFileEntry): string => `${path.replace(/\/$/, '')}/${entry.name}`

  /** Rename: a move within the same directory. */
  const rename = async (entry: ProbeFileEntry): Promise<void> => {
    const name = window.prompt(tt('files.renameTo'), entry.name)
    if (name === null || name.trim() === '' || name === entry.name) return
    await run('move', { source: fullPath(entry), destination: `${path.replace(/\/$/, '')}/${name.trim()}` })
    await browse(path)
  }

  /** Duplicate a file next to itself. */
  const duplicate = async (entry: ProbeFileEntry): Promise<void> => {
    if (entry.isDir) return
    const name = window.prompt(tt('files.copyTo'), `${entry.name}.copy`)
    if (name === null || name.trim() === '') return
    await run('copy', { source: fullPath(entry), destination: `${path.replace(/\/$/, '')}/${name.trim()}` })
    await browse(path)
  }

  /** Change permissions from an octal mode. */
  const chmod = async (entry: ProbeFileEntry): Promise<void> => {
    const mode = window.prompt(tt('files.chmodTo'), '0644')
    if (mode === null || mode.trim() === '') return
    await run('chmod', { path: fullPath(entry), mode: mode.trim() })
    await browse(path)
  }

  /** Change ownership by user and group name. */
  const chown = async (entry: ProbeFileEntry): Promise<void> => {
    const owner = window.prompt(tt('files.chownPrompt'), 'root:root')
    if (owner === null || owner.trim() === '') return
    const [userName, groupName] = owner.split(':')
    const args: Record<string, unknown> = { path: fullPath(entry) }
    if (userName !== undefined && userName.trim() !== '') args.owner = userName.trim()
    if (groupName !== undefined && groupName.trim() !== '') args.group = groupName.trim()
    await run('chown', args)
    await browse(path)
  }

  /** Search names, or file contents, below the current directory. */
  const search = async (): Promise<void> => {
    const query = window.prompt(tt('files.searchPrompt'))
    if (query === null || query.trim() === '') return
    const byContent = window.confirm(tt('files.searchContentAsk'))
    const result = await run('search', { path, query: query.trim(), content: byContent })
    const matches = result?.result?.matches
    if (Array.isArray(matches)) {
      setMatches(matches.map(item => ({
        name: String(item.name ?? ''),
        path: String(item.path ?? ''),
        isDir: item.isDir === true,
        line: typeof item.line === 'number' ? item.line : undefined,
        text: typeof item.text === 'string' ? item.text : undefined,
      })))
    }
  }

  const makeDir = async (): Promise<void> => {
    const name = window.prompt(tt('files.newDirName'))
    if (name === null || name.trim() === '') return
    await run('mkdir', { path: `${path.replace(/\/$/, '')}/${name.trim()}` })
    await browse(path)
  }

  return (
    <div className={css.tabBody}>
      <div className={css.section}>
        {error !== null && <div className={css.errorBar}>{tt('error.action', { message: error })}</div>}
        <div className={css.sectionHeader}>
          <span className={css.sectionTitle}>{tt('files.title')}</span>
          <span className={css.sectionHint}>{tt('files.desc')}</span>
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
          <label className={css.field}>
            <span className={css.fieldLabel}>{tt('files.path')}</span>
            <input
              className={css.input}
              value={path}
              spellCheck={false}
              onChange={event => { setPath(event.target.value) }}
              onKeyDown={event => { if (event.key === 'Enter') void browse(path) }}
            />
          </label>
        </div>

        <div className={css.saveRow}>
          <button type="button" className={css.ghostButton} disabled={busy} onClick={() => { void browse(path) }}>
            {tt('files.go')}
          </button>
          <button type="button" className={css.ghostButton} disabled={busy} onClick={() => { void browse(parent) }}>
            {tt('files.up')}
          </button>
          <button type="button" className={css.ghostButton} disabled={busy} onClick={() => { void makeDir() }}>
            {tt('files.newDir')}
          </button>
          <button type="button" className={css.ghostButton} disabled={busy} onClick={() => { void search() }}>
            {tt('files.search')}
          </button>
          <span className={css.hint}>
            {pending !== null ? tt('files.working') : tt('files.roundTrip')}
          </span>
        </div>

        <div className={css.tableWrap}>
          <table className={`${css.table} ${css.stackTable}`}>
            <thead>
              <tr>
                <th>{tt('files.name')}</th>
                <th>{tt('files.size')}</th>
                <th>{tt('files.mode')}</th>
                <th>{tt('files.modified')}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {entries.map(entry => (
                <tr key={entry.name}>
                  <td data-label={tt('files.name')} className={css.stackPrimary}>
                    <button
                      type="button"
                      className={css.fileName}
                      onClick={() => { void (entry.isDir ? browse(`${path.replace(/\/$/, '')}/${entry.name}`) : openFile(entry)) }}
                    >
                      <span className={css.fileGlyph} aria-hidden="true">
                        {entry.isDir
                          ? (
                            <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
                              <path d="M1.8 4.2h4.1l1.3 1.6h7v6.4a1 1 0 0 1-1 1H2.8a1 1 0 0 1-1-1z" />
                            </svg>
                          )
                          : (
                            <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
                              <path d="M3.6 1.8h5.2l3.6 3.6v8.8a.9.9 0 0 1-.9.9H3.6a.9.9 0 0 1-.9-.9V2.7a.9.9 0 0 1 .9-.9z" />
                              <path d="M8.6 1.9v3.7h3.7" />
                            </svg>
                          )}
                      </span>
                      {entry.name}
                    </button>
                  </td>
                  <td className={css.mono} data-label={tt('files.size')}>{size(entry)}</td>
                  <td className={css.mono} data-label={tt('files.mode')}>{entry.mode}</td>
                  <td className={css.mono} data-label={tt('files.modified')}>{when(entry.modTime)}</td>
                  <td className={`${css.rowOpen} ${css.rowActions}`} data-label="">
                    <div className={css.actionGroup}>
                    <button type="button" className={css.linkButton} onClick={() => { void rename(entry) }}>
                      {tt('files.rename')}
                    </button>
                    {!entry.isDir && (
                      <button type="button" className={css.linkButton} onClick={() => { void duplicate(entry) }}>
                        {tt('files.copy')}
                      </button>
                    )}
                    <button type="button" className={css.linkButton} onClick={() => { void chmod(entry) }}>
                      {tt('files.chmod')}
                    </button>
                    <button type="button" className={css.linkButton} onClick={() => { void chown(entry) }}>
                      {tt('files.chown')}
                    </button>
                    <button type="button" className={css.linkButton} onClick={() => { void remove(entry) }}>
                      {tt('action.delete')}
                    </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {entries.length === 0 && !busy && <p className={css.muted}>{tt('files.empty')}</p>}
      </div>

      {matches.length > 0 && (
        <div className={css.section}>
          <div className={css.sectionHeader}>
            <span className={css.sectionTitle}>{tt('files.searchResults', { count: matches.length })}</span>
            <button type="button" className={css.ghostButton} onClick={() => { setMatches([]) }}>{tt('action.close')}</button>
          </div>
          <div className={css.tableWrap}>
            <table className={`${css.table} ${css.stackTable}`}>
              <tbody>
                {matches.map(match => (
                  <tr key={`${match.path}:${match.line ?? 0}`}>
                    <td data-label={tt('files.name')} className={css.stackPrimary}>
                      <button
                        type="button"
                        className={css.fileName}
                        onClick={() => {
                          if (match.isDir) { void browse(match.path); return }
                          setPath(match.path.replace(/\/[^/]*$/, '') || '/')
                          void browse(match.path.replace(/\/[^/]*$/, '') || '/')
                        }}
                      >
                        {match.name}
                      </button>
                    </td>
                    <td className={css.mono} data-label="path">{match.path}</td>
                    <td className={css.mono} data-label="line">{match.line === undefined ? '' : `:${match.line}`}</td>
                    <td className={css.muted} data-label="text">{match.text ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {viewing !== null && (
        <div className={css.section}>
          <div className={css.sectionHeader}>
            <span className={css.sectionTitle}>{viewing.path}</span>
            <div className={css.saveRow}>
              <button type="button" className={css.ghostButton} onClick={() => { setViewing(null) }}>{tt('action.close')}</button>
              <button type="button" className={css.primaryButton} disabled={busy} onClick={() => { void save() }}>
                {tt('action.save')}
              </button>
            </div>
          </div>
          <textarea
            className={css.fileEditor}
            value={editing}
            spellCheck={false}
            onChange={event => { setEditing(event.target.value) }}
          />
          <p className={css.hint}>{tt('files.writeHint')}</p>
        </div>
      )}
    </div>
  )
}
