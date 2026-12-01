/**
 * Audit trail, ported from Komari's `database/auditlog`.
 *
 * Remote control is powerful: a command, a shell or a file write happens as the
 * agent's user, and the operator who asked for it is the only record of why. The
 * panel therefore writes one line for every mutating action — who, what, on
 * which host, with which arguments — and keeps a bounded window of them on disk.
 *
 * Two rules from upstream matter:
 *
 * - **Only mutations are recorded.** Reads are not audited: they would bury the
 *   interesting lines, and a read leaves no state behind.
 * - **Secrets are redacted before writing.** A command line often carries a
 *   password or a token (`psql "postgres://u:p@h/db"`, `--password=x`), and an
 *   audit log is exactly the file an attacker reads afterwards.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** How many entries the panel keeps readable. */
const DEFAULT_LIMIT = 500

/** Rotate once the file passes this size, keeping one previous generation. */
const MAX_BYTES = 2 * 1024 * 1024

/** What a redacted value looks like in the log. */
const REDACTED = '[REDACTED]'

/**
 * Patterns that carry a credential. Ordered most specific first: a
 * `postgres://user:pass@host` URL must be handled before the bare `password=`
 * rule so the substitution does not leave a fragment behind.
 */
const SECRET_PATTERNS = [
  // URLs with inline credentials: scheme://user:secret@host
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+):[^\s/@]+@/gi, `$1:${REDACTED}@`],
  // --password=..., --token=..., --secret=..., --api-key=...
  [/(--?(?:password|passwd|pwd|token|secret|api[-_]?key|access[-_]?key|private[-_]?key)[=\s]+)("[^"]*"|'[^']*'|\S+)/gi, `$1${REDACTED}`],
  // password=..., token=..., secret=...
  [/\b(password|passwd|pwd|token|secret|api[-_]?key|access[-_]?key|private[-_]?key)\s*=\s*("[^"]*"|'[^']*'|\S+)/gi, `$1=${REDACTED}`],
  // Authorization headers, in case a command is a curl invocation.
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  // An exported private key block.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, `-----BEGIN PRIVATE KEY-----${REDACTED}-----END PRIVATE KEY-----`],
]

/**
 * Replace credentials in free text.
 * @param {string} text
 * @returns {string} the same text with secrets masked.
 */
export function redact(text) {
  if (typeof text !== 'string' || text === '') return ''
  let out = text
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  return out
}

/**
 * The audit log for one data directory.
 *
 * Entries are newline-delimited JSON so a truncated tail only loses the last
 * line, and the file rotates by size rather than by date: a busy panel should not
 * be able to fill the disk with its own history.
 */
export class AuditLog {
  /**
   * @param options.root - directory holding `audit.log`.
   * @param options.limit - how many entries `read()` returns.
   */
  constructor(options) {
    this.root = options.root
    this.limit = Number.isFinite(options.limit) && options.limit > 0 ? options.limit : DEFAULT_LIMIT
    this.file = join(this.root, 'audit.log')
  }

  /** Append one entry, rotating first if the file has grown too large. */
  #append(entry) {
    try {
      mkdirSync(this.root, { recursive: true, mode: 0o700 })
      if (existsSync(this.file) && statSync(this.file).size > MAX_BYTES) {
        renameSync(this.file, `${this.file}.1`)
      }
      appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
    } catch {
      // Auditing must never break the action it describes: a full disk or a
      // read-only home is a problem to report elsewhere, not to fail a chmod on.
    }
  }

  /**
   * Record one action.
   * @param entry - `{action, actor, host, hostId, target, detail, outcome}`.
   * @returns the stored entry.
   */
  record(entry) {
    const stored = {
      at: Date.now(),
      action: String(entry.action ?? 'unknown'),
      actor: String(entry.actor ?? 'unknown'),
      host: entry.host === undefined ? undefined : String(entry.host),
      hostId: entry.hostId === undefined ? undefined : String(entry.hostId),
      target: redact(String(entry.target ?? '')),
      detail: redact(String(entry.detail ?? '')),
      outcome: entry.outcome === undefined ? 'accepted' : String(entry.outcome),
    }
    this.#append(stored)
    return stored
  }

  /**
   * Read the newest entries.
   * @param options.limit - how many to return, newest last.
   * @param options.hostId - only entries for one host.
   */
  read(options = {}) {
    const limit = Number.isFinite(options.limit) && options.limit > 0 ? options.limit : this.limit
    let raw
    try {
      raw = readFileSync(this.file, 'utf8')
    } catch {
      return []
    }
    const entries = []
    for (const line of raw.split('\n')) {
      if (line === '') continue
      try {
        const parsed = JSON.parse(line)
        if (options.hostId !== undefined && parsed?.hostId !== options.hostId) continue
        entries.push(parsed)
      } catch {
        // A half-written last line is expected after a crash; skip it.
      }
    }
    return entries.slice(-limit)
  }

  /** Forget the history (the operator asked for it). */
  clear() {
    try {
      renameSync(this.file, `${this.file}.cleared`)
    } catch {
      // Nothing to clear.
    }
  }
}
