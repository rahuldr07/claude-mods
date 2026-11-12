// Prompt Coach: the context packs. Everything here is best-effort: short timeouts, capped lengths,
// and any failure is an empty pack. Secret files are never named, read or forwarded.

import type { EngineInterface } from 'claude-code'

import { PACKS, isSecretPath, redactSecrets, relevantRules, riskyFiles, safePaths } from './coach'
import type { Kind, Pack } from './coach'

const GIT_TIMEOUT_MS = 1500
const MAX_CHANGED = 12
const MAX_MENTIONED = 6
const TAIL_LINES = 20
const TAIL_CHARS = 1500
const SCRIPTS = ['test', 'lint', 'typecheck', 'type-check', 'build']
const TEST_RUN = /\b(vitest|jest|mocha|playwright|cypress|pytest|go test|cargo test|(npm|pnpm|yarn|bun)( run)? test)\b/
const ERRORISH = /Traceback \(most recent call last\)|\b\w*(Error|Exception)\b[:(]|\bFAIL\b|panic:|^\s+at .+:\d+:\d+\)?$|error(\[\w+\])?:/m

export type Failure = { source: string; tail: string }
export type Facts = {
  branch?: string
  changed: string[]
  mentioned: string[]
  scripts: string[]
  failingTest?: Failure
  error?: Failure
  gitLog: string[]
  risky: string[]
  rules: string[]
}

export async function runGit($: EngineInterface, args: string[]): Promise<string | null> {
  try {
    const r = await $.process.run(['git', '--no-optional-locks', ...args], { timeoutMs: GIT_TIMEOUT_MS })
    return r.exitCode === 0 ? r.stdout : null
  } catch {
    return null
  }
}

export async function gitFacts($: EngineInterface): Promise<{ branch?: string; changed: string[] } | null> {
  const out = await runGit($, ['status', '--porcelain', '--branch'])
  if (out === null) return null
  let branch: string | undefined
  const changed: string[] = []
  for (const line of out.split('\n')) {
    if (line.startsWith('## ')) {
      const head = line.slice(3)
      branch = head.startsWith('No commits yet on ') ? head.slice(18) : head.split('...')[0]?.split(' ')[0]
    } else if (line.length > 3) {
      changed.push(line.slice(3).split(' -> ').pop() ?? '')
    }
  }
  return { branch, changed: safePaths(changed) }
}

