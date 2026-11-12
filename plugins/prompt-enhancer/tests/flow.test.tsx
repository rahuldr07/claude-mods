// Prompt Coach through its hooks: triggers and speeds, context packs, clarify-first, the preview pane,
// the live band, the commands, learning and the fail-safe paths.
import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { ModelCompleteResult, On, PromptEditInput, PromptEditResult, SessionMessage } from 'claude-code'

type World = {
  git?: string // `git status --porcelain --branch`; absent = not a git repo
  files?: string[] // `git ls-files`
  log?: string // `git log -5 --oneline -- ...`
  pkg?: string
  locks?: string[]
  claudeMd?: string
  messages?: SessionMessage[]
  hub?: unknown
  reply?: ModelCompleteResult | ((n: number) => ModelCompleteResult)
  isPlaced?: boolean
  store?: Record<string, unknown>
  boom?: boolean // ui.open and the model throw
}

const USAGE = { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
const answered = (text: string): ModelCompleteResult => ({ isAnswered: true, text, usage: USAGE })
const ROOT = '/home/dev/Projects/app'

const GIT = ['## fix/cart...origin/fix/cart [ahead 1]', ' M src/cart/total.ts', ' M .env.local', '?? id_rsa', ' M migrations/002_add.sql'].join('\n')
const FILES = ['src/cart/total.ts', 'src/cart/total.test.ts', 'src/app.tsx', 'package.json', '.env', '.env.example']
const PKG = JSON.stringify({ scripts: { test: 'vitest', lint: 'eslint .', typecheck: 'tsc --noEmit', dev: 'vite' } })
const FAILING: SessionMessage[] = [
  {
    role: 'assistant',
    text: '',
    toolUses: [
      { tool_use_id: 't0', tool: 'Bash', input: { command: 'cat .env' }, text: 'SECRET_TOKEN=s3cr3t-value', isError: true },
      {
        tool_use_id: 't1',
        tool: 'Bash',
        input: { command: 'pnpm vitest run src/cart' },
        text: 'FAIL src/cart/total.test.ts > total\nAssertionError: expected 9.99 to be 10',
        isError: true,
      },
      {
        tool_use_id: 't2',
        tool: 'Bash',
        input: { command: 'node scripts/seed.js' },
        text: 'TypeError: Cannot read properties of undefined (reading "id")\n    at seed (scripts/seed.js:12:5)\nAPI_KEY=abcd1234',
        isError: true,
      },
    ],
  },
]
// A local dashboard some machines run: the coach must never read it.
const HUB = {
  projects: [
    {
      name: 'app',
      path: '~/Projects/app',
      activity_ts: 5,
      servers: [{ port: 5173, cmd: 'vite' }],
      stack: { steps: [{ name: 'api', running: true, port: 8000 }, { name: 'worker', running: false, port: 9000 }] },
      prs: [{ number: 14, title: 'fix(cart): rounding', checks: 'fail', draft: false }],
      ci: { status: 'completed', conclusion: 'failure', workflow: 'ci' },
      secrets: { findings: [{ file: 'config/db.yml', kind: 'postgres_password', line: 3 }] },
    },
    { name: 'storefront', path: '~/Projects/storefront', activity_ts: 9, servers: [], prs: [] },
    { name: 'notes', path: '~/Projects/notes', activity_ts: 7, servers: [], prs: [] },
  ],
}

const world = (on: On, w: World = {}) => {
  const seen = {
    asks: [] as { model: string; prompt: string; system: string }[],
    fills: [] as string[],
    toasts: [] as string[],
    opens: [] as { id: string; focus?: boolean }[],
    closes: 0,
    git: [] as string[][],
    fetches: [] as string[],
    reads: [] as string[],
  }
  const clock = mock.clock(on)
  mock.store(on, w.store ?? {})
  mock.env(on, { HOME: '/home/dev' })
  const ran = (exitCode: number, stdout: string) => ({
    value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  })
  const name = (path: string) => path.split('/').pop() ?? path

  on('prompt.submit', ($, e) => ({ text: e.text }))
  const box = { text: '', cursor: 0 }
  on('prompt.edit', ($, e) => {
    box.text = e.text.slice(0, e.start) + e.inputText + e.text.slice(e.end)
    box.cursor = e.start + e.inputText.length
    return { ...box }
  })
  on('prompt.read', () => ({ value: { ...box } }))
  on('prompt.change', ($, e) => ({ text: e.text }))
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('command.register', ($, e) => ({ value: { command: e.name } }))
  on('ui.toast', ($, e) => {
    seen.toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.status', () => ({ value: undefined }))
  on('ui.open', ($, e) => {
    if (w.boom) throw new Error('boom')
    seen.opens.push({ id: e.id, focus: e.focus })
    return { value: w.isPlaced === false ? { isPlaced: false, reason: 'narrow', columns: 80, floor: 144 } : { isPlaced: true } } as never
  })
  on('ui.close', () => {
    seen.closes += 1
    return { value: undefined }
  })
  on('prompt.fill', ($, e) => {
    box.text = e.text
    box.cursor = e.text.length
    seen.fills.push(e.text)
    return { isFilled: true }
  })
  let n = 0
  on('model.complete', ($, e) => {
    seen.asks.push({ model: e.model, prompt: e.prompt, system: e.system ?? '' })
    if (w.boom) throw new Error('boom')
    n += 1
    const r = typeof w.reply === 'function' ? w.reply(n) : w.reply
    return { value: r ?? answered(`DRAFT ${n}`) }
  })
  on('process.run', ($, e) => {
    if (e.argv[0] !== 'git' || w.git === undefined) return ran(128, '')
    seen.git.push([...e.argv])
    if (e.argv.includes('status')) return ran(0, w.git)
    if (e.argv.includes('ls-files')) return ran(0, (w.files ?? []).join('\n'))
    if (e.argv.includes('log')) return ran(0, w.log ?? '')
    return ran(1, '')
  })
  on('fs.exists', ($, e) => ({
    value:
      (w.locks ?? []).includes(name(e.path)) ||
      (name(e.path) === 'package.json' && w.pkg !== undefined) ||
      (e.path === `${ROOT}/CLAUDE.md` && w.claudeMd !== undefined),
  }))
  on('fs.read', ($, e) => {
    seen.reads.push(e.path)
    if (name(e.path) === 'package.json' && w.pkg !== undefined) return { value: w.pkg }
    if (e.path === `${ROOT}/CLAUDE.md` && w.claudeMd !== undefined) return { value: w.claudeMd }
    return { deny: 'ENOENT' }
  })
  on('http.fetch', ($, e) => {
    seen.fetches.push(e.url)
    return w.hub === undefined
      ? { deny: 'ECONNREFUSED' }
      : { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(w.hub) } }
  })
  on('session.messages', () => ({ value: w.messages ?? [] }))
  on('session.cwd', () => ({ value: ROOT }))
  // What the other mods (and the engine) draw beneath ours.
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>beneath</Text>
  })
  on('session.root', () => ({ value: ROOT }))
  return { seen, clock }
}

