// The pure part of Prompt Coach: triggers, kinds, hints, secrets, rules, diff, learning, glossary.
import { describe, expect, test } from 'claude-code/testing'

import {
  NEW_LEARNING,
  SEED_GLOSSARY,
  buildPrompt,
  buildSystem,
  clarifyGap,
  coachText,
  detectKind,
  diffLines,
  glossaryHits,
  isBandQuiet,
  isSecretPath,
  learnSections,
  learnedAlias,
  parseGlossaryCommand,
  parseTrigger,
  prefsFrom,
  redactSecrets,
  relevantRules,
  riskyFiles,
  safePaths,
  sectionEdits,
} from '../hooks/coach'

describe('triggers', () => {
  test('longest prefix wins', async () => {
    expect(parseTrigger('++ fix it')).toEqual({ speed: 'fast', request: 'fix it' })
    expect(parseTrigger('+++ fix it')).toEqual({ speed: 'deep', request: 'fix it' })
    expect(parseTrigger('++? fix it')).toEqual({ speed: 'clarify', request: 'fix it' })
    expect(parseTrigger('++short fix it pls')).toEqual({ speed: 'short', request: 'fix it pls' })
    expect(parseTrigger('++shorten the header')).toEqual({ speed: 'fast', request: 'shorten the header' })
    expect(parseTrigger('  ++')).toEqual({ speed: 'fast', request: '' })
    expect(parseTrigger('fix C++ build')).toBeNull()
  })
})

describe('kind detection', () => {
  const cases: [string, string][] = [
    ['fix the login crash, TypeError: x is undefined', 'bug'],
    ['the cart total is wrong after discount', 'bug'],
    ['login page pani cheyyatledu', 'bug'],
    ['save button click chesthe error vastundi', 'bug'],
    ['లాగిన్ పని చేయడం లేదు', 'bug'],
    ['add CSV export to the reports', 'feature'],
    ['reports ki CSV export kavali', 'feature'],
    ['make the settings page header align with the sidebar, padding looks off', 'ui'],
    ['dark mode toggle colors look washed out on the card', 'ui'],
    ['why does the scheduler run twice?', 'question'],
    ['how does routing work in this app', 'question'],
    ['explain the auth middleware', 'question'],
    ['enduku ee test fail avthundi', 'question'],
    ['refactor the payment service and extract the retry logic', 'refactor'],
    ['review PR #14 before I merge', 'review'],
    ['deploy the api to staging', 'review'],
    ['hello there', 'other'],
  ]
  for (const [text, kind] of cases) {
    test(`${kind}: ${text}`, async () => {
      expect(detectKind(text)).toBe(kind)
    })
  }
  test('a report that leads with "when" or "where" is not a question', async () => {
    expect(detectKind('when I click save the app crashes with TypeError')).toBe('bug')
    expect(detectKind('where the sidebar overlaps the header on mobile')).toBe('ui')
    expect(detectKind('when does the nightly job run?')).toBe('question')
    expect(detectKind('where is the retry limit set')).toBe('question')
  })
  test('more bug, refactor and feature cues', async () => {
    expect(detectKind('the scheduler runs every job twice since yesterday')).toBe('bug')
    expect(detectKind('improve performance of the dashboard queries')).toBe('refactor')
    expect(detectKind('show the last commit time on each project row')).toBe('feature')
  })
  test('"can you fix" is a request, not a question', async () => {
    expect(detectKind('can you fix the broken upload?')).toBe('bug')
  })
})

describe('live coach hints', () => {
  test('a vague bug report gets the referent, error and verification hints and a low score', async () => {
    const c = coachText('fix it, it is broken')
    expect(c.kind).toBe('bug')
    expect(c.hints[0]).toBe('say what "it" is')
    expect(c.hints).toContain('paste the error text')
    expect(c.hints.length).toBeLessThanOrEqual(3)
    expect(c.score).toBeLessThan(50)
  })
  test('a bug with no location asks where', async () => {
    const c = coachText('login crashes with TypeError when the password is empty, it should show a message, add a test')
    expect(c.kind).toBe('bug')
    // An error name is not a component: the request still says nowhere where.
    expect(c.hints.some(h => h.startsWith('say what') || h.startsWith('say where'))).toBe(true)
    expect(coachText('login crashes on submit with TypeError, should redirect, add a test').hints).toContain('say where (file, page or component)')
  })
  test('a complete bug report scores high and shows no band', async () => {
    const text = 'fix src/auth/login.ts: login crashes with `TypeError: user is undefined` on empty password; should show "Password required"; verify with pnpm test'
    const c = coachText(text)
    expect(c.score).toBeGreaterThanOrEqual(80)
    expect(isBandQuiet(text, c)).toBe(true)
  })
  test('a feature without verification is told so', async () => {
    const c = coachText('add CSV export to src/reports/ReportTable.tsx')
    expect(c.kind).toBe('feature')
    expect(c.hints).toContain('say how to verify')
  })
  test('a ui change without expected behaviour', async () => {
    const c = coachText('the card padding on the dashboard page')
    expect(c.kind).toBe('ui')
    expect(c.hints).toContain('say what should happen')
  })
  test('a question gets no checklist hints', async () => {
    const c = coachText('how does the scheduler pick the next job?')
    expect(c.kind).toBe('question')
    expect(c.hints).toEqual([])
    expect(c.score).toBe(100)
  })
  test('the trigger prefix is not scored', async () => {
    expect(coachText('++ fix it').kind).toBe('bug')
  })
  test('a glossary alias is not a vague referent, and counts as a location', async () => {
    const c = coachText('the widget does not load after login, should show the clock, check in nested shell', { 'the widget': 'the GNOME extension clock-widget@example' })
    expect(c.hints.some(h => h.includes('the widget'))).toBe(false)
    expect(c.hints).not.toContain('say where (file, page or component)')
  })
  test('the band is quiet for empty text and slash commands', async () => {
    expect(isBandQuiet('', coachText(''))).toBe(true)
    expect(isBandQuiet('/compact', coachText('/compact'))).toBe(true)
    expect(isBandQuiet('fix it', coachText('fix it'))).toBe(false)
  })
})

