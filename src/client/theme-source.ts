/**
 * Bridge to the DSH shell's theme service.
 *
 * The panel used to keep its own light/dark preference in localStorage, which
 * meant the probe could sit in dark mode while the rest of the GUI was light —
 * jarring, and impossible to fix from the shell's own Appearance setting. The
 * shell already owns the resolved theme (`ctx.theme`, published as
 * `body[data-ds-dark-theme]`), so the panel now reads that instead of keeping a
 * parallel copy. `index.tsx` installs the bridge during `apply`; the panel only
 * ever reads it, so a harness without the theme plugin still renders.
 */

/** The light/dark value the whole GUI is currently painted with. */
export type ResolvedTheme = 'light' | 'dark'

/** What the panel needs from the shell's theme service. */
export interface ThemeBridge {
  /** The theme in effect right now. */
  current(): ResolvedTheme
  /** Ask the shell to switch; every surface follows, including the panel. */
  toggle(): void
  /** Listen for shell theme changes; returns the unsubscribe. */
  subscribe(listener: () => void): () => void
}

let bridge: ThemeBridge | null = null

/**
 * Install (or clear) the shell bridge.
 * @param next - the bridge, or `null` on dispose.
 */
export function setThemeBridge(next: ThemeBridge | null): void {
  bridge = next
}

/** The installed bridge, or `null` when the shell has no theme service. */
export function themeBridge(): ThemeBridge | null {
  return bridge
}

/**
 * The theme to paint with before any change arrives.
 *
 * The shell resolves `system` to a concrete palette, so this is only the
 * starting value for a harness that never installed a bridge.
 * @returns `dark` when the OS asks for it, `light` otherwise.
 */
export function initialTheme(): ResolvedTheme {
  const installed = bridge
  if (installed !== null) return installed.current()
  if (typeof matchMedia !== 'function') return 'light'
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}
