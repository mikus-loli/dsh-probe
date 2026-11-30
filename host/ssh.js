/**
 * Remote installation over SSH.
 *
 * The panel already knows how to publish an agent; this is the transport that
 * removes the copy-paste step: connect to the monitored host, drop the binary
 * there, write the unit and start it.
 *
 * Deliberately built on the system `ssh`/`scp` binaries rather than an embedded
 * client: no new dependency, the operator's existing key and known-hosts setup
 * keep working, and a failure looks exactly like the one they would see in a
 * terminal. The cost is that only key authentication is supported (no sshpass),
 * which is the right default for an unattended panel anyway.
 */

import { spawn } from 'node:child_process'

/** One SSH target. */
export class SshTarget {
  /**
   * @param {object} input - address / port / user / keyPath, already validated.
   */
  constructor(input) {
    this.address = input.address
    this.port = input.port
    this.user = input.user
    this.keyPath = input.keyPath
  }

  /** `user@address`, safe to pass as a single argv element. */
  get destination() {
    return `${this.user}@${this.address}`
  }
}

/** Reject anything that could be read as an ssh option or a shell fragment. */
const ADDRESS = /^[A-Za-z0-9._:-]+$/
const USER = /^[A-Za-z0-9._-]+$/

/**
 * Validate and normalise a target.
 *
 * The address and user are passed to `ssh` as separate argv entries, so the
 * risk is not shell injection but *option* injection: a value starting with `-`
 * would be parsed as a flag. The patterns above reject that outright.
 * @param {object} input - raw values from the panel.
 * @returns {{target: SshTarget}|{error: string}}
 */
export function parseTarget(input) {
  const address = String(input?.address ?? '').trim()
  const user = String(input?.user ?? '').trim() || 'root'
  const port = Number(input?.port ?? 22)
  const keyPath = String(input?.keyPath ?? '').trim()

  if (!ADDRESS.test(address)) return { error: 'invalid ssh address' }
  if (!USER.test(user)) return { error: 'invalid ssh user' }
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: 'invalid ssh port' }
  if (keyPath !== '' && !keyPath.startsWith('/')) return { error: 'ssh key path must be absolute' }

  return { target: new SshTarget({ address, port, user, keyPath }) }
}

/** Base argv shared by ssh and scp, so both fail the same way. */
function commonArgs(target) {
  const args = [
    // Never block asking for a password: an unattended panel cannot answer.
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=10',
  ]
  if (target.keyPath !== '') args.push('-i', target.keyPath)
  return args
}

/**
 * Run one probe/command over SSH and collect its output.
 * @param {SshTarget} target
 * @param {string} command - remote command; executed by the login shell.
 * @param {number} [timeoutMs]
 * @returns {Promise<{ok: boolean, code: number, stdout: string, stderr: string}>}
 */
export function runRemote(target, command, timeoutMs = 120_000) {
  return exec('ssh', [
    ...commonArgs(target),
    '-p', String(target.port),
    '--',
    target.destination,
    command,
  ], timeoutMs)
}

/**
 * Copy one local file to the host.
 * @param {SshTarget} target
 * @param {string} localPath
 * @param {string} remotePath
 * @returns {Promise<{ok: boolean, code: number, stdout: string, stderr: string}>}
 */
export function uploadFile(target, localPath, remotePath) {
  return exec('scp', [
    ...commonArgs(target),
    '-P', String(target.port),
    '--',
    localPath,
    `${target.destination}:${remotePath}`,
  ], 180_000)
}

/**
 * Spawn one command, capturing stdout/stderr with a hard timeout.
 * @param {string} file
 * @param {string[]} args
 * @param {number} timeoutMs
 */
function exec(file, args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false

    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish({ ok: false, code: -1, stdout, stderr: `${stderr}\ntimed out after ${timeoutMs}ms` })
    }, timeoutMs)

    child.stdout?.on('data', chunk => { stdout += String(chunk).slice(0, 16_000) })
    child.stderr?.on('data', chunk => { stderr += String(chunk).slice(0, 16_000) })
    child.on('error', error => {
      finish({ ok: false, code: -1, stdout, stderr: `${stderr}\n${error.message}` })
    })
    child.on('close', code => {
      finish({ ok: code === 0, code: code ?? -1, stdout, stderr })
    })
  })
}
