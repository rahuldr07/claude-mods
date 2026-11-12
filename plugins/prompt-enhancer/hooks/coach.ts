// Prompt Coach: the pure part. No `$` here: everything in this file is plain text in, plain data out,
// so the live coach can run it on every key and the tests can call it directly.

export type Kind = 'bug' | 'feature' | 'ui' | 'question' | 'refactor' | 'review' | 'other'
export type Speed = 'fast' | 'deep' | 'clarify' | 'short'
export type Trigger = { speed: Speed; request: string }
export type Glossary = Record<string, string>
export type Prefs = { doneWhen: boolean; context: boolean }
export type SectionCounts = { removed: number; kept: number }
export type Learning = { doneWhen: SectionCounts; context: SectionCounts }
export type Coach = { score: number; kind: Kind; hints: string[] }
export type Segment = { text: string; isAdded: boolean }

// ---------------------------------------------------------------------------------------------
// Triggers: longest first, so "+++" is deep and "++shorten" is a fast rewrite of "shorten".

export const parseTrigger = (text: string): Trigger | null => {
  const t = text.trimStart()
  if (!t.startsWith('++')) return null
  if (t.startsWith('+++')) return { speed: 'deep', request: t.slice(3).trim() }
  if (t.startsWith('++?')) return { speed: 'clarify', request: t.slice(3).trim() }
  if (/^\+\+short(?=\s|$)/i.test(t)) return { speed: 'short', request: t.slice(7).trim() }
  return { speed: 'fast', request: t.slice(2).trim() }
}

export const isSlashCommand = (text: string): boolean => /^\s*\/\S/.test(text)

// ---------------------------------------------------------------------------------------------
// Kind detection: keyword hits per kind, English and Telugu (romanized or script) alike.

const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}_'-]+/gu) ?? []

const CUES: Record<'review' | 'bug' | 'ui' | 'refactor' | 'feature', RegExp[]> = {
  review: [
    /\b(review|deploy(s|ing|ment)?|release|ship(ping)?|merge|rollout|roll out|go live|pull request|prs?)\b/gi,
    /\b(ci|pipeline|checks?) (is |are )?(red|failing|green|status)\b/gi,
    /\bpush (it )?to (prod|production|main|master)\b/gi,
  ],
  bug: [
    /\b(bugs?|fix(es|ed|ing)?|broken|breaks?|breaking|errors?|crash(es|ed|ing)?|fail(s|ed|ing|ure)?|exceptions?|traceback|stack ?trace|wrong|regression|flaky|hangs?|stuck|freez(es|ing)|twice|duplicated?|slow|times? ?out|leak(s|ing)?|does nothing|nothing happens|missing)\b/gi,
    /\b(not|isn'?t|doesn'?t|does not|is not|won'?t|can'?t|cannot) (work(ing)?|load(ing)?|show(ing)?|open(ing)?|start(ing)?|sav(e|ing)|render(ing)?)\b/gi,
    /\b\w+(error|exception)\b/gi,
    /\b(pani )?cheyy?a?tledu\b|\bwork avv?a?tledu\b|\b(ravatledu|raledu|ravadam ledu|kanipinchatledu|open avv?atledu|load avv?atledu)\b|\berror vast(undi|ondi|unnadi)\b|\bsari ?ga ledu\b/gi,
    /(లేదు|ఎర్రర్|పని చేయడం లేదు|రావడం లేదు|తప్పు)/g,
  ],
  ui: [
    /\b(ui|ux|buttons?|pages?|screens?|layout|css|styles?|styling|colou?rs?|fonts?|align(ment|ed)?|padding|margin|spacing|modal|dialog|cards?|navbar|sidebar|header|footer|components?|responsive|mobile view|dark mode|light mode|theme|icons?|looks?|visual(ly)?|animations?|hover|tooltip|viewport|pixel|overflow|scroll(bar)?)\b/gi,
    /\b(kanipinch(ali|atledu|ali)|chupinchu|andanga|baga ledu|design)\b/gi,
  ],
  refactor: [
    /\b(refactor(ing)?|clean ?up|cleanup|optimi[sz]e|speed up|improve|upgrade|bump|migrate|renam(e|ing)|extract|simplif(y|ies|ying)|restructure|reorgani[sz]e|split( up)?|dedupe|de-?duplicate|tidy|decouple|move \S+ (in)?to)\b/gi,
  ],
  feature: [
    /\b(add|implement|create|build|support|new|feature|introduce|allow|enable|integrate|make it possible|show|display|write)\b/gi,
    /\b(kavali|add cheyy?i|pettu|petti|cheyy?i)\b/gi,
    /(కావాలి|చేయి|పెట్టు)/g,
  ],
}

