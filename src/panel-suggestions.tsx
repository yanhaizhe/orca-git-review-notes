import { atom, Badge, Button, Card, Checkbox, plugin, read, Row, Select, set, Stack, Text, Textarea } from 'orca'
import { t } from './i18n'
import { identity } from './inbox'
import { busyAtom, copyView, draftKey, formatShortTime, pageOf, resetThreadPage, runScoped, sameWorkspace } from './panel-common'
import type { Inbox } from './panel-inbox'
import type { SuggestionDecision, SuggestionSource } from './protocol'
import { suggestionDiff, validChange } from './suggestion-model'
import { locationState } from './thread-model'
import type { ResolvedLanguage, ReviewThread, ThreadFilter, WorkspaceSnapshot } from './types'

type Draft = { source: SuggestionSource; replacement: string; reason: string; remove: boolean }
type Selection = NonNullable<ThreadFilter['suggestions']>
const draftsAtom = atom<Record<string, Draft>>('proposalDrafts', {})
const currentAtom = atom<string | null>('proposalsFor', null)
const pendingAtom = atom<SuggestionDecision | null>('proposalDecision', null)
export const proposalFilterAtom = atom<Selection>('proposalFilter', 'all')

export function resetProposals() {
  set(currentAtom, null)
  set(pendingAtom, null)
  set(proposalFilterAtom, 'all')
}

export function proposalFilterLabel(lang: ResolvedLanguage) {
  const filter = read(proposalFilterAtom)
  return filter === 'all' ? '' : t(lang, filter === 'stale' ? 'staleProposals' : filter)
}

export function proposalFilter(lang: ResolvedLanguage) {
  return <Select label={t(lang, 'proposals')} value={read(proposalFilterAtom)}
    options={(['all', 'proposed', 'stale', 'accepted', 'rejected', 'withdrawn'] as const).map(value => ({
      value, label: t(lang, value === 'all' ? 'allProposals' : value === 'stale' ? 'staleProposals' : value)
    }))}
    onChange={value => { set(proposalFilterAtom, value as Selection); resetThreadPage() }} />
}

function clearDraft(key: string) {
  const next = { ...read(draftsAtom) }
  delete next[key]
  set(draftsAtom, next)
}

function loadSource(key: string, threadId: string) {
  void runScoped(async scope => {
    const source = await plugin.request('notes.suggestionSource', { ...scope, threadId })
    if (!sameWorkspace(scope)) return
    const drafts = read(draftsAtom)
    const existing = drafts[key]
    set(draftsAtom, { ...drafts, [key]: existing ? { ...existing, source } :
      { source, replacement: source.original, reason: '', remove: false } })
  })
}

function editor(key: string, draft: Draft, lang: ResolvedLanguage, refresh: () => Promise<void>) {
  const busy = read(busyAtom)
  const change = (fields: Partial<Draft>) => {
    const drafts = read(draftsAtom)
    set(draftsAtom, { ...drafts, [key]: { ...drafts[key], ...fields } })
  }
  const { source, remove, reason } = draft
  const replacement = remove ? '' : draft.replacement
  const valid = validChange(source.original, replacement, reason) && (remove || !!replacement.trim())
  return (
    <Stack gap="xs">
      {copyView(t(lang, 'originalText'), source.original, 'original:' + key, lang, 4)}
      <Checkbox label={t(lang, 'deleteText')} checked={remove} disabled={busy}
        onChange={value => change({ remove: value })} />
      {!remove ? <Textarea label={t(lang, 'replacement')} value={draft.replacement} rows={4}
        disabled={busy} maxLength={8192} onChange={value => change({ replacement: value })} /> : null}
      <Textarea label={t(lang, 'reason')} value={reason} maxLength={3000} rows={2}
        disabled={busy} onChange={value => change({ reason: value })} />
      {source.original !== replacement ? copyView(t(lang, 'proposalDiff'),
        suggestionDiff(source.original, replacement), 'newDiff:' + key, lang) : null}
      <Row gap="xs" wrap>
        <Button size="xs" variant="ghost" disabled={busy}
          onPress={() => loadSource(key, source.threadId)}>{t(lang, 'refreshSource')}</Button>
        <Button size="xs" variant="ghost" disabled={busy}
          onPress={() => clearDraft(key)}>{t(lang, 'discardProposal')}</Button>
        <Button size="xs" tone="accent" disabled={!valid || busy} onPress={() => void runScoped(async scope => {
          await plugin.request('notes.addSuggestion', { ...scope, ...source, replacement, reason })
          if (!sameWorkspace(scope)) return
          clearDraft(key)
          await refresh()
        })}>{t(lang, 'submitProposal')}</Button>
      </Row>
    </Stack>
  )
}

