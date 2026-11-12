// Prompt Coach v2 (plugin name kept: prompt-enhancer).
//
// Live coach: a one-line band above the prompt scores the draft as you type (local heuristics only).
// Rewrite: "++" fast, "+++" deep, "++?" clarify first, "++short" tighten only, a trailing " ++" in place,
// or /enhance <text>. The rewrite shows in the Prompt Coach pane: a accept, e edit, r regenerate, u undo.
// Learning: edits made after accepting adapt the rewrite; a personal glossary expands shorthand.
// Only the rewrite request (your words and the selected context) ever goes to a model.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import type { PromptCoachLast, PromptCoachSpeed, PromptCoachView } from '../types'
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
  isSlashCommand,
  learnSections,
  learnedAlias,
  parseGlossaryCommand,
  parseTrigger,
  prefsFrom,
  sectionEdits,
  unfence,
  vagueReferent,
} from './coach'
import type { Glossary, Learning, Speed } from './coach'
import { contextLine, factLines, gatherFacts, gitFacts, mentionedFiles } from './context'
import type { Facts } from './context'

const PANE = 'prompt-coach'
const TITLE = 'Prompt Coach'
const DEBOUNCE_MS = 250
const REFILL_DELAY_MS = 150 // the engine settles the box after a drop or a command; our text goes in after
const TIMEOUT_MS: Record<PromptCoachSpeed, number> = { fast: 30_000, clarify: 30_000, deep: 60_000, short: 15_000 }
const MAX_TOKENS: Record<PromptCoachSpeed, number> = { fast: 900, clarify: 900, deep: 1800, short: 400 }

// Store keys (kept across sessions, never sent anywhere but as style lines inside a rewrite request).
const K_COACH_ON = 'coachOn'
const K_GLOSSARY = 'glossary'
const K_LEARNING = 'learning'
const K_PENDING = 'pendingAliases'

const last = atom({ plugin: 'prompt-enhancer', key: 'last' } as const, null, { shape: 'last-2' })
const coach = atom({ plugin: 'prompt-enhancer', key: 'coach' } as const, null)
const view = atom({ plugin: 'prompt-enhancer', key: 'view' } as const, { mode: 'idle' }, { shape: 'view-1' })
const isCoachOn = atom({ plugin: 'prompt-enhancer', key: 'isCoachOn' } as const, true)

const EMPTY_FACTS: Facts = { changed: [], mentioned: [], scripts: [], gitLog: [], risky: [], rules: [] }

const HELP = [
  'Prompt Coach',
  '  ++ <request>       fast rewrite (sonnet)          +++ <request>   deep: approaches, edge cases, test plan (opus)',
  '  ++? <request>      ask what is unclear first       ++short <text>  tighten only (haiku)',
  '  <draft> ++         rewrite the draft in place      /enhance <text> | undo | show',
  '  Pane keys: a accept · e edit (fill, keep pane) · r regenerate · u undo · x close · 1-3 pick · s skip',
  '  (keys work while the pane has focus: ctrl+x tab or a click; Esc hands the keys back) · /enhance show reopens it',
  '  /coach on|off · /coach glossary add <alias> = <meaning> | list | remove <alias> · /coach reset · /coach status',
].join('\n')

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

const loadGlossary = async ($: EngineInterface): Promise<Glossary> => {
  const g = await $.store.get(K_GLOSSARY).catch(() => undefined)
  if (!isRecord(g)) return { ...SEED_GLOSSARY }
  return Object.fromEntries(Object.entries(g).filter((kv): kv is [string, string] => typeof kv[1] === 'string'))
}

const loadLearning = async ($: EngineInterface): Promise<Learning> => {
  const l = await $.store.get(K_LEARNING).catch(() => undefined)
  if (!isRecord(l) || !isRecord(l.doneWhen) || !isRecord(l.context)) return NEW_LEARNING
  const counts = (c: Record<string, unknown>) => ({ removed: Number(c.removed) || 0, kept: Number(c.kept) || 0 })
  return { doneWhen: counts(l.doneWhen), context: counts(l.context) }
}

const pick = (v: unknown, fallback: string) => (typeof v === 'string' && v.trim() !== '' ? v : fallback)
let models: Record<Speed, string> = { fast: 'sonnet', clarify: 'sonnet', deep: 'claude-opus-5-5', short: 'haiku' }

