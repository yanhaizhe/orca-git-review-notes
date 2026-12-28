import { atom, Badge, Button, Card, Checkbox, plugin, read, Row, Select, set, Stack, Text, Textarea } from 'orca'
import { agents, MAX_AI_THREADS, parseAIResults } from './ai-model'
import { t } from './i18n'
import {
  busyAtom, copyView, errorAtom, pageAtom, pageOf, runScoped, sameWorkspace, saveCopy
} from './panel-common'
import { comparisonBase } from './panel-incremental'
import type { AIIntent, AIPreview, AIResult, ReviewAgent } from './protocol'
import { suggestionDiff } from './suggestion-model'
import { replyExcerpt } from './thread-model'
import type { ResolvedLanguage, ReviewThread } from './types'

const initial = {
  agent: 'codex' as ReviewAgent, intent: 'review' as AIIntent,
  includeQuotes: false, includeReplies: false, includePaths: false, changes: false
}

const openAtom = atom('aiOpen', false)
const optionsAtom = atom('aiOptions', initial)
const selectedAtom = atom<string[]>('aiThreads', [])
const promptAtom = atom<AIPreview | null>('aiPreview', null)
const allowedAtom = atom('aiConfirmed', false)
const startedAtom = atom('aiStarted', false)
const responseAtom = atom('aiResponse', '')
const reviewedAtom = atom<AIResult[]>('aiReviewed', [])
const savedAtom = atom<string[]>('aiPosted', [])

function closeTask() {
  set(promptAtom, null)
  set(allowedAtom, false)
  set(startedAtom, false)
  set(responseAtom, '')
  set(reviewedAtom, [])
  set(savedAtom, [])
}

export function resetAI() {
  closeTask()
  set(selectedAtom, [])
  set(openAtom, false)
  set(optionsAtom, initial)
}

function chooseTask(threads: ReviewThread[], lang: ResolvedLanguage) {
  const page = pageOf(threads, 'aiSelection', 6, lang)
  const available = new Set(threads.map(thread => thread.id))
  // Don't send off-filter items or let them consume any of the eight selection slots.
  const ids = read(selectedAtom).filter(id => available.has(id))
  const selected = new Set(ids)
  const options = read(optionsAtom)
  const busy = read(busyAtom)
  const base = options.includeQuotes && options.includePaths ? comparisonBase() : undefined
  const update = (change: Partial<typeof initial>) => set(optionsAtom, { ...read(optionsAtom), ...change })
  return (
    <Stack gap="sm">
      <Text size="xs">{t(lang, 'aiSelect')}</Text>
      <Row gap="xs" wrap align="center">
        <Badge tone="accent">{t(lang, 'aiChoose', { count: ids.length })}</Badge>
        <Button size="xs" variant="ghost" disabled={busy || !selected.size}
          onPress={() => set(selectedAtom, [])}>{t(lang, 'aiClear')}</Button>
      </Row>
      {page.items.map(thread => <Checkbox key={thread.id}
        label={thread.id + ' · ' + replyExcerpt(thread.body, 72)}
        checked={selected.has(thread.id)} disabled={busy || !selected.has(thread.id) && selected.size >= MAX_AI_THREADS}
        onChange={checked => {
          const next = new Set(read(selectedAtom).filter(id => available.has(id)))
          if (checked) next.add(thread.id)
          else next.delete(thread.id)
          set(selectedAtom, [...next])
        }} />)}
      {page.controls}
      <Select label={t(lang, 'aiIntent')} value={options.intent} disabled={busy} options={[
        { value: 'review', label: t(lang, 'aiAnalyze') },
        { value: 'summary', label: t(lang, 'aiSummary') },
        { value: 'rewrite', label: t(lang, 'aiRewrite') }
      ]} onChange={value => update({ intent: value as AIIntent })} />
      <Select label={t(lang, 'aiAssignee')} value={options.agent} disabled={busy}
        options={agents.map(value => ({ label: value, value }))}
        onChange={value => update({ agent: value as ReviewAgent })} />
      <Checkbox label={t(lang, 'aiReplies')} checked={options.includeReplies} disabled={busy}
        onChange={includeReplies => update({ includeReplies })} />
      <Checkbox label={t(lang, 'aiQuotes')} checked={options.includeQuotes} disabled={busy}
        onChange={includeQuotes => update({ includeQuotes, changes: false })} />
      <Checkbox label={t(lang, 'aiPaths')} checked={options.includePaths} disabled={busy}
        onChange={includePaths => update({ includePaths, changes: false })} />
      {base ? <Checkbox label={t(lang, 'aiChanges')} checked={options.changes} disabled={busy}
        onChange={changes => update({ changes })} /> : null}
      {options.intent === 'rewrite' ? <Text size="xs" muted>{t(lang, 'aiExplain')}</Text> : null}
      <Text size="xs" tone="warning">{t(lang, 'aiPrivacy')}</Text>
      <Button size="xs" tone="accent" disabled={busy || !ids.length || ids.length > MAX_AI_THREADS}
        onPress={() => void runScoped(async scope => {
          const { changes, ...prefs } = options
          const preview = await plugin.request('notes.previewAI', {
            ...scope, ...prefs, threadIds: ids, ...(base && changes ? { base } : {})
          }, { timeoutMs: 60000 })
          if (!sameWorkspace(scope)) return
          closeTask()
          set(promptAtom, preview)
        })}>{t(lang, 'aiPrepare')}</Button>
    </Stack>
  )
}

