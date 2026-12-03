import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { ROOT } from './helpers.mjs'

/**
 * The panel's class names live in two places that drift apart silently: the
 * components reference `css.something`, and `panel.module.css` defines it. A miss
 * in either direction fails quietly at runtime — an undefined class simply
 * renders unstyled, and an unused one just bloats the bundle. Both have happened
 * in this project, so they are asserted here.
 */
const panelDir = join(ROOT, 'src', 'client', 'panel')

/** Every `css.name` the components reference. */
function referencedClasses() {
  const names = new Set()
  for (const file of readdirSync(panelDir)) {
    if (!file.endsWith('.tsx')) continue
    const source = readFileSync(join(panelDir, file), 'utf8')
    for (const match of source.matchAll(/css\.([A-Za-z][\w]*)/g)) names.add(match[1])
  }
  return names
}

/**
 * Classes the module file defines that the bundler does NOT prefix.
 *
 * `.probe-theme`, `.view-btn` and friends belong to the vendored Mikus theme:
 * they arrive as literal class names on the element, so the stylesheet refers to
 * them without a `css.x` import and they must not be reported as unused.
 */
const THEME_SCOPE_CLASSES = new Set(['probe'])

/** Every top-level class the stylesheet defines. */
function definedClasses() {
  const css = readFileSync(join(panelDir, 'panel.module.css'), 'utf8')
  const names = new Set()
  for (const match of css.matchAll(/^\.([A-Za-z][\w]*)/gm)) names.add(match[1])
  return names
}

/** The subset of {@link definedClasses} that a component must reference. */
function moduleClasses() {
  return new Set([...definedClasses()].filter(name => !THEME_SCOPE_CLASSES.has(name)))
}

test('every class a component references is defined', () => {
  const missing = [...referencedClasses()].filter(name => !definedClasses().has(name)).sort()
  assert.deepEqual(missing, [], `undefined in panel.module.css: ${missing.join(', ')}`)
})

test('no stylesheet class is left unused', () => {
  const referenced = referencedClasses()
  const unused = [...moduleClasses()].filter(name => !referenced.has(name)).sort()
  assert.deepEqual(unused, [], `unused in panel.module.css: ${unused.join(', ')}`)
})