// Words that look like paths or file names, resolved against the repo's files (or checked on disk).
export async function mentionedFiles($: EngineInterface, request: string, inRepo: boolean): Promise<string[]> {
  const words = request
    .split(/[\s,;'"`()<>]+/)
    .map(w => w.replace(/[.,!?:]+$/, ''))
    .filter(w => w && !w.includes('://') && (w.includes('/') || /\.[a-z0-9]{1,6}$/i.test(w)) && !isSecretPath(w))
  if (words.length === 0) return []
  const found = new Set<string>()
  if (inRepo) {
    const files = safePaths((await runGit($, ['ls-files']))?.split('\n') ?? [])
    for (const w of words) {
      for (const f of files.filter(f => f === w || f.endsWith(`/${w}`)).slice(0, 3)) found.add(f)
    }
  } else {
    for (const w of words) if (await $.fs.exists(w).catch(() => false)) found.add(w)
  }
  return safePaths([...found]).slice(0, MAX_MENTIONED)
}

export async function projectScripts($: EngineInterface): Promise<string[]> {
  try {
    if (!(await $.fs.exists('package.json'))) return []
    const scripts: Record<string, unknown> = JSON.parse(await $.fs.read('package.json'))?.scripts ?? {}
    const [pnpm, yarn, bun, bunText] = await Promise.all(
      ['pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock'].map(f => $.fs.exists(f)),
    )
    const pm = pnpm ? 'pnpm' : yarn ? 'yarn' : bun || bunText ? 'bun' : 'npm'
    const run = (s: string) =>
      pm === 'npm' ? (s === 'test' ? 'npm test' : `npm run ${s}`) : pm === 'bun' ? `bun run ${s}` : `${pm} ${s}`
    return SCRIPTS.filter(s => typeof scripts[s] === 'string').map(run)
  } catch {
    return []
  }
}

const tailOf = (text: string) => redactSecrets(text.trimEnd().split('\n').slice(-TAIL_LINES).join('\n').slice(-TAIL_CHARS))
const describe = (tool: string, input: Record<string, unknown>) => {
  const command = input.command
  if (typeof command === 'string') return command.slice(0, 200)
  const path = input.file_path ?? input.path ?? input.url
  return typeof path === 'string' && !isSecretPath(path) ? `${tool} ${path}` : tool
}
// A command is split on shell punctuation too, so a quoted secret path, or one before `;`, is still seen.
const readsSecret = (input: Record<string, unknown>) =>
  [input.file_path, input.path, input.command].some(v => typeof v === 'string' && v.split(/[\s"'`;<>&|()=,]+/).some(isSecretPath))

// The most recent test run of the session, if it failed (a later passing run clears it), and the most
// recent error or stack trace in any tool result (unless a later run of the same command succeeded).
export async function sessionFailures($: EngineInterface): Promise<{ failingTest?: Failure; error?: Failure }> {
  let failingTest: Failure | undefined
  let error: Failure | undefined
  let testSettled = false
  const passed = new Set<string>()
  try {
    const messages = await $.session.messages()
    for (const message of messages.slice(-40).reverse()) {
      for (const use of [...message.toolUses].reverse()) {
        if (readsSecret(use.input)) continue
        const source = describe(use.tool, use.input)
        const text = use.text ?? ''
        const isTest = use.tool === 'Bash' && TEST_RUN.test(source)
        if (isTest && !testSettled) {
          testSettled = true
          if (use.isError === true) failingTest = { source, tail: tailOf(text) }
        }
        if (error === undefined && !passed.has(source) && (use.isError === true || ERRORISH.test(text)) && text.trim() !== '') {
          error = { source, tail: tailOf(text) }
        }
        if (use.isError !== true && !ERRORISH.test(text)) passed.add(source)
      }
      if (testSettled && error) break
    }
  } catch {
    // No session history: nothing to report.
  }
  return { failingTest, error }
}

export async function gitLogFor($: EngineInterface, files: string[]): Promise<string[]> {
  const safe = safePaths(files).slice(0, 3)
  if (safe.length === 0) return []
  const out = await runGit($, ['log', '-5', '--oneline', '--', ...safe])
  return (out ?? '').split('\n').map(l => l.trim()).filter(Boolean).slice(0, 5).map(l => l.slice(0, 120))
}

export async function claudeRules($: EngineInterface, request: string, kind: Kind): Promise<string[]> {
  try {
    const root = await $.session.root()
    for (const name of ['CLAUDE.md', '.claude/CLAUDE.md']) {
      const path = `${root}/${name}`
      if (!(await $.fs.exists(path).catch(() => false))) continue
      const text = await $.fs.read(path)
      return relevantRules(text.slice(0, 60_000), request, kind, 5).map(redactSecrets)
    }
  } catch {
    // No rules file, or it could not be read.
  }
  return []
}

// Facts for a request of this kind, every pack best-effort and in parallel.
export async function gatherFacts($: EngineInterface, request: string, kind: Kind): Promise<Facts> {
  const want = new Set<Pack>(PACKS[kind])
  const [git, scripts, failures, rules] = await Promise.all([
    gitFacts($),
    want.has('scripts') ? projectScripts($) : Promise.resolve([] as string[]),
    want.has('error') || want.has('failingTest') ? sessionFailures($) : Promise.resolve({} as Awaited<ReturnType<typeof sessionFailures>>),
    want.has('rules') ? claudeRules($, request, kind) : Promise.resolve([] as string[]),
  ])
  const mentioned = await mentionedFiles($, request, git !== null)
  const gitLog = want.has('gitLog') && git !== null ? await gitLogFor($, mentioned) : []
  const changed = want.has('changed') || want.has('risky') ? (git?.changed ?? []).slice(0, MAX_CHANGED) : []
  return {
    branch: want.has('branch') ? git?.branch : undefined,
    changed: want.has('changed') ? changed : [],
    mentioned,
    scripts,
    failingTest: want.has('failingTest') ? failures.failingTest : undefined,
    error: want.has('error') ? failures.error : undefined,
    gitLog,
    risky: want.has('risky') ? riskyFiles(git?.changed ?? []) : [],
    rules,
  }
}

export const factLines = (f: Facts): string[] => {
  const lines: (string | false | undefined)[] = [
    f.branch && `- git branch: ${f.branch}`,
    f.changed.length > 0 && `- changed files: ${f.changed.join(', ')}`,
    f.mentioned.length > 0 && `- files the request mentions: ${f.mentioned.join(', ')}`,
    f.gitLog.length > 0 && `- recent commits touching those files:\n${f.gitLog.map(l => `  ${l}`).join('\n')}`,
    f.scripts.length > 0 && `- project scripts: ${f.scripts.map(s => `\`${s}\``).join(', ')}`,
    f.failingTest && `- last failing test run: \`${f.failingTest.source}\`\n${f.failingTest.tail}`,
    f.error && f.error.source !== f.failingTest?.source && `- last error in this session (from \`${f.error.source}\`):\n${f.error.tail}`,
    f.risky.length > 0 && `- risky changed files: ${f.risky.join(', ')}`,
    f.rules.length > 0 && `- project rules (CLAUDE.md) that apply:\n${f.rules.map(r => `  - ${r}`).join('\n')}`,
  ]
  return lines.filter((l): l is string => typeof l === 'string' && l !== '')
}

// The words-kept fallback when no model answers: the request plus one Context line.
export const contextLine = (f: Facts): string => {
  const more = (list: string[]) => (list.length > 3 ? `${list.slice(0, 3).join(', ')} +${list.length - 3}` : list.join(', '))
  const parts = [
    f.branch && `branch ${f.branch}`,
    f.changed.length > 0 && `changed: ${more(f.changed)}`,
    f.mentioned.length > 0 && `files: ${more(f.mentioned)}`,
    f.failingTest && `last failure: \`${f.failingTest.source}\``,
  ].filter((p): p is string => typeof p === 'string')
  return parts.length > 0 ? `Context: ${parts.join(' · ')}` : ''
}