// Module state for the typing path only: cheap, and rebuilt by session.start after a reload.
let glossaryCache: Glossary = { ...SEED_GLOSSARY }
let coachOnCache = true
let debounce: Timer | undefined
let lastVerdict = 'null'
// A trailing trigger fires only once typing pauses, so " ++" can still grow into " +++", " ++?" or " ++short".
const INLINE_WAIT_MS = 800
const INLINE_END = /\s(\+\+\+|\+\+\?|\+\+short|\+\+)$/i
const INLINE_SPEED: Record<string, Speed> = { '+++': 'deep', '++?': 'clarify', '++short': 'short', '++': 'fast' }
let inlineTimer: Timer | undefined
let isTrailingOn = true
// The last draft a trailing trigger took: typed again, it is sent exactly as typed ("I know C ++").
let asTyped = ''
// One rewrite at a time.
let isBusy = false
const BUSY = 'Prompt Coach is still on the last rewrite.'
// Prompts no person typed here (task notices, schedules, other sessions) are never rewritten.
const AUTOMATED = new Set(['task-notification', 'scheduled-trigger', 'peer', 'peer-send-message', 'projects-relay', 'channel', 'coordinator', 'observer', 'observer-activity'])

const cancelTimers = () => {
  debounce?.cancel()
  inlineTimer?.cancel()
  inlineTimer = undefined
}

type Found = { speed: Speed; request: string; isTrailing: boolean }

// A leading trigger ("++ fix it") or, when Enter beats the pause, a trailing one ("fix it ++").
const triggerOf = (text: string): Found | null => {
  const lead = parseTrigger(text)
  if (lead !== null) return { ...lead, request: lead.request.replace(INLINE_END, '').trim(), isTrailing: false }
  if (!isTrailingOn) return null
  const t = text.trimEnd()
  const end = t.match(INLINE_END)
  if (!end) return null
  const request = t.slice(0, end.index).trim()
  if (request === '' || isSlashCommand(request)) return null
  return { speed: INLINE_SPEED[(end[1] ?? '').toLowerCase()] ?? 'fast', request, isTrailing: true }
}

const setVerdict = async ($: EngineInterface, text: string | null) => {
  const verdict = text === null || !coachOnCache ? null : coachText(text, glossaryCache)
  const key = JSON.stringify(verdict)
  if (key === lastVerdict) return
  lastVerdict = key
  await update($, coach, () => verdict)
}

const openPane = async ($: EngineInterface, focus: boolean): Promise<boolean> => {
  try {
    const r = await $.ui.open({ id: PANE, title: TITLE, ...(focus ? { focus: true as const } : {}) })
    return r.isPlaced
  } catch {
    return false
  }
}

const closePane = async ($: EngineInterface) => {
  await $.ui.close({ id: PANE }).catch(() => undefined)
  await update($, view, (): PromptCoachView => ({ mode: 'idle' }))
}

// False when the box could not be written (a dialog is up, or the write failed).
const fill = async ($: EngineInterface, text: string): Promise<boolean> => {
  try {
    const r = await $.prompt.fill({ text })
    return r?.isFilled !== false
  } catch {
    $.ui.toast('Prompt Coach could not write to the prompt box.')
    return false
  }
}

// After a drop or a command the engine clears the box; our text goes in once it has.
const fillLater = async ($: EngineInterface, text: string, focusPane = false) => {
  try {
    await $.clock.sleep(REFILL_DELAY_MS)
    if (focusPane) await openPane($, true) // focus is granted only over an empty composer
    await fill($, text)
  } catch {
    $.ui.toast('Prompt Coach could not write to the prompt box.')
  }
}

// ------------------------------------------------------------------------------------------
// The rewrite.

