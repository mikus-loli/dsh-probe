#!/usr/bin/env node
/**
 * Re-apply the dsh-probe patch to `@xgone/dsh-remote`.
 *
 * WHY THIS EXISTS
 *
 * The remote-access plugin wraps every route and every WebSocket upgrade in a
 * browser-cookie gate. That is right for the panel, and wrong for an agent that
 * authenticates with its own per-host token: with the gate in place the probe's
 * agent plane is unreachable, and the terminal can never open.
 *
 * Upstream keeps `/auth/*` ungated for HTTP but forgot the same rule for
 * upgrades, and it offers no way to name another self-authenticating prefix. This
 * patch adds `publicPaths` (honoured by both gates) and makes the upgrade gate
 * skip the prefixes it already exempts over HTTP.
 *
 * The plugin lives in node_modules, so an upgrade of `@xgone/dsh-remote` reverts
 * it. Run this again after such an upgrade; it is idempotent and refuses to touch
 * a file it does not recognise.
 *
 * Usage:
 *   node scripts/patch-dsh-remote.mjs                 # find the profile's copy
 *   node scripts/patch-dsh-remote.mjs --check         # report, change nothing
 *   node scripts/patch-dsh-remote.mjs --file <path>   # patch a specific copy
 */
import { readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Default install location inside the web profile. */
const DEFAULT_PATH = join(homedir(), '.dsh', 'profiles', 'web', 'node_modules', '@xgone', 'dsh-remote', 'lib', 'index.js')

/** Markers this script inserts, so a second run is a no-op. */
export const MARKERS = {
  owned: 'const OWNED_PATHS = ["/auth"];',
  publicPaths: 'publicPaths: z.array(z.string()).default([]),',
  declared: 'declaredPublicPaths = Array.isArray(cfg.publicPaths)',
  upgradeSkip: 'if (isPublicPath(pathnameOf(req))) return handler(req, socket, head);',
}

/**
 * The replacement for the plugin's `isPublicPath`.
 *
 * Keeps upstream's rule (`/auth/*` belongs to the plugin) and adds the
 * deployment's declared prefixes.
 */
const PUBLIC_PATH_BLOCK = `/** Paths owned by this plugin — never gated. */
const OWNED_PATHS = ["/auth"];

/**
 * Additional prefixes a deployment declares public.
 *
 * Some plugins expose endpoints that authenticate their own peers instead of a
 * browser session: the probe's agent plane takes a per-host token, so a cookie
 * gate would make it unreachable. Naming those prefixes in \`publicPaths\` keeps
 * the exemption explicit and reviewable; \`/auth/*\` stays exempt because this
 * plugin owns it.
 */
let declaredPublicPaths = [];

function isPublicPath(pathname) {
\tif (OWNED_PATHS.some(owned => pathname === owned || pathname.startsWith(\`\${owned}/\`))) return true;
\treturn declaredPublicPaths.some(prefix => prefix !== "" && pathname.startsWith(prefix));
}`

/** The original block this patch replaces. */
const PUBLIC_PATH_ORIGINAL = `/** Paths owned by this plugin — never gated. */
function isPublicPath(pathname) {
\treturn pathname === "/auth" || pathname.startsWith("/auth/");
}`

/**
 * Apply the patch to one source string.
 * @param {string} source - the plugin's lib/index.js.
 * @returns {{source: string, applied: string[], missing: string[]}} the patched
 *   text plus which changes were made and which anchors were not found.
 */
export function patchSource(source) {
  const applied = []
  const missing = []
  let out = source

  // 1. Public-path registry (upstream block, or already patched).
  if (!out.includes(MARKERS.owned)) {
    if (!out.includes(PUBLIC_PATH_ORIGINAL)) return { source, applied, missing: ['isPublicPath'] }
    out = out.replace(PUBLIC_PATH_ORIGINAL, PUBLIC_PATH_BLOCK)
    applied.push('isPublicPath')
  }

  // 2. The `publicPaths` config option.
  if (!out.includes(MARKERS.publicPaths)) {
    const anchor = '\tenforceRoles: z.boolean().default(true),'
    if (!out.includes(anchor)) return { source, applied, missing: ['config'] }
    out = out.replace(anchor, `${anchor}
\t// Path prefixes served without the browser cookie, for plugins whose endpoints
\t// authenticate their own peers (an agent token, a signed webhook). Both the
\t// HTTP and the WebSocket gates honour this list.
\tpublicPaths: z.array(z.string()).default([]),`)
    applied.push('config')
  }

  // 3. Copy the configured list into the module-scoped registry.
  if (!out.includes(MARKERS.declared)) {
    const anchor = '\tconst cfg = config;'
    if (!out.includes(anchor)) return { source: out, applied, missing: ['apply'] }
    out = out.replace(anchor, `${anchor}
\tdeclaredPublicPaths = Array.isArray(cfg.publicPaths) ? cfg.publicPaths.map(path => path.replace(/\\/+$/, "")) : [];`)
    applied.push('apply')
  }

  // 4. The upgrade gate honours the same rule as the HTTP gate.
  if (!out.includes(MARKERS.upgradeSkip)) {
    const anchor = `\t\tconst gated = (req, socket, head) => {
\t\t\tif (!requireAuth(req).ok) {`
    if (!out.includes(anchor)) return { source: out, applied, missing: ['upgrade'] }
    out = out.replace(anchor, `\t\tconst gated = (req, socket, head) => {
\t\t\t// /auth/* is owned by plugins that authenticate their own peers (an
\t\t\t// agent presenting a token, not a browser cookie), exactly as the HTTP
\t\t\t// gate already exempts it.
\t\t\tif (isPublicPath(pathnameOf(req))) return handler(req, socket, head);
\t\t\tif (!requireAuth(req).ok) {`)
    applied.push('upgrade')
  }

  return { source: out, applied, missing }
}

/** Resolve the plugin copy to patch. */
function targetPath(argv) {
  const flag = argv.indexOf('--file')
  if (flag >= 0 && argv[flag + 1] !== undefined) return argv[flag + 1]
  try {
    return realpathSync(DEFAULT_PATH)
  } catch {
    return DEFAULT_PATH
  }
}

/** Report whether a file already carries the patch. */
export function isPatched(source) {
  return Object.values(MARKERS).every(marker => source.includes(marker))
}

const invokedDirectly = process.argv[1] !== undefined && import.meta.url.endsWith(process.argv[1].split('/').pop())

if (invokedDirectly) {
  const check = process.argv.includes('--check')
  const file = targetPath(process.argv)
  let source
  try {
    source = readFileSync(file, 'utf8')
  } catch {
    console.error(`patch-dsh-remote: cannot read ${file}`)
    process.exit(2)
  }

  if (isPatched(source)) {
    console.log(`patch-dsh-remote: already patched — ${file}`)
    process.exit(0)
  }

  const { source: patched, applied, missing } = patchSource(source)
  if (missing.length > 0) {
    console.error(`patch-dsh-remote: cannot patch ${file}`)
    console.error(`  unrecognised section(s): ${missing.join(', ')}`)
    console.error('  the plugin version probably changed; re-check the anchors before patching')
    process.exit(1)
  }
  if (check) {
    console.log(`patch-dsh-remote: would apply ${applied.join(', ')} — ${file}`)
    process.exit(0)
  }
  writeFileSync(file, patched)
  console.log(`patch-dsh-remote: applied ${applied.join(', ')} — ${file}`)
  console.log('restart dsh-web for the change to take effect')
}
