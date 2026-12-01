/**
 * The audit trail: what is recorded, what is not, and what is scrubbed.
 *
 * Remote control runs as the agent's user, so the log is the only record of who
 * asked for what. Two properties matter more than completeness: a read must not
 * create noise, and a secret typed on a command line must not end up on disk.
 */
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { AuditLog, redact } from '../host/audit.js'
import { makeService, tempHome, waitFor } from './helpers.mjs'
import { call, makeRouteTable } from './helpers.mjs'

test('a URL with an inline password is masked', () => {
  const out = redact('psql postgres://appuser:s3cr3t@db.internal:5432/app')
  assert.ok(!out.includes('s3cr3t'), out)
  assert.ok(out.includes('appuser'), out)
  assert.ok(out.includes('db.internal'), out)
})

test('flag and assignment forms are masked', () => {
  for (const command of [
    'mysql --password=hunter2 -u root',
    'app --token=abcdef123456',
    'TOKEN=abcdef123456 ./deploy.sh',
    'export API_KEY=abcdef123456',
    'curl -H "Authorization: Bearer abcdef1234567890" https://x',
  ]) {
    const out = redact(command)
    assert.ok(!/hunter2|abcdef123456|abcdef1234567890/.test(out), `${command} -> ${out}`)
    assert.ok(out.includes('[REDACTED]'), `${command} -> ${out}`)
  }
})

test('a private key block is replaced whole', () => {
  const key = '-----BEGIN OPENSSH PRIVATE KEY-----\nAAAAsecret\n-----END OPENSSH PRIVATE KEY-----'
  const out = redact(`cat > /tmp/k <<'EOF'\n${key}\nEOF`)
  assert.ok(!out.includes('AAAAsecret'), out)
})

test('ordinary text passes through unchanged', () => {
  const text = 'systemctl restart nginx && journalctl -u nginx -n 50'
  assert.equal(redact(text), text)
})

test('only mutating actions are recorded', () => {
  tempHome()
  const { service } = makeService()
  const host = service.createHost({ name: 'web-1' })

  service.submitFileOp(host.id, 'list', { path: '/etc' })
  service.submitFileOp(host.id, 'read', { path: '/etc/hosts' })
  service.submitFileOp(host.id, 'stat', { path: '/etc/hosts' })
  assert.deepEqual(service.auditLog(), [], 'reads must not be audited')

  service.submitFileOp(host.id, 'chmod', { path: '/etc/hosts', mode: '0644' })
  service.submitFileOp(host.id, 'move', { source: '/a', destination: '/b' })
  const entries = service.auditLog()
  assert.equal(entries.length, 2)
  assert.equal(entries[0].action, 'file.chmod')
  assert.equal(entries[0].target, '/etc/hosts')
  assert.equal(entries[0].detail, 'mode=0644')
  assert.equal(entries[1].action, 'file.move')
  assert.equal(entries[1].target, '/a -> /b')
})

test('commands and terminals are recorded, with secrets masked', () => {
  tempHome()
  const { service } = makeService()
  const host = service.createHost({ name: 'web-1' })

  service.submitCommand(host.id, 'mysql --password=hunter2 -e "select 1"')
  const session = service.openTerminal(host.id)
  service.closeTerminal(session.id)

  const entries = service.auditLog()
  const actions = entries.map(entry => entry.action)
  assert.deepEqual(actions, ['exec', 'terminal.open', 'terminal.close'])

  const exec = entries[0]
  assert.ok(!exec.target.includes('hunter2'), exec.target)
  assert.ok(exec.target.includes('[REDACTED]'), exec.target)
  assert.equal(exec.host, 'web-1')
  assert.equal(exec.hostId, host.id)
})

test('the actor is recorded when the deployment sets one', () => {
  tempHome()
  const { service } = makeService()
  service.actor = 'alice'
  const host = service.createHost({ name: 'web-1' })
  service.submitCommand(host.id, 'id')
  assert.equal(service.auditLog()[0].actor, 'alice')
})

test('the log is bounded and per-host filtering works', () => {
  const home = tempHome()
  const audit = new AuditLog({ root: join(home, 'dsh-probe'), limit: 5 })
  for (let index = 0; index < 12; index += 1) {
    audit.record({ action: 'exec', actor: 'local', hostId: index % 2 === 0 ? 'a' : 'b', target: `cmd-${index}` })
  }
  const all = audit.read({ limit: 100 })
  assert.equal(all.length, 12)
  assert.equal(audit.read().length, 5, 'the default limit applies')
  assert.equal(audit.read({ limit: 100 }).at(-1).target, 'cmd-11')

  const onlyA = audit.read({ hostId: 'a' })
  assert.ok(onlyA.every(entry => entry.hostId === 'a'))
})

test('the log is one JSON object per line, on disk and 0600', () => {
  const home = tempHome()
  const root = join(home, 'dsh-probe')
  const audit = new AuditLog({ root })
  audit.record({ action: 'exec', actor: 'local', target: 'id' })
  const file = join(root, 'audit.log')
  assert.ok(existsSync(file))
  const lines = readFileSync(file, 'utf8').trim().split('\n')
  assert.equal(lines.length, 1)
  assert.equal(JSON.parse(lines[0]).target, 'id')
  assert.equal(statSync(file).mode & 0o777, 0o600, 'the audit log must not be world readable')
})

test('clearing keeps the old file as a generation', () => {
  const home = tempHome()
  const root = join(home, 'dsh-probe')
  const audit = new AuditLog({ root })
  audit.record({ action: 'exec', actor: 'local', target: 'id' })
  audit.clear()
  assert.deepEqual(audit.read(), [])
  assert.ok(existsSync(join(root, 'audit.log.cleared')))
})

test('a corrupt line does not hide the rest', () => {
  const home = tempHome()
  const root = join(home, 'dsh-probe')
  const audit = new AuditLog({ root })
  audit.record({ action: 'exec', actor: 'local', target: 'one' })
  appendFileSync(join(root, 'audit.log'), '{ not json\n')
  audit.record({ action: 'exec', actor: 'local', target: 'two' })
  assert.deepEqual(audit.read().map(entry => entry.target), ['one', 'two'])
})

test('the API returns entries and clears them', async () => {
  tempHome()
  const { service } = makeService()
  const table = makeRouteTable(service)
  const panel = table.find(route => route.path === '/api/dsh-probe')
  const host = service.createHost({ name: 'web-1' })
  service.submitCommand(host.id, 'uptime')

  let out = await call(panel.handler, { url: '/api/dsh-probe/audit' })
  assert.equal(out.status, 200)
  assert.equal(out.json.entries.length, 1)
  assert.equal(out.json.entries[0].action, 'exec')

  out = await call(panel.handler, { method: 'DELETE', url: '/api/dsh-probe/audit' })
  assert.equal(out.status, 200)
  out = await call(panel.handler, { url: '/api/dsh-probe/audit' })
  assert.deepEqual(out.json.entries, [])
})