const rewrite = async ($: EngineInterface, request: string, speed: Speed, clarification: string | null): Promise<PromptCoachLast> => {
  const kind = detectKind(request)
  const model = models[speed]
  await update($, view, (): PromptCoachView => ({ mode: 'working', request, speed, model }))
  $.ui.status(`✨ Prompt Coach: ${speed} rewrite with ${model}…`)
  let facts = EMPTY_FACTS
  let draft = ''
  try {
    const glossary = await loadGlossary($)
    const hits = glossaryHits(`${request} ${clarification ?? ''}`, glossary)
    facts = speed === 'short' ? EMPTY_FACTS : await gatherFacts($, request, kind)
    const prefs = prefsFrom(await loadLearning($))
    const r = await $.model.complete({
      model,
      system: buildSystem(kind, speed, prefs),
      prompt: buildPrompt(request, factLines(facts), hits, clarification ?? undefined),
      maxTokens: MAX_TOKENS[speed],
      timeoutMs: TIMEOUT_MS[speed],
    })
    if (r.isAnswered) draft = unfence(r.text).replace(/^\++\s*/, '')
  } catch {
    // Falls through to the words-kept draft.
  }
  const isFallback = draft === ''
  if (isFallback) {
    const context = speed === 'short' ? '' : contextLine(facts)
    draft = context ? `${request}\n\n${context}` : request
    $.ui.toast(`No rewrite from ${model}; your words are kept${context ? ', context added' : ''}.`)
  }
  const done: PromptCoachLast = { original: request, draft, kind, speed, model, clarification, isFallback, isAccepted: false }
  await update($, last, () => done)
  await update($, view, (): PromptCoachView => ({ mode: 'preview' }))
  $.ui.status(undefined)
  return done
}

// What clarify-first offers: files the request names, or files changed lately.
const clarifyChoices = async ($: EngineInterface, request: string): Promise<string[]> => {
  try {
    const git = await gitFacts($)
    const mentioned = await mentionedFiles($, request, git !== null)
    const choices = [...mentioned, ...(git?.changed ?? [])]
    return [...new Set(choices)].slice(0, 3)
  } catch {
    return []
  }
}

type Origin = 'submit' | 'inline' | 'command'

// Starts a rewrite: clarify first where a critical gap remains, else rewrite into the pane.
// Where no pane can be drawn, the draft goes straight into the prompt box (v1's behaviour).
const begin = async ($: EngineInterface, request: string, speed: Speed, origin: Origin): Promise<string> => {
  if (isBusy) {
    if (origin !== 'inline') void fillLater($, request)
    return `${BUSY} Nothing was sent${origin === 'inline' ? '' : '; your words are back in the box'}.`
  }
  isBusy = true
  try {
    return await beginRewrite($, request, speed, origin)
  } finally {
    isBusy = false
  }
}

const beginRewrite = async ($: EngineInterface, request: string, speed: Speed, origin: Origin): Promise<string> => {
  const words = origin === 'inline' ? '' : ' Your words are back in the box.'
  const isPlaced = await openPane($, false)
  if (!isPlaced) {
    const done = await rewrite($, request, speed, null)
    // Filled for the person: what they then send teaches the coach as an accepted draft does.
    await update($, last, l => (l === null ? l : { ...l, isAccepted: true }))
    void fillLater($, done.draft)
    return '✨ Draft is in your prompt box: edit it or press Enter to send. /enhance undo restores your original.'
  }
  if (speed !== 'short') {
    const kind = detectKind(request)
    const glossary = await loadGlossary($)
    const gap = clarifyGap(request, kind, glossary)
    if (speed === 'clarify' || gap !== null) {
      const choices = await clarifyChoices($, request)
      if (speed === 'clarify' || choices.length >= (gap === 'referent' ? 2 : 1)) {
        const vague = vagueReferent(request, glossary)
        const question =
          gap === 'referent' && vague
            ? `What does "${vague}" refer to?`
            : gap === 'location'
              ? 'Where does this bug show up?'
              : 'Anything to pin down before the rewrite?'
        await update($, view, (): PromptCoachView => ({ mode: 'clarify', request, speed, kind, question, choices }))
        if (origin !== 'inline') void fillLater($, request, true)
        const how = choices.length === 0 ? 'type an answer in its pane' : `pick ${choices.length === 1 ? '1' : `1-${choices.length}`} in its pane, type an answer`
        return `Prompt Coach asks first: ${how}, or s to skip.${words}`
      }
    }
  }
  await rewrite($, request, speed, null)
  if (origin !== 'inline') void fillLater($, request, true)
  return `✨ Rewrite ready in the Prompt Coach pane: a accept · e edit · r regenerate · u undo.${words}`
}