const ORDER = ['review', 'bug', 'ui', 'refactor', 'feature'] as const

const QUESTION_LEAD = /^\s*(what|why|how|explain|describe|tell me|walk me through|enti|emiti|enduku|ela|evaru)\b/i
// "when I click save it crashes" is a report: these lead a question only before an auxiliary or with a "?".
const WEAK_LEAD = /^\s*(when|where|which|who|whose|eppudu|ekkada)\b/i
const WEAK_LEAD_AUX = /^\s*(when|where|which|who|whose)\s+(is|are|was|were|does|do|did|can|could|should|will|would|has|have)\b/i
const QUESTION_AUX = /^\s*(is|are|does|do|did|can|could|should|would|will|has|have)\b/i
const QUESTION_SCRIPT = /^\s*(ఎందుకు|ఎలా|ఏమిటి|ఎక్కడ|ఎప్పుడు)/
const IMPERATIVE = /\b(fix|add|implement|create|build|make|change|update|remove|delete|refactor|rename|deploy|review|write|move|replace|cheyy?i|marchu|theeseyyi)\b/i

const hits = (text: string, list: RegExp[]) => list.reduce((n, re) => n + (text.match(re)?.length ?? 0), 0)

export const detectKind = (text: string): Kind => {
  const t = text.trim()
  if (t === '') return 'other'
  const endsAsking = /\?\s*$/.test(t)
  const leads = QUESTION_LEAD.test(t) || QUESTION_SCRIPT.test(t) || (WEAK_LEAD.test(t) && (endsAsking || WEAK_LEAD_AUX.test(t)))
  const asks = QUESTION_AUX.test(t) || endsAsking
  // "how do I fix X?" still asks; "can you fix X" is a request.
  if (leads) return 'question'
  if (asks && !IMPERATIVE.test(t)) return 'question'
  let best: Kind = 'other'
  let most = 0
  for (const kind of ORDER) {
    const n = hits(t, CUES[kind])
    if (n > most) {
      best = kind
      most = n
    }
  }
  return best
}

// ---------------------------------------------------------------------------------------------
// The live coach: what a request lacks, by kind. Cheap regexes only: it runs on the typing path.