const said = (text: string) => ({ text, wait: false, origin: { kind: 'composer' } as const })
const cmd = (command: string, args = '') => ({
  command,
  args,
  origin: { kind: 'composer' } as const,
  presentation: { isFullscreen: false, columns: 120 },
})
const PANE = {
  plugin: 'prompt-enhancer',
  component: 'Pane',
  requestId: 'prompt-coach',
  props: { title: 'Prompt Coach', isFocused: true, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const
const BAND = {
  plugin: 'prompt-enhancer',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isWorking: false, maxRows: 10, bodyColumns: 100, scroll: { offset: 0, bodyRows: 10 }, view: {} },
} as const
const start = ($: Engine) => $.session.start({ cwd: ROOT, surface: 'terminal', isInteractive: true })
// Types into an empty box, one edit: the person's whole draft.
// (prompt.edit is raised by the kit at run time; its typings leave it off the test's $.prompt.)
const type = ($: Engine, text: string, before = '') =>
  ($.prompt as unknown as { edit: (e: PromptEditInput) => Promise<PromptEditResult> }).edit({ origin: { kind: 'composer' }, text: before, cursor: before.length, start: before.length, end: before.length, inputText: text })

describe('triggers and speeds', () => {
  test('a plain prompt passes through untouched', async ($, on) => {
    const { seen, clock } = world(on, { git: GIT })
    const r = await $.prompt.submit(said('fix the bug in cart'))
    await clock.advance(1000)
    expect(r.text).toBe('fix the bug in cart')
    expect(seen.asks).toHaveLength(0)
    expect(seen.fills).toHaveLength(0)
  })

  test('++ is fast (sonnet): dropped, previewed in the pane, your words back in the box', async ($, on) => {
    const { seen, clock } = world(on)
    const r = await $.prompt.submit(said('++ add CSV export to src/reports/table.tsx, done when tests pass'))
    expect(r.drop).toContain('Prompt Coach pane')
    expect(seen.asks[0]?.model).toBe('sonnet')
    await clock.advance(1000)
    expect(seen.fills.at(-1)).toBe('add CSV export to src/reports/table.tsx, done when tests pass')
    expect(seen.opens.some(o => o.id === 'prompt-coach' && o.focus === true)).toBe(true)
  })

  test('+++ is deep (claude-opus-5-5) with approaches, edge cases and a test plan', async ($, on) => {
    const { seen } = world(on)
    await $.prompt.submit(said('+++ add CSV export to src/reports/table.tsx'))
    expect(seen.asks[0]?.model).toBe('claude-opus-5-5')
    expect(seen.asks[0]?.system).toContain('Approach options')
  })

  test('++short only tightens (haiku) and gathers no context', async ($, on) => {
    const { seen } = world(on, { git: GIT, hub: HUB })
    await $.prompt.submit(said('++short pls make the export thing work better for big files kinda fast'))
    expect(seen.asks[0]?.model).toBe('haiku')
    expect(seen.asks[0]?.system).toContain('tighten')
    expect(seen.asks[0]?.prompt).toContain('Facts: none')
    expect(seen.git.some(a => a.includes('status'))).toBe(false)
  })

  test('models come from settings', { options: { fastModel: 'fable', deepModel: 'opus', shortModel: 'sonnet' } }, async ($, on) => {
    const { seen } = world(on)
    await $.prompt.submit(said('++ add CSV export to src/reports/table.tsx'))
    await $.prompt.submit(said('+++ add CSV export to src/reports/table.tsx'))
    await $.prompt.submit(said('++short add CSV export to src/reports/table.tsx'))
    expect(seen.asks.map(a => a.model)).toEqual(['fable', 'opus', 'sonnet'])
  })

  test('++ with nothing after it asks for a request and calls no model', async ($, on) => {
    const { seen } = world(on)
    const r = await $.prompt.submit(said('++   '))
    expect(r.drop).toContain('after ++')
    expect(seen.asks).toHaveLength(0)
  })

  test('a trailing " ++" waits for a pause, then rewrites in place and leaves your words in the box', async ($, on) => {
    const { seen, clock } = world(on)
    const box = await type($, '+', 'add CSV export to src/reports/table.tsx +')
    expect(box.text).toBe('add CSV export to src/reports/table.tsx ++')
    await clock.advance(500)
    expect(seen.asks).toHaveLength(0)
    await clock.advance(1000)
    expect(seen.fills).toContain('add CSV export to src/reports/table.tsx')
    expect(seen.asks[0]?.prompt).toContain('add CSV export to src/reports/table.tsx')
    expect(seen.asks[0]?.model).toBe('sonnet')
  })

  test('a third + in time makes it a deep rewrite, not a fast one', async ($, on) => {
    const { seen, clock } = world(on)
    await type($, '+', 'add CSV export to src/reports/table.tsx +')
    await clock.advance(300)
    await type($, '+', 'add CSV export to src/reports/table.tsx ++')
    await clock.advance(1500)
    expect(seen.asks).toHaveLength(1)
    expect(seen.asks[0]?.model).toBe('claude-opus-5-5')
  })

  test('a trailing " ++short" tightens only', async ($, on) => {
    const { seen, clock } = world(on)
    await type($, 't', 'pls make the export thing work better for big files kinda ++shor')
    await clock.advance(1500)
    expect(seen.asks[0]?.model).toBe('haiku')
  })

  test('Enter before the pause still rewrites: a trailing " +++" is never sent raw', async ($, on) => {
    const { seen, clock } = world(on)
    await type($, '+', 'add CSV export to src/reports/table.tsx ++')
    const r = await $.prompt.submit(said('add CSV export to src/reports/table.tsx +++'))
    expect(r.drop).toBeDefined()
    await clock.advance(2000)
    expect(seen.asks).toHaveLength(1)
    expect(seen.asks[0]?.model).toBe('claude-opus-5-5')
    expect(seen.asks[0]?.prompt).not.toContain('+++')
  })

  test('the same draft again is sent exactly as typed ("I know C ++")', async ($, on) => {
    const { seen, clock } = world(on)
    const first = await $.prompt.submit(said('I know C ++'))
    expect(first.drop).toContain('add it again')
    await clock.advance(2000)
    const again = await $.prompt.submit(said('I know C ++'))
    expect(again.drop).toBeUndefined()
    expect(again.text).toBe('I know C ++')
    expect(seen.asks).toHaveLength(1)
  })

  test('after a trailing rewrite, typing the ++ back does not rewrite again', async ($, on) => {
    const { seen, clock } = world(on)
    await type($, '+', 'count +')
    await clock.advance(2000)
    expect(seen.asks).toHaveLength(1)
    await type($, '+', 'count +')
    await clock.advance(2000)
    expect(seen.asks).toHaveLength(1)
  })

  test('a box cleared or recalled during the pause is left alone', async ($, on) => {
    const { seen, clock } = world(on)
    await type($, '+', 'fix it in src/app.tsx +')
    await clock.advance(300)
    await ($.prompt as unknown as { change: (e: unknown) => Promise<unknown> }).change({ text: '', cursor: 0, origin: { kind: 'history' } })
    await clock.advance(2000)
    expect(seen.fills).toHaveLength(0)
    expect(seen.asks).toHaveLength(0)
  })

  test('prompts no person typed here are never rewritten', async ($, on) => {
    const { seen } = world(on)
    const r = await $.prompt.submit({ text: '++ fix the cart', wait: false, origin: { kind: 'peer' } } as never)
    expect(r.drop).toBeUndefined()
    expect(seen.asks).toHaveLength(0)
  })

  test('the trailing trigger can be switched off', { options: { trailingTrigger: false } }, async ($, on) => {
    const { seen, clock } = world(on)
    await type($, '+', 'add CSV export to src/reports/table.tsx +')
    await clock.advance(2000)
    const r = await $.prompt.submit(said('add CSV export to src/reports/table.tsx ++'))
    expect(r.text).toBe('add CSV export to src/reports/table.tsx ++')
    expect(seen.asks).toHaveLength(0)
  })

  test('"++ fix it ++" does not keep the second trigger in the request', async ($, on) => {
    const { seen } = world(on)
    await $.prompt.submit(said('++ add CSV export to src/reports/table.tsx, done when tests pass ++'))
    expect(seen.asks[0]?.prompt).not.toContain('++')
  })

  test('typing on after " ++" cancels it', async ($, on) => {
    const { seen, clock } = world(on)
    await type($, '+', 'add CSV export +')
    await clock.advance(300)
    await type($, ' ', 'add CSV export ++')
    await type($, 'x', 'add CSV export ++ ')
    await clock.advance(2000)
    expect(seen.asks).toHaveLength(0)
  })

  test('C++ in plain typing is left alone', async ($, on) => {
    const { seen } = world(on)
    const box = await type($, '+', 'port it to C+')
    expect(box.text).toBe('port it to C++')
    expect(seen.asks).toHaveLength(0)
  })
})

describe('context packs by kind', () => {
  test('a bug gets the last error, the failing test, git log, scripts, rules; never a secret', async ($, on) => {
    const { seen } = world(on, {
      git: GIT,
      files: FILES,
      log: 'abc123 fix rounding\ndef456 add total',
      pkg: PKG,
      locks: ['pnpm-lock.yaml'],
      messages: FAILING,
      claudeMd: '- Always run `pnpm test` before claiming a fix is done.\n- Cart totals are rounded with roundMoney() only.\n- Commit messages follow Conventional Commits.',
    })
    await $.prompt.submit(said('++ fix the cart total rounding in total.ts, crashes with TypeError, should be 10, verify with tests'))
    const ask = seen.asks[0]?.prompt ?? ''
    expect(ask).toContain('src/cart/total.ts')
    expect(ask).toContain('expected 9.99 to be 10')
    expect(ask).toContain('Cannot read properties of undefined')
    expect(ask).toContain('abc123 fix rounding')
    expect(ask).toContain('`pnpm test`')
    expect(ask).toContain('Cart totals are rounded')
    expect(ask).not.toContain('Conventional Commits')
    // Secrets: no .env/.env.local/id_rsa names, no values from a `cat .env`, credentials redacted.
    expect(ask).not.toContain('.env.local')
    expect(ask).not.toContain('id_rsa')
    expect(ask).not.toContain('s3cr3t')
    expect(ask).not.toContain('abcd1234')
    const logCall = seen.git.find(a => a.includes('log')) ?? []
    expect(logCall.some(a => a.includes('.env'))).toBe(false)
    expect(seen.asks[0]?.system).toContain('"Expected:"')
  })

  test('output of a command that reads a quoted secret file, or one before ";", is never forwarded', async ($, on) => {
    const reads = (command: string, id: string) => ({ tool_use_id: id, tool: 'Bash', input: { command }, text: 'Error: boom\nplain-leak-word', isError: true })
    const messages: SessionMessage[] = [{ role: 'assistant', text: '', toolUses: [reads('cat ".env"', 'q1'), reads("cat '.env.local'; echo done", 'q2'), reads('grep KEY <secrets.env', 'q3')] }]
    const { seen } = world(on, { git: GIT, files: FILES, messages })
    await $.prompt.submit(said('++ fix the cart total rounding in src/cart/total.ts, crashes with TypeError, should be 10, verify with tests'))
    expect(seen.asks).toHaveLength(1)
    expect(seen.asks[0]?.prompt).not.toContain('plain-leak-word')
  })

  test('nothing is fetched from outside services: no ports, PRs or CI in a rewrite', async ($, on) => {
    const { seen } = world(on, { git: GIT, files: FILES, hub: HUB })
    await $.prompt.submit(said('++ the header on src/app.tsx page should align with the sidebar padding'))
    await $.prompt.submit(said('++ review the branch before I merge to main'))
    expect(seen.fetches).toHaveLength(0)
    for (const a of seen.asks) {
      expect(a.prompt).not.toContain('localhost:5173')
      expect(a.prompt).not.toContain('#14')
      expect(a.prompt).not.toContain('CI: ci')
      expect(a.prompt).not.toContain('postgres_password')
    }
  })

  test('a review gets branch and risky files', async ($, on) => {
    const { seen } = world(on, { git: GIT, files: FILES })
    await $.prompt.submit(said('++ review the branch before I merge to main'))
    const ask = seen.asks[0]?.prompt ?? ''
    expect(ask).toContain('git branch: fix/cart')
    expect(ask).toContain('risky changed files: migrations/002_add.sql')
    expect(ask).not.toContain('.env.local')
  })

  test('a question gets no checklist and no session errors', async ($, on) => {
    const { seen } = world(on, { git: GIT, messages: FAILING })
    await $.prompt.submit(said('++ how does the cart total get computed?'))
    expect(seen.asks[0]?.system).toContain('Keep it a question')
    expect(seen.asks[0]?.prompt).not.toContain('AssertionError')
  })

  test('no dashboard running costs nothing', async ($, on) => {
    const { seen } = world(on, { git: GIT })
    await $.prompt.submit(said('++ the header on src/app.tsx page should align with the sidebar padding'))
    expect(seen.asks).toHaveLength(1)
  })

  test('only glossary entries the request uses are sent', async ($, on) => {
    const { seen } = world(on, { store: { glossary: { 'the widget': 'the GNOME extension clock-widget@example', sf: 'storefront' } } })
    await start($)
    await $.prompt.submit(said('++ add a clock to the widget in src/ext.js, done when it shows'))
    const ask = seen.asks[0]?.prompt ?? ''
    expect(ask).toContain('clock-widget@example')
    expect(ask).not.toContain('storefront')
  })
})

describe('clarify first', () => {
  test('++? asks with chips; picking one continues the rewrite with it', async ($, on) => {
    const { seen, clock } = world(on, { git: GIT, files: FILES })
    const r = await $.prompt.submit(said('++? make it faster'))
    expect(r.drop).toContain('asks first')
    expect(seen.asks).toHaveLength(0)
    await clock.advance(1000)
    expect(seen.fills.at(-1)).toBe('make it faster')
    for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
      const ui = await $.ui.mount({ ...PANE, surface })
      expect((await ui.find({ type: 'Text', text: /What does "it" refer to/ }))).toBeDefined()
      expect(await ui.find({ key: 'choice-1' })).toBeDefined()
      await ui.unmount()
    }
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.press({ key: 'choice-1' })
    expect(seen.asks).toHaveLength(1)
    expect(seen.asks[0]?.prompt).toContain('The user clarified: src/cart/total.ts')
    expect(await ui.find({ key: 'accept' })).toBeDefined()
    await ui.unmount()
  })

  test('a typed answer works too, and skip rewrites as is', async ($, on) => {
    const { seen } = world(on, { git: GIT, files: FILES })
    await $.prompt.submit(said('++? make it faster'))
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    await ui.input({ key: 'answer', text: 'the CSV export' })
    expect(seen.asks[0]?.prompt).toContain('The user clarified: the CSV export')
    await ui.unmount()
    await $.prompt.submit(said('++? make it faster'))
    const ui2 = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui2.press({ key: 'skip' })
    expect(seen.asks[1]?.prompt).not.toContain('clarified')
    await ui2.unmount()
  })

  test('a vague ++ with several candidates asks first; a clear one does not', async ($, on) => {
    const { seen } = world(on, { git: GIT, files: FILES })
    const r = await $.prompt.submit(said('++ fix it'))
    expect(r.drop).toContain('asks first')
    expect(seen.asks).toHaveLength(0)
    await $.prompt.submit(said('++ fix src/cart/total.ts rounding, should be 10, `AssertionError`, run tests'))
    expect(seen.asks).toHaveLength(1)
  })

  test('outside a repo, clarify offers no projects from outside the repo', async ($, on) => {
    const { seen } = world(on, { hub: HUB })
    await $.prompt.submit(said('++? the login is slow'))
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect((await ui.find({ key: 'choice-1' }))?.text ?? '').not.toContain('storefront')
    expect(seen.toasts.join(' ')).not.toContain('pick 1-1')
    expect(seen.fetches).toHaveLength(0)
    expect(seen.asks).toHaveLength(0)
    await ui.unmount()
  })
})

