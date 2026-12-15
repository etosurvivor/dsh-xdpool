/**
 * Guard the declarations a user reads BEFORE they trust the plugin.
 *
 * A false compatibility declaration is expensive in a specific way: it makes
 * everyone diagnose in the wrong direction. `engines.dsh` said `<0.2.0` while
 * the card demonstrably worked on 0.2.0, so the first thing anyone did was
 * assume the plugin was out of range — and a bug report was filed and later
 * withdrawn on that assumption.
 *
 * These tests keep the stated range and the documented entry point honest, since
 * both are cheap to let rot.
 *
 * The 0.3.0 line made the same point a second time, from the other side: the
 * host dropped `dsh-llm`'s `./brand` subpath, and a range of `<0.3.0` said
 * "unsupported" for a host that only needed one import moved to the package
 * root. So the assertions below name the GENERATIONS the plugin is built and
 * loaded against, not one literal bound.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { REQUEST_IMAGE_BUDGETS } from '../src/adapter.ts'

const ROOT = join(import.meta.dirname, '..')
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  engines?: Record<string, string>
  peerDependencies?: Record<string, string>
  version?: string
}
const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')

/** The oldest and newest host major.minor this plugin claims to work on. */
const SUPPORTED_MINORS = ['0.1', '0.2', '0.3'] as const

/**
 * Split a `>=A <B` range into its two bounds.
 *
 * Reading the bounds rather than substring-matching one of them is what lets the
 * assertions survive the next widening: the question is always "does this range
 * cover 0.3.x", never "does this range contain the 0.3 literal".
 */
function boundsOf(range: string): { lower: string; upper: string } | undefined {
  const match = /^>=([^ ]+)\s+<([^ ]+)$/u.exec(range.trim())
  if (match === null || match[1] === undefined || match[2] === undefined) return undefined
  return { lower: match[1], upper: match[2] }
}

describe('engines.dsh admits the generation that actually works', () => {
  it('covers every host line the plugin is loaded against', () => {
    const range = pkg.engines?.['dsh'] ?? ''
    const bounds = boundsOf(range)
    expect(bounds, `engines.dsh must be an explicit ">=a <b" range, got ${JSON.stringify(range)}`).toBeDefined()
    // The concrete regression: `<0.2.0` excluded a host the plugin runs on fine,
    // so the declaration contradicted reality. 0.3.0 repeated it, because the
    // range still said "not supported" after the only blocker was an import.
    const upperMinor = Number((bounds?.upper ?? '').split('.')[1])
    for (const minor of SUPPORTED_MINORS) {
      const wanted = Number(minor.split('.')[1])
      expect(upperMinor, `engines.dsh ${range} must admit ${minor}.x`).toBeGreaterThan(wanted)
    }
    expect(bounds?.lower, `engines.dsh ${range} must still admit 0.1.5`).toMatch(/^0\.1\.[5-9]/u)
  })

  it('still refuses a major version it has never been tested against', () => {
    // Widening is not "accept anything": an untested generation should still be
    // flagged by the range rather than silently claimed as supported. The upper
    // bound therefore stops one minor past the newest tested line.
    const range = pkg.engines?.['dsh'] ?? ''
    const bounds = boundsOf(range)
    expect(bounds, `engines.dsh must be an explicit ">=a <b" range, got ${JSON.stringify(range)}`).toBeDefined()
    const newestTested = Number(SUPPORTED_MINORS[SUPPORTED_MINORS.length - 1]?.split('.')[1])
    expect(bounds?.upper).toBe(`0.${newestTested + 1}.0`)
  })

  it('keeps the host peer ranges in step with engines.dsh', () => {
    // These bound the SAME host packages; letting them disagree is how the
    // original inconsistency appeared.
    const engineUpper = boundsOf(pkg.engines?.['dsh'] ?? '')?.upper
    expect(engineUpper).toBeDefined()
    for (const name of [
      '@deepseek-ai/dsh-llm',
      '@deepseek-ai/dsh-llm-pi-ai',
      '@deepseek-ai/dsh-settings',
      '@deepseek-ai/dsh-credentials',
    ]) {
      const range = pkg.peerDependencies?.[name] ?? ''
      expect(range, `${name} must admit every generation engines.dsh admits`).toContain(`<${String(engineUpper).replace(/^</u, '')}`)
    }
  })
})

describe('the source imports only subpaths every supported host exports', () => {
  it('never imports the `dsh-llm/brand` subpath 0.3.0 removed', () => {
    // The 0.3.0 host does not export it, so this is the exact import that made
    // the whole plugin fail to load there. The brand helpers live on the
    // package root and have since 0.1.5, which is why the fix is a re-export
    // and not a version branch.
    const sources = [
      'src/doubao-adapter.ts',
      'src/doubao-work-adapter.ts',
    ]
    for (const relative of sources) {
      const text = readFileSync(join(ROOT, relative), 'utf8')
      expect(text, `${relative} must import the brand helpers from the package root`).not.toContain("'@deepseek-ai/dsh-llm/brand'")
    }
  })

  it('never requires the client package 0.3.0 stopped publishing', () => {
    // `dsh-client-ui-settings-plugins` has no 0.3.0 release, and a
    // `dsh.client.inject` entry naming it makes the row's arrival depend on a
    // module the host cannot serve.
    const inject = (pkg as unknown as { dsh?: { client?: { inject?: string[] } } }).dsh?.client?.inject ?? []
    expect(inject).not.toContain('@deepseek-ai/dsh-client-ui-settings-plugins')
  })
})

describe('image request budgets for manually resolved pi-ai profiles', () => {
  it('supplies the DSH 0.3 limits while retaining the DSH 0.2 per-image cap', () => {
    expect(REQUEST_IMAGE_BUDGETS).toMatchObject({
      maxRequestImageBytes: 20 * 1024 * 1024,
      maxRequestImages: 50,
      imageOffloadCountQuantum: 10,
      requestImageBudgetCount: 20,
      requestImagePixelBudget: 2048 * 2048,
      maxImageBytes: 1024 * 1024,
      requestImageMaxBytes: 1024 * 1024,
    })
  })
})

describe('the README points at the entry point that exists', () => {
  it('does not INSTRUCT the reader to use the removed 0.1.x path', () => {
    // "设置 → 插件 → DSH WorkBuddy XD Pool" was right for 0.1.x and is wrong
    // from 0.2.0 on, where the card is a PEER tab of 通用设置/模型/内置插件.
    //
    // A historical mention is fine and deliberately kept — it is what tells an
    // upgrading user why their old habit stopped working. What must not appear
    // is that path as an INSTRUCTION, so the assertions target the imperative
    // forms (the image caption and the "装完以后" line) rather than the string
    // appearing anywhere at all.
    expect(readme).not.toMatch(/插件配置卡片（设置 → 插件/u)
    expect(readme).not.toMatch(/装完以后：[^。]*设置 → 插件/u)

  })

  it('names the tab the user will actually see', () => {
    expect(readme).toContain('Heybash')
  })

  it('says how to OPEN the settings panel', () => {
    // The entry point is only actionable with the way in: the gear in the
    // sidebar, or the shortcut.
    expect(readme).toMatch(/Ctrl\+Alt\+,/)
  })

  it('does not still claim adaptation to the 0.1.2 host alone', () => {
    expect(readme).not.toContain('已针对 DSH Desktop host `0.1.2` 适配')
    expect(readme).toContain('0.2.0')
  })
})