const FILE_EXT = /\b[\w.-]+\.(tsx?|jsx?|mjs|cjs|py|go|rs|css|scss|less|html|json|md|ya?ml|toml|sh|vue|svelte|sql|kt|java|rb|php|c|cc|cpp|h|hpp|swift|lua|ini|conf|env)\b/i
const LOCATION = [
  /\S+\/\S+/, // a path or a route
  FILE_EXT,
  /`[^`]+`/, // an identifier in backticks
  /\b(?![A-Z]\w*(Error|Exception)\b)[A-Z][a-z0-9]+[A-Z]\w*\b/, // CamelCase component (not an error name)
  /\b\w+\(\)/, // a function call
  /\bhttps?:\/\//,
  /\b(on|in|at|of|from) (the )?[\w-]+ (page|screen|component|tab|view|modal|dialog|file|module|endpoint|route|service|function|class|panel|pane|card|widget|extension|api|table|form|test)\b/i,
  /\b(page|screen|component|file|module|endpoint|route|function|class|test) [`'"]?[\w./-]+/i,
]
const VAGUE = /\b(it|this|these|those|they|them|అది|ఇది)\b|\bthe (card|thing|page|button|bug|issue|one|component|screen|file|function|error|widget|modal|form|table|list|stuff|problem|feature|code)\b/i
// Pronouns in set phrases refer to nothing: "make it possible", "it should", "it is possible".
const IDIOMS = /\b(make it (possible|clear)|it should|it must|it would|it is possible|it's possible|as it is|it seems|this time)\b/gi
const NAMED_BEFORE = /\b(the|my|our|a|an) (?!(card|thing|bug|issue|one|error|stuff|problem|code)\b)[\p{L}\p{N}_-]{3,}/iu
const EXPECTED = /\b(should|expected|expect|instead|supposed to|want (it|to)|wanted|must|so that|needs? to|ought to|correctly|kavali|undali|raavali|ravali)\b|కావాలి|ఉండాలి/i
const VERIFY = /\b(tests?|tested|verify|verified|check|checks|done when|until|make sure|confirm|pass(es)?|assert|screenshot|reproduce|repro|e2e)\b/i
const ERROR_TEXT = /`[^`]{4,}`|"[^"]{8,}"|\b\w*(Error|Exception)\b|Traceback|\bE[A-Z]{3,}\b|\b(status|code|http) ?[45]\d\d\b|\b[45]\d\d\b|exit code|panic:|stack ?trace|error:/
const REVIEW_TARGET = /#\d+|\bbranch\b|\bpr ?\d+\b|\b(main|master|staging|prod(uction)?)\b|\S+\/\S+/i

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const aliasRe = (alias: string) => new RegExp(`(^|[^\\p{L}\\p{N}_])${escapeRe(alias)}(?![\\p{L}\\p{N}_])`, 'iu')

export const glossaryHits = (text: string, glossary: Glossary): [string, string][] =>
  Object.entries(glossary).filter(([alias]) => alias.trim() !== '' && aliasRe(alias).test(text))

export const hasLocation = (text: string, glossary: Glossary = {}): boolean =>
  LOCATION.some(re => re.test(text)) || glossaryHits(text, glossary).length > 0

// The vague word itself, unless the request already says where or a glossary alias names it.
export const vagueReferent = (text: string, glossary: Glossary = {}): string | null => {
  if (hasLocation(text, glossary)) return null
  let rest = text.replace(IDIOMS, ' ')
  for (const [alias] of glossaryHits(text, glossary)) rest = rest.replace(aliasRe(alias), ' ')
  const m = rest.match(VAGUE)
  if (!m || m.index === undefined) return null
  // "the export button does nothing when I click it": a pronoun after a named thing points back to it.
  if (NAMED_BEFORE.test(rest.slice(0, m.index))) return null
  return m[0].toLowerCase()
}

const LOCATION_KINDS: Kind[] = ['bug', 'feature', 'ui', 'refactor']

export const coachText = (text: string, glossary: Glossary = {}): Coach => {
  const request = parseTrigger(text)?.request ?? text.trim()
  const kind = detectKind(request)
  const hints: string[] = []
  let score = 100
  const miss = (hint: string, cost: number) => {
    hints.push(hint)
    score -= cost
  }
  const vague = vagueReferent(request, glossary)
  if (vague) miss(`say what "${vague}" is`, 20)
  if (!vague && LOCATION_KINDS.includes(kind) && !hasLocation(request, glossary)) miss('say where (file, page or component)', 25)
  if (kind === 'bug' && !ERROR_TEXT.test(request)) miss('paste the error text', 20)
  if ((kind === 'bug' || kind === 'ui') && !EXPECTED.test(request)) miss('say what should happen', 15)
  if ((kind === 'bug' || kind === 'feature' || kind === 'refactor') && !VERIFY.test(request)) miss('say how to verify', 15)
  if (kind === 'review' && !REVIEW_TARGET.test(request)) miss('name the branch or PR', 15)
  if (kind !== 'question' && words(request).length < 4) miss('add a little more detail', 20)
  return { score: Math.max(0, Math.min(100, score)), kind, hints: hints.slice(0, 3) }
}

// The band shows nothing for an empty box, a slash command, or a request that is already good.
export const isBandQuiet = (text: string, coach: Coach | null): boolean =>
  text.trim() === '' || isSlashCommand(text) || coach === null || coach.score >= 80 || coach.hints.length === 0

// What clarify-first asks about, or null when the request is clear enough to rewrite at once.
// A long request with a pronoun usually carries its own context: only a short one is asked about.
export const clarifyGap = (request: string, kind: Kind, glossary: Glossary = {}): 'referent' | 'location' | null => {
  if (vagueReferent(request, glossary) && words(request).length <= 12) return 'referent'
  if (kind === 'bug' && !hasLocation(request, glossary)) return 'location'
  return null
}

// ---------------------------------------------------------------------------------------------
// Secrets: never name, read or forward these.

export const isSecretPath = (path: string): boolean => {
  const p = path.replace(/\\/g, '/')
  const parts = p.split('/')
  if (parts.includes('.ssh') || /^~\/\.ssh(\/|$)/.test(p)) return true
  const base = (parts[parts.length - 1] ?? '').toLowerCase()
  if (/^\.env(\..+)?$/.test(base)) return !/\.(example|sample|template)$/.test(base)
  if (base === 'secrets.env' || base.endsWith('.pem')) return true
  if (base.startsWith('id_')) return true // id_rsa, id_ed25519 (and, conservatively, any id_* file)
  if (/^credentials.*\.json$/.test(base)) return true
  return false
}

export const safePaths = (paths: string[]): string[] => paths.filter(p => p !== '' && !isSecretPath(p))

// Values that look like credentials in error output are blanked before they reach the model.
export const redactSecrets = (text: string): string =>
  text
    .replace(/\b([A-Za-z0-9_]*(?:api[_-]?key|secret|token|passw(?:or)?d|pwd)[A-Za-z0-9_]*)(\s*[=:]\s*)(["']?)[^\s"']+\3/gi, '$1$2<redacted>')
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[abpr]-[A-Za-z0-9-]{10,})\b/g, '<redacted>')
    .replace(/(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/([^:\s/]+):([^@\s]+)@/gi, '$1://$2:<redacted>@')

// ---------------------------------------------------------------------------------------------
// Project rules: the few CLAUDE.md lines that bear on this request.

const STOP = new Set(
  'this that with from have will your what when where which there their them they then than into only also just make sure always never should would could about after before over under using used each more most some such very does done like need want file files code'.split(' '),
)
const KIND_TERMS: Record<Kind, string[]> = {
  bug: ['test', 'error', 'debug', 'fix', 'log'],
  feature: ['test', 'feature', 'api', 'type'],
  ui: ['ui', 'css', 'style', 'component', 'browser', 'screenshot', 'design', 'page'],
  question: [],
  refactor: ['refactor', 'test', 'type', 'lint', 'naming'],
  review: ['commit', 'branch', 'pr', 'review', 'deploy', 'release', 'ci', 'push', 'merge'],
  other: [],
}
const stem = (w: string) => w.replace(/(ing|ed|es|s)$/, '')

export const relevantRules = (markdown: string, request: string, kind: Kind, max = 5): string[] => {
  const want = new Set(words(request).filter(w => w.length >= 4 && !STOP.has(w)).map(stem))
  const kindTerms = new Set(KIND_TERMS[kind])
  let inFence = false
  const scored: { line: string; score: number; at: number }[] = []
  markdown.split('\n').forEach((raw, at) => {
    if (/^\s*```/.test(raw)) inFence = !inFence
    const line = raw.replace(/^\s*([-*+]|\d+\.)\s+/, '').trim()
    if (inFence || line === '' || line.startsWith('#') || line.length < 12) return
    const ws = words(line)
    let score = 0
    for (const w of ws) {
      if (want.has(stem(w))) score += 2
      else if (kindTerms.has(w)) score += 1
    }
    if (score > 0) scored.push({ line: line.length > 160 ? `${line.slice(0, 157)}...` : line, score, at })
  })
  return scored
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .slice(0, max)
    .sort((a, b) => a.at - b.at)
    .map(s => s.line)
}