function inspectResults(preview: AIPreview, lang: ResolvedLanguage, refresh: () => Promise<void>) {
  const response = read(responseAtom)
  const busy = read(busyAtom)
  const page = pageOf(read(reviewedAtom), 'aiOutput', 2, lang)
  return (
    <Stack gap="xs">
      <Text size="xs" muted>{t(lang, 'aiPostHint')}</Text>
      <Textarea label={t(lang, 'aiInput')} value={response} rows={5} maxLength={16384} disabled={busy}
        onChange={value => { set(responseAtom, value); set(reviewedAtom, []) }} />
      <Button size="xs" disabled={busy || !response.trim()} onPress={() => {
        set(errorAtom, null)
        set(reviewedAtom, [])
        try {
          const items = parseAIResults(response, preview.records)
          set(pageAtom, { ...read(pageAtom), aiOutput: 0 })
          set(reviewedAtom, items)
        } catch {
          set(errorAtom, t(lang, 'aiResultError'))
        }
      }}>{t(lang, 'aiParse')}</Button>
      {page.items.map(result => {
        const saved = read(savedAtom).includes(result.threadId)
        return <Stack key={result.threadId} gap="xs">
          <Text size="xs" weight="medium">{result.threadId}</Text>
          {result.kind === 'reply' ? copyView(t(lang, 'aiOutput'), '[' + t(lang, 'reviewerAI') + '] ' + result.body,
            'aiBody:' + result.threadId, lang, 4) :
            <Stack gap="xs">
              {copyView(t(lang, 'proposalDiff'), suggestionDiff(result.original, result.replacement),
                'aiPatch:' + result.threadId, lang)}
              {result.replacement ? copyView(t(lang, 'replacement'), result.replacement,
                'aiReplacement:' + result.threadId, lang, 3) : <Text size="xs" tone="warning">{t(lang, 'deleteText')}</Text>}
              {copyView(t(lang, 'reason'), result.reason, 'aiReason:' + result.threadId, lang, 3)}
            </Stack>}
          {saved ? <Badge tone="success">{t(lang, 'aiApplied')}</Badge> :
            <Button size="xs" disabled={busy} onPress={() => void runScoped(async scope => {
              await plugin.request('notes.applyAI', { ...scope, token: preview.token, confirmed: true, result })
              if (!sameWorkspace(scope)) return
              set(savedAtom, [...read(savedAtom), result.threadId])
              await refresh()
            })}>{t(lang, result.kind === 'reply' ? 'aiApplyReply' : 'aiApplyProposal')}</Button>}
        </Stack>
      })}
      {page.controls}
    </Stack>
  )
}

function reviewTask(preview: AIPreview, lang: ResolvedLanguage, refresh: () => Promise<void>) {
  const busy = read(busyAtom)
  const confirmed = read(allowedAtom)
  const started = read(startedAtom)
  return (
    <Stack gap="sm">
      <Text size="xs" muted>{t(lang, 'aiTicketHint')}</Text>
      <Textarea label={t(lang, 'aiTask')} value={preview.prompt} rows={12} />
      <Row gap="xs" wrap>
        <Button size="xs" onPress={() => void saveCopy('review-task', preview.prompt)}>{t(lang, 'aiSave')}</Button>
        <Button size="xs" variant="ghost" disabled={busy} onPress={closeTask}>{t(lang, 'aiBack')}</Button>
      </Row>
      {!preview.canLaunch ? <Text size="xs" muted>{t(lang, 'aiDisabled')}</Text> : started ?
        <Text size="xs" tone="success">{t(lang, 'aiStarted', { agent: preview.agent })}</Text> :
        <Stack gap="xs">
          <Text size="xs" tone="warning">{t(lang, 'aiWarning')}</Text>
          <Checkbox label={t(lang, 'aiEnabled')} checked={confirmed} disabled={busy}
            onChange={value => set(allowedAtom, value)} />
          <Button size="xs" disabled={busy || !confirmed} onPress={() => {
            if (!read(allowedAtom)) return
            set(allowedAtom, false)
            void runScoped(async scope => {
              await plugin.request('notes.launchAI', { ...scope, token: preview.token, confirmed: true })
              if (sameWorkspace(scope)) set(startedAtom, true)
            })
          }}>{t(lang, 'aiLaunch', { agent: preview.agent })}</Button>
        </Stack>}
      {inspectResults(preview, lang, refresh)}
    </Stack>
  )
}

export function aiButton(lang: ResolvedLanguage) {
  const open = read(openAtom)
  return (
    <Button size="xs" variant="ghost" onPress={() => set(openAtom, !open)}>
      {t(lang, open ? 'aiCollapse' : 'aiTool')}
    </Button>
  )
}

export function renderAI(threads: ReviewThread[], lang: ResolvedLanguage, refresh: () => Promise<void>) {
  if (!read(openAtom)) return null
  const preview = read(promptAtom)
  return (
    <Card title={t(lang, 'aiTool')}>
      {preview ? reviewTask(preview, lang, refresh) : chooseTask(threads, lang)}
    </Card>
  )
}
