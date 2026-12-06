/**
 * Remote file browser.
 *
 * Every operation is a round trip (the agent answers on a later report), so the
 * UI states that explicitly and shows a spinner instead of pretending it is
 * local. Paths are absolute; the listing carries its own parent so the breadcrumb
 * is derived from the server, not from string surgery in the browser.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { ProbeApi, ProbeFileEntry, ProbeFileOp, ProbeHost } from '../api'
import { bytes } from './format'
import { errorMessage, tt } from './helpers'
import css from './panel.module.css'

/** How often to poll a pending operation. */
const POLL_MS = 1200

/**
 * One transfer window. The agent refuses anything wider, and base64 inflates it
 * to ~2.7 MiB on the wire — under the 4 MiB body cap on both planes.
 */
const CHUNK_BYTES = 2 * 1024 * 1024

/** Windows kept in flight at once. The agent runs each operation in its own
 * goroutine, so a transfer is limited by the round trip, not by the host. */
const PARALLEL = 4

/** Above this a file opens as a download, not in a textarea. */
const EDIT_LIMIT = 512 * 1024

/** Base64 one window without blowing the argument stack on a big spread. */
function toBase64(data: Uint8Array): string {
  let binary = ''
  const stride = 0x8000
  for (let index = 0; index < data.length; index += stride) {
    binary += String.fromCharCode(...data.subarray(index, index + stride))
  }
  return btoa(binary)
}

/** Decode one base64 window. */
function fromBase64(value: string): Uint8Array {
  return Uint8Array.from(atob(value), character => character.charCodeAt(0))
}

/**
 * Run `worker` over `items` with at most `limit` in flight, keeping the results
 * in the original order. A transfer is many small round trips, so a pool is what
 * turns a 100 MiB download from five minutes into thirty seconds.
 */