// ---------------------------------------------------------------------------------------------
// The rewrite request.

const SHAPES: Record<Kind, string> = {
  bug: `This is a bug report. Shape it as: the symptom (1-2 sentences); "Where:" the file, page or component; "Error:" the error or stack trace from the Facts or the request, quoted exactly and trimmed to the lines that matter (leave the line out if there is none); "Expected:" what should happen instead, only if the request says or clearly implies it; then "Done when:" bullets saying how to verify the fix.`,
  feature: `This is a feature request. Shape it as: the goal (1-2 sentences); "Scope:" what to build; "Out of scope:" only what the request excludes or what is clearly adjacent and should be left alone (leave the line out if nothing); then "Done when:" acceptance checks.`,
  ui: `This is a UI change. Shape it as: what to change, naming the page or component; "Where:" the page or component; "Viewport:" only if the request names one; "Before:" what it looks like now and "After:" what it should look like, as far as the request says; then "Done when:" how to check it visually (e.g. a screenshot at the viewport).`,
  question: `This is a question. Keep it a question: sharpen the wording and name what it is about. No checklist, no "Done when:", no sections.`,
  refactor: `This is a refactor. Shape it as: what to restructure and why (1-2 sentences); "Where:" the files; "Keep:" behaviour that must not change; then "Done when:" bullets (tests and checks still pass).`,
  review: `This is a review or deploy request. Shape it as: what to review or ship; "Branch:" from the Facts; "Risky files:" from the Facts, if any; then "Done when:" bullets.`,
  other: `Keep it short and direct: the request itself, clarified.`,
}

