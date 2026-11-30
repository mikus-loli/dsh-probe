/**
 * The installer's systemd unit is written by an *unquoted* heredoc, because the
 * binary path has to expand into ExecStart. That makes every backtick inside the
 * block a command substitution — one comment containing `systemctl status` once
 * pasted the whole status output, cgroup tree included, into the unit file.
 * These tests keep that class of bug out.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { join } from 'node:path'
import { ROOT } from './helpers.mjs'

const installer = readFileSync(join(ROOT, 'install.sh'), 'utf8')

/** The body of the unit heredoc, without its delimiters. */
function unitBlock() {
  const start = installer.indexOf('<<UNIT')
  assert.ok(start >= 0, 'the unit heredoc is missing')
  const bodyStart = installer.indexOf('\n', start) + 1
  const end = installer.indexOf('\nUNIT\n', bodyStart)
  assert.ok(end > bodyStart, 'the unit heredoc is not terminated')
  return installer.slice(bodyStart, end)
}

test('the unit heredoc never carries a backtick', () => {
  const block = unitBlock()
  const offenders = block.split('\n').filter(line => line.includes('`'))
  assert.deepEqual(offenders, [], 'a backtick in the unquoted heredoc runs a command at install time')
})

test('the unit heredoc still expands the install path', () => {
  assert.match(unitBlock(), /^ExecStart=\$TARGET$/m)
})

test('the unit keeps the restart policy the crash-loop fix depends on', () => {
  const block = unitBlock()
  assert.match(block, /^StartLimitIntervalSec=300$/m)
  assert.match(block, /^StartLimitBurst=6$/m)
  assert.match(block, /^RestartPreventExitStatus=2$/m)
  assert.match(block, /^EnvironmentFile=\/etc\/dsh-probe\/agent\.env$/m)
})

test('the installer restarts an already-running agent', () => {
  // `enable --now` leaves the old binary running on an upgrade; the service has
  // to be restarted for the new one to take over.
  assert.match(installer, /systemctl restart dsh-probe-agent/)
  assert.doesNotMatch(installer, /enable --now dsh-probe-agent/)
})

test('the token file is created root-only', () => {
  assert.match(installer, /chmod 700 "\$ENV_DIR"/)
  assert.match(installer, /chmod 600 "\$ENV_DIR\/agent\.env"/)
})

test('the installer verifies the release checksum before installing', () => {
  assert.match(installer, /SHA256SUMS/)
  assert.match(installer, /checksum mismatch/)
})