// ------------------------------------------------------------------------------------------
// Learning: what the person did with a draft they accepted, read when they send.

const learnOnSend = async ($: EngineInterface, sent: string) => {
  const prev = await read($, last)
  if (prev === null || !prev.isAccepted) return
  await update($, last, l => (l === null ? l : { ...l, isAccepted: false }))
  const before = await loadLearning($)
  const after = learnSections(before, sectionEdits(prev.draft, sent))
  await $.store.set(K_LEARNING, after)
  const was = prefsFrom(before)
  const now = prefsFrom(after)
  if (was.doneWhen && !now.doneWhen) $.ui.toast('Prompt Coach: leaving out "Done when:" from now on (you removed it twice). /coach reset undoes.')
  if (was.context && !now.context) $.ui.toast('Prompt Coach: leaving out the "Context:" line from now on. /coach reset undoes.')
  const alias = learnedAlias(prev.original, prev.draft, sent)
  if (alias === null) return
  const glossary = await loadGlossary($)
  if (glossary[alias.alias] !== undefined) return
  const pending = await $.store.get(K_PENDING).catch(() => undefined)
  const seen: Record<string, { meaning: string; count: number }> = isRecord(pending)
    ? (pending as Record<string, { meaning: string; count: number }>)
    : {}
  const prior = seen[alias.alias]
  const count = prior && prior.meaning.toLowerCase() === alias.meaning.toLowerCase() ? prior.count + 1 : 1
  if (count >= 2) {
    const next = { ...glossary, [alias.alias]: alias.meaning }
    await $.store.set(K_GLOSSARY, next)
    glossaryCache = next
    const { [alias.alias]: _, ...rest } = seen
    await $.store.set(K_PENDING, rest)
    $.ui.toast(`Prompt Coach learned "${alias.alias}" = ${alias.meaning}. /coach glossary remove ${alias.alias} to forget it.`)
  } else {
    await $.store.set(K_PENDING, { ...seen, [alias.alias]: { meaning: alias.meaning, count } })
  }
}

// ------------------------------------------------------------------------------------------
// Pane actions.

const accept = async ($: EngineInterface, keepPane: boolean) => {
  const prev = await read($, last)
  if (prev === null) return
  await fill($, prev.draft)
  await update($, last, l => (l === null ? l : { ...l, isAccepted: true }))
  if (!keepPane) await closePane($)
}

const undo = async ($: EngineInterface) => {
  const prev = await read($, last)
  if (prev !== null) {
    await fill($, prev.original)
    await update($, last, l => (l === null ? l : { ...l, isAccepted: false }))
  }
  await closePane($)
}

const alone = async ($: EngineInterface, work: () => Promise<unknown>) => {
  if (isBusy) return void $.ui.toast(BUSY)
  isBusy = true
  try {
    await work()
  } finally {
    isBusy = false
  }
}

const regenerate = async ($: EngineInterface) => {
  const prev = await read($, last)
  if (prev === null) return
  await alone($, () => rewrite($, prev.original, prev.speed, prev.clarification))
}

const answer = async ($: EngineInterface, clarification: string | null) => {
  const v = await read($, view)
  if (v.mode !== 'clarify') return
  await alone($, () => rewrite($, v.request, v.speed, clarification))
}

// The pause after a trailing trigger is over: rewrite in place, unless the box moved on meanwhile.
const fireInline = async ($: EngineInterface, raw: string, request: string, speed: Speed) => {
  const box = await $.prompt.read().catch(() => null)
  if (box !== null && box.text !== raw) return
  if (isBusy) return void $.ui.toast(BUSY)
  debounce?.cancel()
  void setVerdict($, null)
  asTyped = raw.trim()
  if (!(await fill($, request))) return
  $.ui.toast(await begin($, request, speed, 'inline'))
}