const COMMON = `You rewrite a developer's request to a coding agent so it is clear and specific.
Output ONLY the rewritten prompt: no preamble, no explanation, no code fence around the whole answer.
Rules:
- The request may be rough typing, shorthand, or a mix of English and another language (for example romanized Telugu): write it as clear English, keeping the intent exactly.
- Keep the user's intent and scope. Never add requirements, features, files or facts that are not in the request or the Facts.
- Never guess causes or solutions: state only what the request and the Facts say.
- Keep code blocks, quoted text, identifiers, file paths and error messages exactly as written.
- Resolve vague references with the Facts and the Glossary (e.g. "the test" -> the failing test's file). Apply a glossary meaning only where the word is used as that name, not where it is an ordinary word or part of another name.
- A task stays an imperative; a question stays a question.`

export const buildSystem = (kind: Kind, speed: Speed, prefs: Prefs): string => {
  if (speed === 'short') {
    return `You tighten a developer's request to a coding agent.
Output ONLY the tightened request: no preamble, no sections, no checklist, no code fence around it.
Fix spelling and grammar, turn rough typing or mixed-language text into clear English, cut filler words, keep every fact, identifier, path and quoted text exactly. Keep the intent and scope; add nothing. Expand glossary aliases when given.`
  }
  const lines = [COMMON, `- ${SHAPES[kind]}`]
  if (kind !== 'question') {
    lines.push(
      prefs.context
        ? `- Where useful, one short line (under 160 characters) "Context: " with only the facts that help, joined by " · ". Never list project scripts there.`
        : `- The user prefers no "Context:" line: work the needed facts into the sections instead.`,
    )
    lines.push(
      prefs.doneWhen
        ? `- "Done when:" has 2-5 "- " bullets: task-specific outcomes first, then the project scripts from the Facts that check this change, in backticks, then "- you summarize what changed and why".`
        : `- The user prefers no "Done when:" section: leave it out, and leave out any checklist.`,
    )
  }
  if (speed === 'deep' && kind !== 'question') {
    lines.push(
      `- Deep mode: after the main request add "Approach options:" (2-3 short alternatives with a one-line trade-off each), "Edge cases:" (3-5 bullets) and "Test plan:" (3-5 bullets), all grounded in the request and the Facts.`,
    )
  }
  if (speed === 'deep' && kind === 'question') {
    lines.push(`- Deep mode: you may add one line listing the specific sub-questions the answer should cover.`)
  }
  return lines.join('\n')
}