describe('clarify gaps', () => {
  test('a vague referent, a bug without location, or none', async () => {
    expect(clarifyGap('add a toggle that remembers the choice', 'feature')).toBeNull()
    expect(clarifyGap('make it possible to export reports as CSV', 'feature')).toBeNull()
    expect(clarifyGap('the export button does nothing when I click it', 'bug')).not.toBe('referent')
    expect(clarifyGap('it is slow', 'bug')).toBe('referent')
    expect(clarifyGap('fix this', 'bug')).toBe('referent')
    // A long request with a pronoun carries its own context.
    expect(clarifyGap('fix it so that saving a report with forty rows and a chart on the summary tab no longer drops the chart', 'bug')).not.toBe('referent')
    expect(clarifyGap('fix it', 'bug')).toBe('referent')
    expect(clarifyGap('login crashes on submit', 'bug')).toBe('location')
    expect(clarifyGap('fix src/login.ts crash', 'bug')).toBeNull()
    expect(clarifyGap('add CSV export to reports page', 'feature')).toBeNull()
  })
})

describe('secrets', () => {
  const blocked = ['.env', '.env.local', 'app/.env.production', 'secrets.env', 'certs/server.pem', 'id_rsa', 'id_ed25519', '/home/dev/.ssh/config', '~/.ssh/known_hosts', 'credentials.json', 'credentials.prod.json']
  const allowed = ['.env.example', '.env.sample', 'config/.env.template', 'src/env.ts', 'README.md', 'my-credentials.md', 'src/identity.ts']
  for (const p of blocked) test(`blocks ${p}`, async () => expect(isSecretPath(p)).toBe(true))
  for (const p of allowed) test(`allows ${p}`, async () => expect(isSecretPath(p)).toBe(false))
  test('safePaths filters lists', async () => {
    expect(safePaths(['src/a.ts', '.env', '.env.example', 'id_rsa'])).toEqual(['src/a.ts', '.env.example'])
  })
  test('credential values are redacted from error text', async () => {
    const out = redactSecrets('API_KEY=abc123 failed\npassword: hunter2\nghp_abcdefghijklmnopqrstuvwxyz123\npostgres://me:pw@db/x')
    expect(out).not.toContain('abc123')
    expect(out).not.toContain('hunter2')
    expect(out).not.toContain('ghp_abcdef')
    expect(out).not.toContain(':pw@')
  })
  test('risky files never include secrets', async () => {
    expect(riskyFiles(['migrations/001.sql', '.env', 'package.json', 'src/a.ts'])).toEqual(['migrations/001.sql', 'package.json'])
  })
})

describe('project rules', () => {
  const md = [
    '# Project',
    '- Always run `pnpm test` before claiming a fix is done.',
    '- Use the design tokens in src/theme for every colour; never hardcode hex values.',
    '- Commit messages follow Conventional Commits.',
    '- The scheduler must never run two jobs for the same monitor at once.',
    '```',
    'scheduler code block line that should be ignored entirely',
    '```',
  ].join('\n')
  test('picks only lines that bear on the request, max 5', async () => {
    const rules = relevantRules(md, 'the scheduler runs the same monitor twice', 'bug')
    expect(rules.some(r => r.includes('scheduler must never'))).toBe(true)
    expect(rules.some(r => r.includes('ignored entirely'))).toBe(false)
    expect(rules.some(r => r.includes('Conventional Commits'))).toBe(false)
    expect(rules.length).toBeLessThanOrEqual(5)
  })
  test('a ui request picks the design rule', async () => {
    const rules = relevantRules(md, 'change the button colour on settings', 'ui')
    expect(rules.some(r => r.includes('design tokens'))).toBe(true)
  })
})