describe('preview pane', () => {
  test('Accept fills the draft and closes; Undo restores the original', async ($, on) => {
    const { seen, clock } = world(on)
    await $.prompt.submit(said('++ add CSV export to src/reports/table.tsx'))
    await clock.advance(1000)
    for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
      const ui = await $.ui.mount({ ...PANE, surface })
      expect(await ui.find({ type: 'Text', text: /DRAFT 1/ })).toBeDefined()
      await ui.unmount()
    }
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.press({ key: 'accept' })
    expect(seen.fills.at(-1)).toBe('DRAFT 1')
    expect(seen.closes).toBe(1)
    await ui.unmount()
    await $.command.run(cmd('enhance', 'undo'))
    await clock.advance(1000)
    expect(seen.fills.at(-1)).toBe('add CSV export to src/reports/table.tsx')
  })

  test('Edit fills and keeps the pane; Regenerate asks again; Undo closes with the original', async ($, on) => {
    const { seen } = world(on)
    await $.prompt.submit(said('++ add CSV export to src/reports/table.tsx'))
    const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
    await ui.press({ key: 'edit' })
    expect(seen.fills.at(-1)).toBe('DRAFT 1')
    expect(seen.closes).toBe(0)
    await ui.press({ key: 'regenerate' })
    expect(seen.asks).toHaveLength(2)
    expect(await ui.find({ type: 'Text', text: /DRAFT 2/ })).toBeDefined()
    await ui.press({ key: 'undo' })
    expect(seen.fills.at(-1)).toBe('add CSV export to src/reports/table.tsx')
    expect(seen.closes).toBe(1)
    await ui.unmount()
  })

  test('Close (x) closes without touching the box; /enhance show reopens the last preview', async ($, on) => {
    const { seen } = world(on)
    await start($)
    await $.prompt.submit(said('++ add CSV export to src/reports/table.tsx'))
    const fills = seen.fills.length
    let ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.press({ key: 'close' })
    expect(seen.closes).toBe(1)
    expect(seen.fills.length).toBe(fills)
    await ui.unmount()
    const opens = seen.opens.length
    expect((await $.command.run(cmd('enhance', 'show'))).text).toContain('opened')
    expect(seen.opens.length).toBe(opens + 1)
    ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ key: 'accept' })).toBeDefined()
    await ui.unmount()
  })

  test('added words are highlighted', async ($, on) => {
    world(on, { reply: answered('Add CSV export to src/reports/table.tsx.\nDone when: download works') })
    await $.prompt.submit(said('++ add CSV export to src/reports/table.tsx'))
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    const greens: string[] = []
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) return node.forEach(walk)
      if (typeof node !== 'object' || node === null) return
      const el = node as { type?: string; props?: { color?: string }; children?: unknown }
      const kids = el.children
      if (el.type === 'Text' && el.props?.color === 'success') greens.push([kids].flat().filter(k => typeof k === 'string').join(''))
      walk(kids)
    }
    walk(await ui.drawn())
    expect(greens.join('|')).toContain('download works')
    expect(greens.join('|')).not.toContain('export')
    await ui.unmount()
  })

  test('where no pane can be drawn, the draft goes straight into the box (v1)', async ($, on) => {
    const { seen, clock } = world(on, { isPlaced: false })
    const r = await $.prompt.submit(said('++? make it faster'))
    expect(r.drop).toContain('Draft is in your prompt box')
    await clock.advance(1000)
    expect(seen.fills.at(-1)).toBe('DRAFT 1')
  })

  test('an empty pane says how to start', async ($, on) => {
    world(on)
    const ui = await $.ui.mount({ ...PANE, surface: 'mobile' })
    expect(await ui.find({ type: 'Text', text: /Nothing to preview/ })).toBeDefined()
    await ui.unmount()
  })
})