export const buildPrompt = (
  request: string,
  facts: string[],
  glossary: [string, string][],
  clarification?: string,
): string => {
  const parts = [`Request:\n<<<\n${request}\n>>>`]
  if (clarification) parts.push(`The user clarified: ${clarification}`)
  if (glossary.length > 0) parts.push(`Glossary (the user's own shorthand):\n${glossary.map(([a, m]) => `- "${a}" means ${m}`).join('\n')}`)
  parts.push(facts.length > 0 ? `Facts (from the repo and this session; use only what is relevant):\n${facts.join('\n')}` : 'Facts: none')
  return parts.join('\n\n')
}

// A reply wrapped whole in a code fence is unwrapped; anything else is kept as written.
export const unfence = (text: string): string => {
  const t = text.trim()
  const m = t.match(/^```[\w-]*\n([\s\S]*?)\n```$/)
  return (m?.[1] ?? t).trim()
}

// ---------------------------------------------------------------------------------------------
// Preview: the draft split into runs, those whose words were not in the original marked added.

const norm = (w: string) => w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')

export const diffLines = (original: string, draft: string): Segment[][] => {
  const known = new Set(original.split(/\s+/).map(norm).filter(Boolean))
  return draft.split('\n').map(line => {
    const runs: Segment[] = []
    for (const token of line.match(/\S+\s*|\s+/g) ?? []) {
      const n = norm(token)
      const isAdded = n !== '' && !known.has(n)
      const prev = runs[runs.length - 1]
      if (prev && (prev.isAdded === isAdded || n === '')) prev.text += token
      else runs.push({ text: token, isAdded })
    }
    return runs.length > 0 ? runs : [{ text: ' ', isAdded: false }]
  })
}

// ---------------------------------------------------------------------------------------------
// Learning from what the person does with an accepted draft.

const DONE_WHEN = /^\s*done when:/im
const CONTEXT = /^\s*context:/im

export const sectionEdits = (draft: string, sent: string): { doneWhen?: 'kept' | 'removed'; context?: 'kept' | 'removed' } => ({
  ...(DONE_WHEN.test(draft) ? { doneWhen: DONE_WHEN.test(sent) ? 'kept' : 'removed' } : {}),
  ...(CONTEXT.test(draft) ? { context: CONTEXT.test(sent) ? 'kept' : 'removed' } : {}),
})

export const NEW_LEARNING: Learning = { doneWhen: { removed: 0, kept: 0 }, context: { removed: 0, kept: 0 } }

export const learnSections = (learning: Learning, edits: ReturnType<typeof sectionEdits>): Learning => {
  const bump = (c: SectionCounts, how?: 'kept' | 'removed'): SectionCounts =>
    how === undefined ? c : { ...c, [how]: c[how] + 1 }
  return { doneWhen: bump(learning.doneWhen, edits.doneWhen), context: bump(learning.context, edits.context) }
}

