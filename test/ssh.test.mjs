import assert from 'node:assert/strict'
import test from 'node:test'
import { parseTarget } from '../host/ssh.js'
import { archForMachine, shellQuote, unitFile } from '../host/agentinstall.js'
import { normalizeSsh } from '../host/store.js'

test('ssh targets reject values that could become options', () => {
  // argv is passed to ssh verbatim, so the danger is not shell injection but a
  // value starting with "-" being parsed as a flag.
  for (const bad of [{ address: '-oProxyCommand=x' }, { address: 'a b' }, { address: '' }, { user: '-l' }, { user: 'a/b' }]) {
    const result = parseTarget(normalizeSsh(bad))
    assert.equal('error' in result, true, `${JSON.stringify(bad)} must be rejected`)
  }
})

test('ssh targets accept the shapes people actually use', () => {
  for (const good of ['10.0.0.5', 'vps.example.com', '127.0.0.1', '2001:db8::1']) {
    const result = parseTarget(normalizeSsh({ address: good, keyPath: '/root/.ssh/id_ed25519' }))
    assert.equal('error' in result, false, `${good} must be accepted`)
    assert.equal(result.target.destination, `root@${good}`)
  }
})

test('ssh targets reject a non-absolute key path and bad ports', () => {
  assert.equal('error' in parseTarget(normalizeSsh({ address: 'a.b', keyPath: 'relative/key' })), true)
  assert.equal('error' in parseTarget({ address: 'a.b', port: 0, user: 'root', keyPath: '' }), true)
  assert.equal('error' in parseTarget({ address: 'a.b', port: 70000, user: 'root', keyPath: '' }), true)
})

test('shell quoting survives apostrophes', () => {
  // The remote script is a shell string, so a quote in a host name must not be
  // able to end it early.
  assert.equal(shellQuote('plain'), `'plain'`)
  assert.equal(shellQuote(`it's`), `'it'\\''s'`)
  assert.equal(shellQuote('a b'), `'a b'`)
})

test('arch mapping matches the release asset names', () => {
  assert.equal(archForMachine('x86_64'), 'amd64')
  assert.equal(archForMachine('aarch64'), 'arm64')
  assert.equal(archForMachine('armv7l'), 'arm7')
  assert.equal(archForMachine('i686'), '386')
  assert.equal(archForMachine('mips'), '')
})

test('the unit carries the restart guards', () => {
  const unit = unitFile()
  // These are what stop a misconfigured agent from restarting forever.
  assert.match(unit, /StartLimitIntervalSec=/)
  assert.match(unit, /StartLimitBurst=/)
  assert.match(unit, /RestartPreventExitStatus=2/)
  assert.match(unit, /EnvironmentFile=\/etc\/dsh-probe\/agent\.env/)
})