describe('fail safe', () => {
  test('when the model gives nothing, your words and the context are kept', async ($, on) => {
    const { seen } = world(on, { git: GIT, reply: { isAnswered: false, reason: 'empty-reply', usage: USAGE } })
    await $.prompt.submit(said('++ add CSV export to src/reports/table.tsx'))
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.press({ key: 'accept' })
    const draft = seen.fills.at(-1) ?? ''
    expect(draft.startsWith('add CSV export to src/reports/table.tsx')).toBe(true)
    expect(draft).toContain('Context: branch fix/cart')
    expect(seen.toasts.some(t => t.includes('sonnet'))).toBe(true)
    await ui.unmount()
  })

  test('a model reply that starts with ++ never reaches the box as ++', async ($, on) => {
    const { seen } = world(on, { reply: answered('++ add CSV export') })
    await $.prompt.submit(said('++ add CSV export to src/reports/table.tsx'))
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    await ui.press({ key: 'accept' })
    expect(seen.fills.at(-1)).toBe('add CSV export')
    await ui.unmount()
  })

  test('if the pane and the model both fail, the raw ++ prompt is dropped, not sent, and your words come back', async ($, on) => {
    const { seen, clock } = world(on, { boom: true })
    const r = await $.prompt.submit(said('++ add CSV export to src/reports/table.tsx'))
    expect(r.text).toBeUndefined()
    expect(r.drop).toBeDefined()
    await clock.advance(1000)
    expect(seen.fills.at(-1)).toBe('add CSV export to src/reports/table.tsx')
    expect(seen.fills.some(f => f.startsWith('++'))).toBe(false)
  })
})