async function mapLimit<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let cursor = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await worker(items[index] as T)
    }
  })
  await Promise.all(runners)
  return results
}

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
  const [transfer, setTransfer] = useState<{ done: number; total: number } | null>(null)
  const cancelRef = useRef(false)
  const uploadRef = useRef<HTMLInputElement | null>(null)
  const [matches, setMatches] = useState<Array<{ name: string; path: string; isDir: boolean; line?: number; text?: string }>>([])

  /**
   * Submit one operation and wait for the agent's answer. No UI state: a
   * transfer runs several of these at once and reports progress instead.
   */
  const execute = useCallback(async (op: string, args: Record<string, unknown>): Promise<ProbeFileOp | null> => {
    const request = await api.submitFileOp(hostId, op, args)
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, attempt < 3 ? 400 : POLL_MS))
      if (cancelRef.current) return null
      const status = await api.fileOpStatus(hostId, request.id)
      if (status.state !== 'pending') return status
    }
    return null
  }, [api, hostId])

  /** Run one operation and wait for the agent's answer. */
  const run = useCallback(async (op: string, args: Record<string, unknown>): Promise<ProbeFileOp | null> => {
    setBusy(true)
    setError(null)
    try {
      setPending(op)
      const status = await execute(op, args)
      if (status === null) setError(tt('files.timeout'))
      else if (status.state === 'failed') setError(status.error ?? tt('files.failed'))
      return status
    } catch (cause) {
      setError(errorMessage(cause))
      return null
    } finally {
      setPending(null)
      setBusy(false)
    }
  }, [execute])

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

  /**
   * Read a whole file, one window at a time.
   *
   * Windows are fetched in parallel but concatenated in order, so the result is
   * byte-identical to a single read. The first window alone decides the size,
   * which is why it is fetched before the pool is sized.
   */
  const readAll = useCallback(async (target: string): Promise<{ data: Uint8Array; total: number } | null> => {
    // Deliberately not `run`: it toggles `busy`, and a transfer clears that once
    // in its own caller rather than having it flicker off between windows.
    const first = await execute('read', { path: target, offset: 0, size: CHUNK_BYTES })
    if (first?.result?.content === undefined) throw new Error(first?.error ?? tt('files.failed'))
    const head = first.result
    const total = head.total ?? head.size ?? 0
    const chunks: Uint8Array[] = [fromBase64(head.content)]
    const offsets: number[] = []
    for (let offset = head.next ?? head.content.length; offset < total; offset += CHUNK_BYTES) {
      offsets.push(offset)
    }
    setTransfer({ done: 1, total: offsets.length + 1 })
    if (offsets.length > 0) {
      const rest = await mapLimit(offsets, PARALLEL, async offset => {
        const part = await execute('read', { path: target, offset, size: CHUNK_BYTES })
        if (part?.result?.content === undefined) throw new Error(part?.error ?? tt('files.failed'))
        setTransfer(current => (current === null ? null : { ...current, done: current.done + 1 }))
        return fromBase64(part.result.content)
      })
      for (const chunk of rest) chunks.push(chunk)
    }
    const data = new Uint8Array(total)
    let at = 0
    for (const chunk of chunks) {
      data.set(chunk, at)
      at += chunk.length
    }
    return { data: data.subarray(0, at), total }
  }, [execute])

  const openFile = async (entry: ProbeFileEntry): Promise<void> => {
    const target = `${path.replace(/\/$/, '')}/${entry.name}`
    if (entry.size > EDIT_LIMIT) {
      await downloadFile(target, entry.name, entry.size)
      return
    }
    setBusy(true)
    setError(null)
    try {
      const loaded = await readAll(target)
      if (loaded === null) return
      // The agent sends base64 so binaries survive the hop; decode as UTF-8 here.
      const decoded = new TextDecoder().decode(loaded.data)
      setViewing({ path: target, content: decoded })
      setEditing(decoded)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  /**
   * Upload one buffer as a sequence of windows.
   *
   * The first window truncates and creates the file; later windows seek and
   * write in place, so they must not race the truncate. After the first has
   * landed the stragglers are independent — each writes its own byte range.
   */
  const sendBytes = useCallback(async (target: string, bytes: Uint8Array): Promise<void> => {
    const windows: Array<{ offset: number; end: number }> = []
    for (let offset = 0; offset < bytes.length; offset += CHUNK_BYTES) {
      windows.push({ offset, end: Math.min(offset + CHUNK_BYTES, bytes.length) })
    }
    setTransfer({ done: 0, total: Math.max(windows.length, 1) })
    const send = async (offset: number, end: number): Promise<void> => {
      const args: Record<string, unknown> = { path: target, offset, content: toBase64(bytes.subarray(offset, end)) }
      if (bytes.length > 0) args.total = bytes.length
      const status = await execute('write', args)
      setTransfer(current => (current === null ? null : { ...current, done: current.done + 1 }))
      if (status === null || status.state !== 'done') throw new Error(status?.error ?? tt('files.failed'))
    }
    const [head, ...rest] = windows
    if (head === undefined) await send(0, 0)
    else {
      await send(head.offset, head.end)
      await mapLimit(rest, PARALLEL, async window => {
        await send(window.offset, window.end)
        return null
      })
    }
  }, [execute])

  const save = async (): Promise<void> => {
    if (viewing === null) return
    setBusy(true)
    setError(null)
    try {
      await sendBytes(viewing.path, new TextEncoder().encode(editing))
      setViewing({ path: viewing.path, content: editing })
      await browse(path)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setTransfer(null)
      setBusy(false)
    }
  }

  /** Fetch a file in windows and hand it to the browser as a download. */
  const downloadFile = async (target: string, name: string, knownSize: number): Promise<void> => {
    setBusy(true)
    setError(null)
    setTransfer({ done: 0, total: 0 })
    try {
      const loaded = await readAll(target)
      if (loaded === null) return
      const blob = new Blob([loaded.data], { type: 'application/octet-stream' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = name
      document.body.appendChild(link)
      link.click()
      link.remove()
      URL.revokeObjectURL(url)
      if (knownSize !== loaded.total) setError(tt('files.shortRead', { got: loaded.total, want: knownSize }))
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setTransfer(null)
      setBusy(false)
    }
  }

  /** Pick a local file and upload it next to the current directory. */
  const uploadFile = async (file: File): Promise<void> => {
    const target = `${path.replace(/\/$/, '')}/${file.name}`
    setBusy(true)
    setError(null)
    try {
      await sendBytes(target, new Uint8Array(await file.arrayBuffer()))
      await browse(path)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setTransfer(null)
      setBusy(false)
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
          <button type="button" className={css.ghostButton} disabled={busy} onClick={() => { uploadRef.current?.click() }}>
            {tt('files.upload')}
          </button>
          <input
            ref={uploadRef}
            type="file"
            className={css.hiddenInput}
            onChange={event => {
              const picked = event.target.files?.[0]
              event.target.value = ''
              if (picked !== undefined) void uploadFile(picked)
            }}
          />
          <span className={css.hint}>
            {transfer !== null && transfer.total > 0
              ? tt('files.transfer', { done: transfer.done, total: transfer.total })
              : pending !== null ? tt('files.working') : tt('files.roundTrip')}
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
                      <>
                        <button type="button" className={css.linkButton} onClick={() => { void duplicate(entry) }}>
                          {tt('files.copy')}
                        </button>
                        <button
                          type="button"
                          className={css.linkButton}
                          onClick={() => { void downloadFile(fullPath(entry), entry.name, entry.size) }}
                        >
                          {tt('files.download')}
                        </button>
                      </>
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
          <p className={css.hint}>{tt('files.writeHint', { size: bytes(CHUNK_BYTES) })}</p>
        </div>
      )}
    </div>
  )
}
