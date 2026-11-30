/**
 * The `@xgone/dsh-remote` patch script.
 *
 * The patch lives in a dependency, so the thing worth testing is that it is
 * idempotent and that it refuses a file it does not recognise — a silent
 * half-patch would either open the gate or break the board.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { isPatched, patchSource } from '../scripts/patch-dsh-remote.mjs'

/** The shapes of the upstream file this patch anchors on. */
const FIXTURE = `const Config = z.object({
\tenforceRoles: z.boolean().default(true),
\tanonymous: z.boolean().default(false)
});

/** Paths owned by this plugin — never gated. */
function isPublicPath(pathname) {
\treturn pathname === "/auth" || pathname.startsWith("/auth/");
}

function apply(ctx, config) {
\tconst cfg = config;
\tconst webServer = ctx.webServer;
\tconst wrapUpgrade = (handler) => {
\t\tconst gated = (req, socket, head) => {
\t\t\tif (!requireAuth(req).ok) {
\t\t\t\tsocket.destroy();
\t\t\t\treturn;
\t\t\t}
\t\t\treturn handler(req, socket, head);
\t\t};
\t\treturn gated;
\t};
}
`

test('the patch applies all four changes', () => {
  const { source, applied, missing } = patchSource(FIXTURE)
  assert.deepEqual(missing, [])
  assert.deepEqual(applied, ['isPublicPath', 'config', 'apply', 'upgrade'])
  assert.match(source, /publicPaths: z\.array\(z\.string\(\)\)\.default\(\[\]\),/)
  assert.match(source, /declaredPublicPaths = Array\.isArray\(cfg\.publicPaths\)/)
  assert.match(source, /if \(isPublicPath\(pathnameOf\(req\)\)\) return handler\(req, socket, head\);/)
  assert.equal(isPatched(source), true)
})

test('a second run changes nothing', () => {
  const first = patchSource(FIXTURE).source
  const second = patchSource(first)
  assert.deepEqual(second.applied, [])
  assert.deepEqual(second.missing, [])
  assert.equal(second.source, first)
})

test('an unrecognised file is refused rather than half-patched', () => {
  const result = patchSource('export const nothing = true\n')
  assert.deepEqual(result.applied, [])
  assert.ok(result.missing.length > 0)
  assert.equal(result.source, 'export const nothing = true\n')
})

test('the configured prefixes are normalised', () => {
  const { source } = patchSource(FIXTURE)
  // Trailing slashes are stripped so `/auth/dsh-probe/` and `/auth/dsh-probe`
  // cannot behave differently.
  assert.match(source, /\.map\(path => path\.replace\(\/\\\/\+\$\/, ""\)\)/)
})