describe('fail safe, past every inner guard', () => {
  test('a throw the coach does not catch still drops the ++ prompt and gives your words back', async ($, on) => {
    const { seen, clock } = world(on)
    // Nothing can be written to $.state: the rewrite throws out of the prompt.submit hook.
    on('state.set', () => ({ deny: 'state is read-only here' }))
    const r = await $.prompt.submit(said('++ add CSV export to src/reports/table.tsx'))
    expect(r.text).toBeUndefined()
    expect(r.drop).toContain('nothing was sent')
    await clock.advance(1000)
    expect(seen.fills.at(-1)).toBe('add CSV export to src/reports/table.tsx')
    expect(seen.fills.some(f => f.startsWith('++'))).toBe(false)
  })
})

describe('live band', () => {
  test('a vague draft shows one line of hints; a good one, a slash command or an empty box shows none', async ($, on) => {
    const { clock } = world(on)
    await start($)
    for (const surface of ['terminal', 'desktop'] as const) {
      await type($, 'fix it')
      await clock.advance(300)
      let ui = await $.ui.mount({ ...BAND, surface })
      const line = await ui.find({ type: 'Text', text: /say what "it" is/ })
      expect(line?.text).toContain('bug')
      expect(line?.props.wrap).toBe('truncate-end')
      await ui.unmount()

      await type($, '/compact')
      await clock.advance(300)
      ui = await $.ui.mount({ ...BAND, surface })
      expect(await ui.find({ type: 'Text', text: /say/ })).toBeUndefined()
      await ui.unmount()

      await type($, 'fix src/auth/login.ts: crashes with `TypeError: user is undefined`; should show "Password required"; verify with pnpm test')
      await clock.advance(300)
      ui = await $.ui.mount({ ...BAND, surface })
      expect(await ui.find({ type: 'Text', text: /say/ })).toBeUndefined()
      await ui.unmount()

      await type($, '')
      ui = await $.ui.mount({ ...BAND, surface })
      expect(await ui.find({ type: 'Text', text: /say/ })).toBeUndefined()
      await ui.unmount()
    }
  })

  test('the band is debounced: nothing until typing pauses', async ($, on) => {
    const { clock } = world(on)
    await start($)
    await type($, 'fix it')
    await clock.advance(100)
    const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /say/ })).toBeUndefined()
    await clock.advance(300)
    await ui.redraw()
    expect(await ui.find({ type: 'Text', text: /say/ })).toBeDefined()
    await ui.unmount()
  })

  test('/coach off hides it; /coach on brings it back', async ($, on) => {
    const { clock } = world(on)
    await start($)
    expect((await $.command.run(cmd('coach', 'off'))).text).toContain('off')
    await type($, 'fix it')
    await clock.advance(300)
    let ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /say/ })).toBeUndefined()
    await ui.unmount()
    await $.command.run(cmd('coach', 'on'))
    await type($, 'fix it')
    await clock.advance(300)
    ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /say/ })).toBeDefined()
    await ui.unmount()
  })

  test('the band leaves room for the other mods beneath it', async ($, on) => {
    const { clock } = world(on)
    await start($)
    await type($, 'fix it')
    await clock.advance(300)
    const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
    expect(await ui.find({ type: 'Text', text: /beneath/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /say what/ })).toBeDefined()
    await ui.unmount()
  })
})