export function suggestionsButton(thread: ReviewThread, lang: ResolvedLanguage) {
  const open = read(currentAtom) === thread.id
  const proposals = thread.review?.suggestions ?? []
  return (
    <Button size="xs" variant="ghost" onPress={() => {
      set(pendingAtom, null)
      set(currentAtom, open ? null : thread.id)
    }}>{open ? t(lang, 'closeProposal') : proposals.length
      ? t(lang, 'proposalCount', { count: proposals.length }) : t(lang, 'proposals')}</Button>
  )
}

export function renderSuggestions(
  view: Inbox, snapshot: WorkspaceSnapshot, thread: ReviewThread, lang: ResolvedLanguage, refresh: () => Promise<void>
) {
  const proposals = thread.review?.suggestions ?? []
  if (read(currentAtom) !== thread.id) return null
  const pending = read(pendingAtom)
  const busy = read(busyAtom)
  const key = JSON.stringify([draftKey(snapshot), thread.id])
  const draft = read(draftsAtom)[key]
  const page = pageOf([...proposals].reverse(), 'suggestions:' + thread.id, 1, lang)
  const disabled = ['orphaned', 'line-fallback', 'ambiguous'].includes(locationState(thread))
  return (
    <Card title={t(lang, 'proposals')}>
      <Stack gap="sm">
        <Text size="xs" muted>{t(lang, 'proposalNote')}</Text>
        {disabled ? <Text size="xs" tone="warning">{t(lang, 'proposalNeedsQuote')}</Text> : null}
        {draft ? editor(key, draft, lang, refresh) :
          <Button size="xs" disabled={disabled || busy} onPress={() => loadSource(key, thread.id)}>
            {t(lang, 'newProposal')}
          </Button>}
        {page.items.map(item => {
          const stale = thread.staleSuggestionIds?.includes(item.id)
          const confirm = pending?.threadId === thread.id && pending.suggestionId === item.id &&
            pending.expectedUpdatedAt === thread.updatedAt
          const action = (status: SuggestionDecision['status']) =>
            <Button size="xs" disabled={busy || (status === 'accepted' && stale)} onPress={() => set(pendingAtom, {
              threadId: thread.id, expectedUpdatedAt: thread.updatedAt, suggestionId: item.id, status
            })}>{t(lang, status === 'accepted' ? 'decideAccept' : status === 'rejected' ? 'decideReject' : 'decideWithdraw')}</Button>
          return (
            <Stack key={item.id} gap="xs">
              <Row gap="xs" wrap>
                <Badge tone={item.status === 'accepted' ? 'success' : 'neutral'}>{t(lang, item.status)}</Badge>
                {view.items.get(thread.id)?.suggestionIds.has(item.id) ?
                  <Button size="xs" variant="outline" onPress={() => view.acknowledge([thread], { suggestionId: item.id })}>
                    {t(lang, 'readSuggestion')}
                  </Button> : null}
                {item.origin === 'ai' ? <Badge tone="accent">{t(lang, 'reviewerAI')}</Badge> : null}
                <Text size="xs" muted>{item.by.name + ' · ' + formatShortTime(item.at)}</Text>
              </Row>
              {stale ? <Text size="xs" tone="warning">{t(lang, 'proposalStale')}</Text> : null}
              {copyView(t(lang, 'originalText'), item.original, 'before:' + item.id, lang, 3)}
              {copyView(t(lang, 'proposalDiff'), suggestionDiff(item.original, item.replacement), 'diff:' + item.id, lang)}
              {item.replacement ? copyView(t(lang, 'replacement'), item.replacement, 'after:' + item.id, lang, 3)
                : <Text size="xs" tone="warning">{t(lang, 'deleteText')}</Text>}
              {copyView(t(lang, 'reason'), item.reason, 'reason:' + item.id, lang, 2)}
              {item.decision ? <Text size="xs" muted>{item.decision.by.name + ' · ' + formatShortTime(item.decision.at)}</Text> :
                confirm ? <Row gap="xs" wrap>
                  <Text size="xs" weight="medium">{t(lang, pending.status)}</Text>
                  <Button size="xs" variant="ghost" onPress={() => set(pendingAtom, null)}>{t(lang, 'cancel')}</Button>
                  <Button size="xs" disabled={busy || (pending.status === 'accepted' && stale)}
                    onPress={() => void runScoped(async scope => {
                      await plugin.request('notes.decideSuggestion', { ...scope, ...pending })
                      if (!sameWorkspace(scope)) return
                      set(pendingAtom, null)
                      await refresh()
                    })}>{t(lang, 'confirmDecision')}</Button>
                </Row> : <Row gap="xs" wrap>
                  {action('accepted')}{action('rejected')}
                  {identity(item.by) === identity(snapshot.currentAuthor) ? action('withdrawn') : null}
                </Row>}
            </Stack>
          )
        })}
        {page.controls}
      </Stack>
    </Card>
  )
}