export const register: Register = (on, options) => {
  models = {
    fast: pick(options.fastModel, 'sonnet'),
    clarify: pick(options.fastModel, 'sonnet'),
    deep: pick(options.deepModel, 'claude-opus-5-5'),
    short: pick(options.shortModel, 'haiku'),
  }
  isTrailingOn = options.trailingTrigger !== false

  // ------------------------------------------------------------------------------------------
  // Events.

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'enhance',
      description: 'Rewrite a request into a clearer prompt (same as starting it with ++)',
      argumentHint: '<request> | undo',
    })
    await $.command.register({
      name: 'coach',
      description: 'Prompt Coach: live hints band on/off, glossary, learning, help',
      argumentHint: 'on | off | status | reset | glossary add <alias> = <meaning> | glossary list | glossary remove <alias>',
    })
    isBusy = false
    asTyped = ''
    try {
      const stored = await $.store.get(K_GLOSSARY)
      if (!isRecord(stored)) await $.store.set(K_GLOSSARY, SEED_GLOSSARY)
      glossaryCache = await loadGlossary($)
      coachOnCache = (await $.store.get(K_COACH_ON)) !== false
      await update($, isCoachOn, () => coachOnCache)
      // A reload keeps $.state: a verdict from before it, or a rewrite it cut off, would hang on.
      lastVerdict = 'null'
      await update($, coach, () => null)
      await update($, view, (v): PromptCoachView => (v.mode === 'working' ? { mode: 'idle' } : v))
    } catch {
      // Defaults stand.
    }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.isMeta === true || AUTOMATED.has(e.origin?.kind)) return next(e)
    cancelTimers()
    await setVerdict($, null)
    const found = triggerOf(e.text)
    // The same draft again after a trailing trigger took it: the person means the "++" literally.
    const trigger = found?.isTrailing && e.text.trim() === asTyped ? null : found
    asTyped = found?.isTrailing && trigger !== null ? e.text.trim() : ''
    if (trigger === null) {
      if (!isSlashCommand(e.text)) await learnOnSend($, e.text).catch(() => undefined)
      return next(e)
    }
    if (trigger.request === '') return { drop: 'Type your request after ++ (e.g. "++ fix the flaky cart test"). +++ deep · ++? clarify · ++short tighten.' }
    const said = await begin($, trigger.request, trigger.speed, 'submit')
    return { drop: trigger.isTrailing ? `${said} (To send it with the ++ as typed, add it again and press Enter.)` : said }
  }).catch(($, e, next) => {
    if (next.called || e.isMeta === true || AUTOMATED.has(e.origin?.kind)) return next(e)
    const trigger = triggerOf(e.text)
    // A failed rewrite must never send the raw "++ ..." prompt to Claude: keep the words, send nothing.
    if (trigger === null) return next(e)
    if (trigger.request !== '') void fillLater($, trigger.request)
    return { drop: 'Prompt Coach failed and nothing was sent. Your words are back in the box.' }
  })

  // Every key: the live coach (debounced, no I/O) and the trailing in-place trigger (" ++", " +++",
  // " ++?", " ++short"), which waits for a pause in typing; any further key cancels it.
  on('prompt.edit', async ($, e, next) => {
    const box = await next(e)
    inlineTimer?.cancel()
    inlineTimer = undefined
    const end = isTrailingOn && box.cursor === box.text.length ? box.text.match(INLINE_END) : null
    if (end && e.inputText !== '' && box.text.trim() !== asTyped) {
      const raw = box.text
      const request = raw.slice(0, end.index).trim()
      const speed = INLINE_SPEED[(end[1] ?? '').toLowerCase()] ?? 'fast'
      if (request !== '' && parseTrigger(request) === null && !isSlashCommand(request)) {
        inlineTimer = $.clock.after(INLINE_WAIT_MS, () => {
          inlineTimer = undefined
          void fireInline($, raw, request, speed).catch(() => $.ui.toast('Prompt Coach failed; your words are kept.'))
        })
      }
    }
    debounce?.cancel()
    if (!coachOnCache || box.text.trim() === '' || isSlashCommand(box.text)) {
      if (lastVerdict !== 'null') void setVerdict($, null)
      return box
    }
    const text = box.text
    debounce = $.clock.after(DEBOUNCE_MS, () => void setVerdict($, text))
    return box
  })

  // The box changed with no key of ours to see (history recalled, cleared, another mod's fill):
  // a trailing trigger still waiting no longer stands.
  on('prompt.change', ($, e, next) => {
    inlineTimer?.cancel()
    inlineTimer = undefined
    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.end', ($, e, next) => {
    cancelTimers()
    return next(e)
  }).catch(($, e, next) => next(e))

  on('command.run', { command: 'enhance' }, async ($, e) => {
    const args = e.args.trim()
    if (args === 'undo') {
      const prev = await read($, last)
      if (prev === null) return { text: 'Nothing to undo yet.' }
      void fillLater($, prev.original)
      await update($, last, l => (l === null ? l : { ...l, isAccepted: false }))
      return { text: 'Your original request is back in the prompt box.' }
    }
    if (args === 'show') {
      const v = await read($, view)
      if (v.mode === 'idle' && (await read($, last)) !== null) await update($, view, (): PromptCoachView => ({ mode: 'preview' }))
      const isPlaced = await openPane($, false)
      return { text: isPlaced ? 'Prompt Coach pane opened.' : 'Prompt Coach pane cannot be drawn here (too narrow, or no surface places panes).' }
    }
    if (args === '') return { text: HELP }
    const trigger = parseTrigger(args) ?? { speed: 'fast' as const, request: args }
    if (trigger.request === '') return { text: HELP }
    try {
      return { text: await begin($, trigger.request, trigger.speed, 'command') }
    } catch {
      void fillLater($, trigger.request)
      return { text: 'Prompt Coach failed; your words are back in the box.' }
    }
  })

  on('command.run', { command: 'coach' }, async ($, e) => {
    const args = e.args.trim()
    const [verb = ''] = args.split(/\s+/)
    const rest = args.slice(verb.length).trim()
    if (verb === 'on' || verb === 'off') {
      coachOnCache = verb === 'on'
      await $.store.set(K_COACH_ON, coachOnCache)
      await update($, isCoachOn, () => coachOnCache)
      if (!coachOnCache) await setVerdict($, null)
      return { text: `Prompt Coach live hints are ${verb}.` }
    }
    if (verb === 'glossary') {
      const cmd = parseGlossaryCommand(rest)
      const glossary = await loadGlossary($)
      if (cmd.op === 'bad') return { text: cmd.why }
      if (cmd.op === 'list') {
        const rows = Object.entries(glossary).map(([a, m]) => `  ${a} → ${m}`)
        return { text: rows.length > 0 ? `Prompt Coach glossary:\n${rows.join('\n')}` : 'The glossary is empty.' }
      }
      if (cmd.op === 'add') {
        if (cmd.alias === '' || cmd.meaning === '') return { text: 'Usage: /coach glossary add <alias> = <meaning>' }
        const next = { ...glossary, [cmd.alias]: cmd.meaning }
        await $.store.set(K_GLOSSARY, next)
        glossaryCache = next
        return { text: `Glossary: "${cmd.alias}" → ${cmd.meaning}` }
      }
      if (glossary[cmd.alias] === undefined) return { text: `"${cmd.alias}" is not in the glossary.` }
      const { [cmd.alias]: _, ...next } = glossary
      await $.store.set(K_GLOSSARY, next)
      glossaryCache = next
      return { text: `Removed "${cmd.alias}" from the glossary.` }
    }
    if (verb === 'reset') {
      await $.store.set(K_LEARNING, NEW_LEARNING)
      await $.store.delete(K_PENDING)
      return { text: 'Prompt Coach forgot the learned section preferences ("Done when:" and "Context:" are back).' }
    }
    if (verb === 'status') {
      const prefs = prefsFrom(await loadLearning($))
      const glossary = await loadGlossary($)
      return {
        text: [
          `Live hints: ${coachOnCache ? 'on' : 'off'}`,
          `Models: ++ ${models.fast} · +++ ${models.deep} · ++short ${models.short}`,
          `Learned: "Done when:" ${prefs.doneWhen ? 'kept' : 'left out'} · "Context:" ${prefs.context ? 'kept' : 'left out'}`,
          `Glossary: ${Object.keys(glossary).length} entries (/coach glossary list)`,
        ].join('\n'),
      }
    }
    return { text: HELP }
  })

  // ------------------------------------------------------------------------------------------
  // Drawing.

  // The band above the prompt is shared: one line of ours, then whatever the other mods draw.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const below = await next(e)
    if (e.props.hasSurvey) return below
    const [isOn, verdict] = await Promise.all([read($, isCoachOn), read($, coach)])
    if (!isOn || verdict === null || verdict.score >= 80 || verdict.hints.length === 0) return below
    const { Box, Text } = $.ui.resolve(e)
    const color = verdict.score < 50 ? 'error' : 'warning'
    return (
      <Box flexDirection="column">
        <Box width={Math.max(10, e.props.bodyColumns)}>
          <Text wrap="truncate-end">
            <Text color={color} bold>{`✎ ${verdict.score}`}</Text>
            <Text dimColor>{` ${verdict.kind} · `}</Text>
            {verdict.hints.join(' · ')}
            <Text dimColor>{'   ++ fast · +++ deep · ++? ask'}</Text>
          </Text>
        </Box>
        {below}
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const t = $.ui.resolve(e)
    const { Box, Text, Button } = t
    const v = await read($, view)
    const prev = await read($, last)
    const keys = (s: string) => <Text dimColor>{s}</Text>

    if (v.mode === 'clarify') {
      const Input = 'Input' in t ? t.Input : undefined
      return (
        <Box flexDirection="column" gap={1}>
          <Text bold>{v.question}</Text>
          <Text dimColor>{`“${v.request}”`}</Text>
          <Box flexDirection="column">
            {v.choices.map((choice, i) => (
              <Button key={`choice-${i + 1}`} hotkey={String(i + 1)} onPress={() => answer($, choice)}>
                {choice}
              </Button>
            ))}
          </Box>
          {Input && <Input key="answer" placeholder="or type the answer and press Enter" onSubmit={(value: string) => answer($, value.trim() || null)} />}
          <Box gap={2}>
            <Button key="skip" hotkey="s" label="Skip, rewrite as is" onPress={() => answer($, null)} />
            <Button key="cancel" hotkey="u" role="dismiss" label="Cancel" onPress={() => closePane($)} />
          </Box>
          {keys('1-3 pick · s skip · u cancel (your words stay in the box) · Esc back to the prompt')}
        </Box>
      )
    }

    if (v.mode === 'working') {
      return (
        <Box flexDirection="column" gap={1}>
          <Text>{`✨ ${v.speed} rewrite with ${v.model}…`}</Text>
          <Text dimColor>{v.request}</Text>
        </Box>
      )
    }

    if (v.mode === 'preview' && prev !== null) {
      const lines = diffLines(prev.original, prev.draft)
      return (
        <Box flexDirection="column" gap={1}>
          <Text dimColor>{`${prev.kind} · ${prev.speed} · ${prev.model}${prev.isFallback ? ' · no rewrite, your words kept' : ''}${prev.clarification ? ` · about: ${prev.clarification}` : ''}`}</Text>
          <Box flexDirection="column">
            <Text dimColor bold>Original</Text>
            <Text dimColor>{prev.original}</Text>
          </Box>
          <Box flexDirection="column">
            <Text bold>Rewrite <Text color="success">(added words in green)</Text></Text>
            {lines.map(runs => (
              <Text>
                {runs.map(r => (r.isAdded ? <Text color="success">{r.text}</Text> : r.text))}
              </Text>
            ))}
          </Box>
          <Box gap={2}>
            <Button key="accept" hotkey="a" variant="primary" label="Accept" onPress={() => accept($, false)} />
            <Button key="edit" hotkey="e" label="Edit" onPress={() => accept($, true)} />
            <Button key="regenerate" hotkey="r" label="Regenerate" onPress={() => regenerate($)} />
            <Button key="undo" hotkey="u" label="Undo" onPress={() => undo($)} />
            <Button key="close" hotkey="x" role="dismiss" label="Close" onPress={() => closePane($)} />
          </Box>
          {keys('a accept (fill box) · e edit (fill box, keep pane) · r regenerate · u undo (your original) · x close · Esc back to the prompt')}
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        <Text dimColor>Nothing to preview yet.</Text>
        <Button key="close" hotkey="x" role="dismiss" label="Close" onPress={() => closePane($)} />
        <Text dimColor>Start a prompt with ++ (fast), +++ (deep), ++? (clarify first) or ++short (tighten).</Text>
      </Box>
    )
  })
}