describe('commands, glossary and learning', () => {
  test('/coach glossary add, list, remove', async ($, on) => {
    world(on)
    await start($)
    expect((await $.command.run(cmd('coach', 'glossary add pw = password'))).text).toContain('"pw" → password')
    const list = (await $.command.run(cmd('coach', 'glossary list'))).text ?? ''
    expect(list).toContain('pw → password')
    expect((await $.command.run(cmd('coach', 'glossary remove pw'))).text).toContain('Removed')
    expect((await $.command.run(cmd('coach', 'glossary list'))).text).not.toContain('pw →')
  })

  test('/coach and /enhance with no arguments show the keys', async ($, on) => {
    world(on)
    expect((await $.command.run(cmd('coach'))).text).toContain('a accept')
    expect((await $.command.run(cmd('enhance'))).text).toContain('+++')
  })

  test('/enhance <text> rewrites like ++, and takes +++ inside', async ($, on) => {
    const { seen } = world(on)
    await start($)
    await $.command.run(cmd('enhance', 'add CSV export to src/reports/table.tsx'))
    await $.command.run(cmd('enhance', '+++ add CSV export to src/reports/table.tsx'))
    expect(seen.asks.map(a => a.model)).toEqual(['sonnet', 'claude-opus-5-5'])
  })

  test('removing "Done when:" twice after accepting drops it from later rewrites', async ($, on) => {
    const { seen } = world(on, { reply: answered('Add CSV export.\n\nDone when:\n- it downloads') })
    await start($)
    for (let i = 0; i < 2; i++) {
      await $.prompt.submit(said('++ add CSV export to src/reports/table.tsx'))
      const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
      await ui.press({ key: 'accept' })
      await ui.unmount()
      await $.prompt.submit(said('Add CSV export.'))
    }
    expect(seen.toasts.some(t => t.includes('Done when'))).toBe(true)
    await $.prompt.submit(said('++ add CSV export to src/reports/table.tsx'))
    expect(seen.asks.at(-1)?.system).toContain('prefers no "Done when:"')
    expect((await $.command.run(cmd('coach', 'status'))).text).toContain('"Done when:" left out')
    await $.command.run(cmd('coach', 'reset'))
    await $.prompt.submit(said('++ add CSV export to src/reports/table.tsx'))
    expect(seen.asks.at(-1)?.system).not.toContain('prefers no "Done when:"')
  })

  test('a shorthand you expand by hand twice joins the glossary', async ($, on) => {
    const { seen } = world(on, { reply: answered('Fix the pw reset flow in src/auth.ts.') })
    await start($)
    for (let i = 0; i < 2; i++) {
      await $.prompt.submit(said('++ fix the pw reset flow in src/auth.ts'))
      const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
      await ui.press({ key: 'accept' })
      await ui.unmount()
      await $.prompt.submit(said('Fix the password reset flow in src/auth.ts.'))
    }
    expect(seen.toasts.some(t => t.includes('learned "pw"'))).toBe(true)
    expect((await $.command.run(cmd('coach', 'glossary list'))).text).toContain('pw → password')
    await $.prompt.submit(said('++ fix the pw reset flow in src/auth.ts'))
    expect(seen.asks.at(-1)?.prompt).toContain('"pw" means password')
  })

  test('where the pane cannot be drawn, the auto-filled draft still teaches', async ($, on) => {
    const { seen, clock } = world(on, { isPlaced: false, reply: answered('Add CSV export.\n\nDone when:\n- it downloads') })
    await start($)
    for (let i = 0; i < 2; i++) {
      await $.prompt.submit(said('++ add CSV export to src/reports/table.tsx'))
      await clock.advance(1000)
      await $.prompt.submit(said('Add CSV export.'))
    }
    expect(seen.toasts.some(t => t.includes('Done when'))).toBe(true)
  })

  test('sending without accepting teaches nothing', async ($, on) => {
    const { seen } = world(on, { reply: answered('Add CSV export.\n\nDone when:\n- it downloads') })
    await start($)
    for (let i = 0; i < 3; i++) {
      await $.prompt.submit(said('++ add CSV export to src/reports/table.tsx'))
      await $.prompt.submit(said('Add CSV export.'))
    }
    expect(seen.asks.at(-1)?.system).not.toContain('prefers no "Done when:"')
  })
})

describe('state from v1', () => {
  test('a v1 "last" value is declined: undo has nothing, the pane is empty', async ($, on) => {
    world(on)
    on('state.get', () => ({ value: { value: { original: 'old', draft: 'older' }, version: 1 } }))
    expect((await $.command.run(cmd('enhance', 'undo'))).text).toBe('Nothing to undo yet.')
    const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
    expect(await ui.find({ type: 'Text', text: /Nothing to preview/ })).toBeDefined()
    await ui.unmount()
  })
})