describe('rewrite request', () => {
  const on = { doneWhen: true, context: true }
  test('each kind gets its own shape', async () => {
    expect(buildSystem('bug', 'fast', on)).toContain('"Expected:"')
    expect(buildSystem('feature', 'fast', on)).toContain('"Out of scope:"')
    expect(buildSystem('ui', 'fast', on)).toContain('"Viewport:"')
    expect(buildSystem('review', 'fast', on)).toContain('"Risky files:"')
    expect(buildSystem('question', 'fast', on)).toContain('Keep it a question')
    expect(buildSystem('question', 'fast', on)).not.toContain('"Done when:" has')
  })
  test('deep adds approaches, edge cases and a test plan; short only tightens', async () => {
    expect(buildSystem('bug', 'deep', on)).toContain('Approach options')
    expect(buildSystem('bug', 'deep', on)).toContain('Test plan')
    expect(buildSystem('bug', 'short', on)).toContain('tighten')
    expect(buildSystem('bug', 'short', on)).not.toContain('Done when')
  })
  test('learned preferences become style lines', async () => {
    const s = buildSystem('bug', 'fast', { doneWhen: false, context: false })
    expect(s).toContain('prefers no "Done when:"')
    expect(s).toContain('prefers no "Context:"')
  })
  test('mixed-language normalisation is asked for', async () => {
    expect(buildSystem('bug', 'fast', on)).toContain('a mix of English and another language')
  })
  test('the prompt carries the request, clarification, glossary hits and facts', async () => {
    const p = buildPrompt('fix the widget', ['- git branch: main'], [['the widget', 'the GNOME extension clock-widget@example']], 'src/x.ts')
    expect(p).toContain('fix the widget')
    expect(p).toContain('The user clarified: src/x.ts')
    expect(p).toContain('clock-widget@example')
    expect(p).toContain('git branch: main')
  })
})

describe('preview diff', () => {
  test('words not in the original are marked added', async () => {
    const lines = diffLines('fix login', 'Fix the login crash.\nDone when: tests pass')
    const added = lines.flat().filter(s => s.isAdded).map(s => s.text.trim())
    expect(added.join(' ')).toContain('the')
    expect(added.join(' ')).toContain('crash.')
    expect(lines.flat().some(s => !s.isAdded && s.text.includes('login'))).toBe(true)
    expect(lines).toHaveLength(2)
  })
})

describe('learning', () => {
  test('section edits are seen', async () => {
    const draft = 'Fix it.\n\nContext: branch main\n\nDone when:\n- tests pass'
    expect(sectionEdits(draft, 'Fix it.\n\nContext: branch main')).toEqual({ doneWhen: 'removed', context: 'kept' })
  })
  test('a section is dropped after two removals that outnumber keeps', async () => {
    let l = NEW_LEARNING
    l = learnSections(l, { doneWhen: 'removed' })
    expect(prefsFrom(l).doneWhen).toBe(true)
    l = learnSections(l, { doneWhen: 'removed' })
    expect(prefsFrom(l).doneWhen).toBe(false)
    l = learnSections(l, { doneWhen: 'kept' })
    l = learnSections(l, { doneWhen: 'kept' })
    expect(prefsFrom(l).doneWhen).toBe(true)
  })
  test('a hand expansion of the person\'s own shorthand is learned', async () => {
    const got = learnedAlias('fix the pw reset flow', 'Fix the pw reset flow.', 'Fix the password reset flow.')
    expect(got).toEqual({ alias: 'pw', meaning: 'password' })
  })
  test('an edit of the model\'s own words is not shorthand', async () => {
    expect(learnedAlias('fix login', 'Fix the login crash.', 'Fix the login crash on Safari 17 only.')).toBeNull()
    expect(learnedAlias('fix x', 'Fix x.', 'Fix x.')).toBeNull()
  })
})

describe('glossary', () => {
  test('the shared seed glossary starts empty', async () => {
    expect(SEED_GLOSSARY).toEqual({})
  })
  test('only aliases in the text are hits, on word boundaries', async () => {
    const hits = glossaryHits('sf login is slow on the Monitor page', { sf: 'storefront', monitor: 'the Monitor page' }).map(([a]) => a)
    expect(hits).toEqual(['sf', 'monitor'])
    expect(glossaryHits('the sfoo thing', { sf: 'storefront', monitor: 'the Monitor page' })).toEqual([])
  })
  test('commands parse', async () => {
    expect(parseGlossaryCommand('add PW = password')).toEqual({ op: 'add', alias: 'pw', meaning: 'password' })
    expect(parseGlossaryCommand('list')).toEqual({ op: 'list' })
    expect(parseGlossaryCommand('')).toEqual({ op: 'list' })
    expect(parseGlossaryCommand('remove sf')).toEqual({ op: 'remove', alias: 'sf' })
    expect(parseGlossaryCommand('add nothing').op).toBe('bad')
  })
})