// A section is dropped once the person removed it at least twice, and more often than they kept it.
export const prefsFrom = (learning: Learning, overrides: Partial<Prefs> = {}): Prefs => ({
  doneWhen: overrides.doneWhen ?? !(learning.doneWhen.removed >= 2 && learning.doneWhen.removed > learning.doneWhen.kept),
  context: overrides.context ?? !(learning.context.removed >= 2 && learning.context.removed > learning.context.kept),
})

// One phrase of the person's own shorthand that they expanded by hand in the accepted draft.
export const learnedAlias = (original: string, draft: string, sent: string): { alias: string; meaning: string } | null => {
  const a = draft.trim().split(/\s+/)
  const b = sent.trim().split(/\s+/)
  let p = 0
  while (p < a.length && p < b.length && a[p] === b[p]) p++
  let s = 0
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++
  const removed = a.slice(p, a.length - s)
  const inserted = b.slice(p, b.length - s)
  if (removed.length < 1 || removed.length > 3 || inserted.length < 1 || inserted.length > 10) return null
  const trim = (ws: string[]) => ws.join(' ').replace(/^[^\p{L}\p{N}~"'`]+|[^\p{L}\p{N}"'`]+$/gu, '')
  const alias = trim(removed)
  const meaning = trim(inserted)
  // Only shorthand from the person's own words counts, and only an expansion of it.
  if (alias.length < 2 || meaning.length <= alias.length + 1 || !aliasRe(alias).test(original)) return null
  return { alias: alias.toLowerCase(), meaning }
}

// Starts empty: each person's glossary grows from /coach glossary add and from shorthand they expand by hand.
export const SEED_GLOSSARY: Glossary = {}

export type GlossaryCommand =
  | { op: 'add'; alias: string; meaning: string }
  | { op: 'remove'; alias: string }
  | { op: 'list' }
  | { op: 'bad'; why: string }

export const parseGlossaryCommand = (args: string): GlossaryCommand => {
  const t = args.trim()
  if (t === '' || t === 'list') return { op: 'list' }
  const add = t.match(/^add\s+(.+?)\s*=\s*(.+)$/)
  if (add) return { op: 'add', alias: (add[1] ?? '').trim().toLowerCase(), meaning: (add[2] ?? '').trim() }
  if (/^add\b/.test(t)) return { op: 'bad', why: 'Usage: /coach glossary add <alias> = <meaning>' }
  const rm = t.match(/^(remove|rm|delete)\s+(.+)$/)
  if (rm) return { op: 'remove', alias: (rm[2] ?? '').trim().toLowerCase() }
  return { op: 'bad', why: 'Usage: /coach glossary add <alias> = <meaning> | list | remove <alias>' }
}

// ---------------------------------------------------------------------------------------------
// Context packs: which facts each kind of request gets.

// Packs read only the repo, this session and CLAUDE.md: nothing from outside services goes to a model.
export type Pack = 'error' | 'failingTest' | 'gitLog' | 'branch' | 'changed' | 'risky' | 'rules' | 'scripts'

export const PACKS: Record<Kind, Pack[]> = {
  bug: ['error', 'failingTest', 'gitLog', 'changed', 'rules', 'scripts'],
  feature: ['gitLog', 'branch', 'changed', 'rules', 'scripts'],
  ui: ['gitLog', 'changed', 'rules', 'scripts'],
  question: ['gitLog'],
  refactor: ['failingTest', 'gitLog', 'changed', 'rules', 'scripts'],
  review: ['branch', 'changed', 'risky', 'rules', 'scripts'],
  other: ['branch', 'changed', 'rules'],
}

const RISKY = /(^|\/)(migrations?|auth|security|secrets?|infra|deploy|\.github|docker|helm|k8s|terraform)(\/|$)|(^|\/)(Dockerfile|docker-compose[\w.-]*\.ya?ml|package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|requirements[\w.-]*\.txt|pyproject\.toml|go\.mod|Cargo\.toml|settings\.py|config\.[\w]+)$/i

export const riskyFiles = (changed: string[]): string[] => safePaths(changed).filter(f => RISKY.test(f))
