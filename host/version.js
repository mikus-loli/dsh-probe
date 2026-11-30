/**
 * One source of truth for the two version numbers the project ships.
 *
 * The panel tells an operator that an agent is outdated by comparing the version
 * an agent reports against {@link AGENT_VERSION}, and
 * /auth/dsh-probe/version.json publishes both numbers. `package.json` follows
 * PANEL_VERSION, `agent/go/version.go` follows AGENT_VERSION, and
 * test/versions.test.mjs fails the build when either drifts.
 */

/** Version of the DSH plugin (panel half + host API). */
export const PANEL_VERSION = '0.7.1'

/**
 * Version reported by the agent binary (agent/go/version.go).
 *
 * Deliberately independent of PANEL_VERSION: a panel-only fix must not make
 * every host look out of date, and it must not force a reinstall of a binary
 * that did not change. Bump this only when the agent code changes.
 */
export const AGENT_VERSION = '0.7.1'

/** Current on-disk data schema (hosts.json / settings.json). */
export const SCHEMA_VERSION = 2
