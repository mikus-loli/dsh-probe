/**
 * Install or upgrade one host's agent over SSH.
 *
 * The same artifacts the installer script would fetch are pushed from this panel
 * instead, so a host that cannot reach GitHub is still installable, and the
 * operator never has to paste a token into a shell. The remote steps mirror
 * `install.sh`: binary in place, 0600 env file, unit with the start limits, then
 * `systemctl enable --now`.
 */

import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runRemote, uploadFile } from './ssh.js'

/** Where the published builds live (same source `install.sh` uses). */
const RELEASE_BASE = 'https://github.com/mikus-loli/dsh-probe/releases/download'

/** Remote paths, kept in one place so the unit and the checks agree. */
export const REMOTE = {
  binary: '/usr/local/bin/dsh-probe-agent',
  staging: '/tmp/dsh-probe-agent.upload',
  envDir: '/etc/dsh-probe',
  envFile: '/etc/dsh-probe/agent.env',
  unit: '/etc/systemd/system/dsh-probe-agent.service',
}

/** Map `uname -m` onto the release matrix's architecture names. */
export function archForMachine(machine) {
  switch (machine.trim()) {
    case 'x86_64':
    case 'amd64': return 'amd64'
    case 'aarch64':
    case 'arm64': return 'arm64'
    case 'armv7l':
    case 'armv7': return 'arm7'
    case 'armv6l':
    case 'armv6': return 'arm6'
    case 'i386':
    case 'i486':
    case 'i586':
    case 'i686': return '386'
    default: return ''
  }
}

/**
 * Download one release asset into the panel's cache.
 *
 * Cached by name: installing ten hosts with the same architecture downloads the
 * binary once.
 * @param {string} cacheDir - panel data directory.
 * @param {string} version - agent version to fetch.
 * @param {string} arch - release architecture name.
 * @returns {Promise<{path: string}|{error: string}>}
 */
export async function fetchAsset(cacheDir, version, arch) {
  const name = `dsh-probe-agent_${version}_linux_${arch}`
  const target = join(cacheDir, 'agents', name)
  if (existsSync(target)) {
    try {
      if (statSync(target).size > 0) return { path: target }
    } catch { /* fall through and re-download */ }
  }
  try {
    mkdirSync(join(cacheDir, 'agents'), { recursive: true })
    const response = await fetch(`${RELEASE_BASE}/v${version}/${name}`, { redirect: 'follow' })
    if (!response.ok) return { error: `download ${name}: HTTP ${response.status}` }
    const buffer = Buffer.from(await response.arrayBuffer())
    if (buffer.length === 0) return { error: `download ${name}: empty body` }
    writeFileSync(target, buffer, { mode: 0o755 })
    return { path: target }
  } catch (error) {
    return { error: `download ${name}: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/** The unit body written on the target, matching what install.sh produces. */
export function unitFile() {
  return `[Unit]
Description=DSH probe agent
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=300
StartLimitBurst=6

[Service]
EnvironmentFile=${REMOTE.envFile}
ExecStart=${REMOTE.binary}
Restart=always
RestartSec=5
RestartPreventExitStatus=2

[Install]
WantedBy=multi-user.target
`
}

/**
 * Shell-quote one value for embedding in a remote script.
 * @param {string} value
 */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`
}

/**
 * Install the agent on one host.
 * @param {object} options
 * @param {import('./ssh.js').SshTarget} options.target
 * @param {string} options.cacheDir - panel data directory for the asset cache.
 * @param {string} options.version - agent version to install.
 * @param {string} options.token - this host's agent token.
 * @param {string} options.name - display name stored in the unit.
 * @param {number} options.interval - report cadence in seconds.
 * @returns {Promise<{ok: boolean, version?: string, arch?: string, log: string[], error?: string}>}
 */
export async function installOverSsh(options) {
  const { target, cacheDir, version, token, name, interval } = options
  const log = []

  const probe = await runRemote(target, 'uname -m; id -u', 20_000)
  if (!probe.ok) {
    return { ok: false, log, error: `ssh failed: ${(probe.stderr || probe.stdout).trim() || `exit ${probe.code}`}` }
  }
  const [machine = '', uid = ''] = probe.stdout.trim().split('\n')
  const arch = archForMachine(machine)
  if (arch === '') {
    return { ok: false, log, error: `unsupported architecture: ${machine.trim() || 'unknown'}` }
  }
  log.push(`connected: ${machine.trim()} (${arch}), uid ${uid.trim()}`)

  // sudo is only needed when we are not already root; an unprivileged account
  // without passwordless sudo will fail at the first write, which the log shows.
  const sudo = uid.trim() === '0' ? '' : 'sudo -n '

  const asset = await fetchAsset(cacheDir, version, arch)
  if ('error' in asset) return { ok: false, log, error: asset.error }
  log.push(`fetched ${version} for ${arch}`)

  const upload = await uploadFile(target, asset.path, REMOTE.staging)
  if (!upload.ok) {
    return { ok: false, log, error: `upload failed: ${(upload.stderr || upload.stdout).trim() || `exit ${upload.code}`}` }
  }
  log.push(`uploaded to ${REMOTE.staging}`)

  const script = [
    'set -e',
    `${sudo}install -d -m 700 ${REMOTE.envDir}`,
    `${sudo}install -m 755 ${REMOTE.staging} ${REMOTE.binary}`,
    `printf '%s\\n' ${shellQuote(`DSPROBE_SERVER=${options.server}`)} ${shellQuote(`DSPROBE_TOKEN=${token}`)} ` +
      `${shellQuote(`DSPROBE_NAME=${name}`)} ${shellQuote(`DSPROBE_INTERVAL=${interval}`)} ` +
      `| ${sudo}tee ${REMOTE.envFile} >/dev/null`,
    `${sudo}chmod 600 ${REMOTE.envFile}`,
    `${sudo}tee ${REMOTE.unit} >/dev/null <<'DSH_PROBE_UNIT'`,
    unitFile().trimEnd(),
    'DSH_PROBE_UNIT',
    `${sudo}systemctl daemon-reload`,
    `${sudo}systemctl enable dsh-probe-agent >/dev/null 2>&1 || true`,
    `${sudo}systemctl restart dsh-probe-agent`,
    'sleep 2',
    'systemctl is-active dsh-probe-agent',
    `${REMOTE.binary} --version`,
    'rm -f ' + REMOTE.staging,
  ].join('\n')

  const run = await runRemote(target, script, 180_000)
  for (const line of run.stdout.trim().split('\n')) if (line.trim() !== '') log.push(line.trim())
  if (!run.ok) {
    const detail = (run.stderr || run.stdout).trim().split('\n').slice(-3).join(' / ')
    return { ok: false, log, error: `remote install failed: ${detail || `exit ${run.code}`}` }
  }

  const reported = log.find(line => line.startsWith('dsh-probe-agent '))
  return { ok: true, log, arch, version: reported?.split(' ')[1] ?? version }
}
