import { atom, Button, Card, Input, plugin, read, Row, Select, set, Stack, Text } from 'orca'
import { t } from './i18n'
import { identity } from './inbox'
import { busyAtom, copyView, draftKey, pageAtom, pageOf, resetThreadPage, runScoped, sameWorkspace } from './panel-common'
import type { Comparison, DiffRange, Revision } from './protocol'
import type { ResolvedLanguage, ReviewThread, WorkspaceSnapshot } from './types'

const savedAtom = atom<Record<string, string>>('reviewedCommits', {}, { persist: 'plugin' })
const openAtom = atom('compareOpen', false)
const baseAtom = atom<string | null>('compareBase', null)
const resultAtom = atom<Comparison | null>('comparison', null)
const staleAtom = atom('compareStale', false)
const logAtom = atom<Revision[]>('recentLog', [])
const patchAtom = atom<{ path: string; text: string; truncated: boolean } | null>('documentPatch', null)
const filterAtom = atom('compareFilter', 'compareAll')
const confirmedAtom = atom<string | null>('confirmedCommit', null)

const key = (snap: WorkspaceSnapshot) => JSON.stringify([draftKey(snap), identity(snap.currentAuthor)])

export function clearRevisionFilter() {
  set(filterAtom, 'compareAll')
  resetThreadPage()
}

export function resetComparison() {
  set(openAtom, false)
  set(baseAtom, null)
  set(resultAtom, null)
  set(logAtom, [])
  set(patchAtom, null)
  set(confirmedAtom, null)
  set(staleAtom, false)
  clearRevisionFilter()
}

export function comparisonRefreshed() {
  if (read(resultAtom)) {
    set(staleAtom, true)
    set(patchAtom, null)
  }
}

export function comparisonBase() {
  return !read(staleAtom) ? read(resultAtom)?.base : undefined
}

export function revisionFilter(threads: ReviewThread[], lang: ResolvedLanguage) {
  const comparison = read(resultAtom)
  const mode = read(filterAtom)
  if (!comparison || mode === 'compareAll') return { threads, label: '' }
  const ids = new Set(mode === 'reopened' ? comparison.reopenedIds :
    mode === 'changedFiles' ? comparison.files.flatMap(file => file.threadIds) :
    mode === 'changedLines' ? comparison.files.flatMap(file => file.affectedIds) :
    comparison.files.find(file => file.path === mode)?.threadIds ?? [])
  const label = mode === 'changedFiles' || mode === 'changedLines' || mode === 'reopened' ? t(lang, mode) : mode
  return { threads: threads.filter(thread => ids.has(thread.id)), label }
}

function describeRange(range: DiffRange) {
  const span = (line: number, count: number) => count ? 'L' + line + (count > 1 ? '–' + (line + count - 1) : '') : '∅'
  return span(range.oldStart, range.oldCount) + ' → ' + span(range.start, range.count)
}

export function comparisonButton(lang: ResolvedLanguage) {
  const open = read(openAtom)
  return (
    <Button size="xs" variant="ghost" onPress={() => set(openAtom, !open)}>
      {t(lang, open ? 'hideReview' : 'reviewChanges')}
    </Button>
  )
}

export function renderComparison(snapshot: WorkspaceSnapshot, lang: ResolvedLanguage, showThreads: () => void) {
  const open = read(openAtom)
  if (!open && read(filterAtom) === 'compareAll') return null
  const commits = read(logAtom)
  const saved = read(savedAtom)[key(snapshot)]
  const base = read(baseAtom) ?? saved ?? 'HEAD~1'
  const comparison = read(resultAtom)
  const filter = read(filterAtom)
  const current = revisionFilter(snapshot.threads, lang)
  const patch = read(patchAtom)
  const busy = read(busyAtom)
  const stale = read(staleAtom)
  const page = pageOf(comparison?.files ?? [], 'changes', 6, lang)
  const warnings = pageOf(comparison?.warnings ?? [], 'comparisonWarnings', 5, lang)
  const anchors = [...new Set(snapshot.threads.flatMap(th => th.anchor.baseCommit ? [th.anchor.baseCommit] : []))]
    .filter(value => /^[0-9a-f]{4,64}$/i.test(value)).slice(0, 60)
  const select = (value: string) => {
    set(filterAtom, value)
    resetThreadPage()
    showThreads()
  }
  const updateBase = (value: string) => {
    set(baseAtom, value)
    set(confirmedAtom, null)
    if (comparison) set(staleAtom, true)
  }
  return (
    <Stack gap="xs">
      {current.label ? <Row gap="xs" wrap align="center">
        <Text size="xs" weight="medium">{t(lang, 'compareFilter') + ' · ' + current.label}</Text>
        <Button size="xs" variant="ghost" onPress={clearRevisionFilter}>{t(lang, 'compareReset')}</Button>
      </Row> : null}
      {stale && (open || current.label) ? <Text size="xs" tone="warning">{t(lang, 'staleReview')}</Text> : null}
      {open ? <Card title={t(lang, 'reviewChanges')}>
        <Stack gap="sm">
          <Text size="xs" muted>{t(lang, 'compareHelp')}</Text>
          {saved ? <Button size="xs" variant="ghost" onPress={() => updateBase(saved)}>
            {t(lang, 'lastReviewed', { hash: saved.slice(0, 12) })}
          </Button> : null}
          <Input label={t(lang, 'baseCommit')} value={base} onChange={updateBase} />
          {commits.length ? <Select label={t(lang, 'commitList')}
            value={commits.some(commit => commit.hash === base) ? base : '__choose__'}
            options={[{ value: '__choose__', label: t(lang, 'commitChoice') }, ...commits.map(commit => ({
              value: commit.hash, label: commit.hash.slice(0, 10) + ' · ' + commit.subject
            }))]} onChange={value => { if (value !== '__choose__') updateBase(value) }} /> : null}
          {anchors.length ? <Select label={t(lang, 'anchorBase')} value={anchors.includes(base) ? base : '__choose__'}
            options={[{ value: '__choose__', label: t(lang, 'anchorBase') }, ...anchors.map(value => ({ value, label: value }))]}
            onChange={value => { if (value !== '__choose__') updateBase(value) }} /> : null}
          <Row gap="xs" wrap>
            <Button size="xs" disabled={busy} onPress={() => void runScoped(async scope => {
              const result = await plugin.request('notes.recentRevisions', scope)
              if (sameWorkspace(scope)) set(logAtom, result.commits)
            })}>{t(lang, 'chooseRecent')}</Button>
            <Button size="xs" disabled={busy || !base.trim()} tone="accent" onPress={() => void runScoped(async scope => {
              if (comparison) set(staleAtom, true)
              const requested = read(baseAtom)
              const result = await plugin.request('notes.compare', { ...scope, base: base.trim() }, { timeoutMs: 60000 })
              if (!sameWorkspace(scope) || requested !== read(baseAtom)) return
              set(pageAtom, { ...read(pageAtom), changes: 0, threads: 0 })
              set(resultAtom, result)
              set(confirmedAtom, null)
              set(patchAtom, null)
              set(staleAtom, false)
            })}>{t(lang, 'compareNow')}</Button>
          </Row>
          {comparison ? <Stack gap="xs">
            <Text size="xs" weight="medium">{comparison.base.slice(0, 12) + ' → ' + comparison.head.slice(0, 12)}</Text>
            <Text size="xs">{t(lang, 'resultsOverview', {
              files: comparison.files.length, notes: new Set(comparison.files.flatMap(f => f.threadIds)).size,
              affected: new Set(comparison.files.flatMap(f => f.affectedIds)).size, reopened: comparison.reopenedIds.length
            })}</Text>
            {!comparison.files.length && !comparison.reopenedIds.length && !warnings.items.length ?
              <Text size="xs" muted>{t(lang, 'emptyChanges')}</Text> : null}
            {warnings.items.length ? <Stack gap="xs">
              <Text size="xs" tone="warning">{t(lang, 'compareWarning')}</Text>
              {warnings.items.map(path => <Text key={path} size="xs">{path}</Text>)}
              {warnings.controls}
            </Stack> : null}
            <Select label={t(lang, 'compareFilter')} value={filter} options={[
              ...(['compareAll', 'changedFiles', 'changedLines', 'reopened'] as const).map(value => ({
                value, label: t(lang, value)
              })),
              ...(filter.includes('.') ? [{ value: filter, label: filter }] : [])
            ]} onChange={select} />
            {page.items.map(file => {
              const ranges = pageOf(file.ranges, 'ranges:' + file.path, 6, lang)
              return <Stack key={file.path} gap="xs">
                <Text size="xs" weight="medium">
                  {file.status + ' · ' + (file.previousPath ? file.previousPath + ' → ' : '') + file.path}
                </Text>
                <Text size="xs">{t(lang, 'fileHunks', {
                  count: file.rangeCount ?? file.ranges.length, threads: file.threadIds.length, affected: file.affectedIds.length
                })}</Text>
                {ranges.items.length ? <Text size="xs" muted>{ranges.items.map(describeRange).join(' · ')}</Text> : null}
                {file.rangeCount ? <Text size="xs" muted>
                  {t(lang, 'rangeLimit', { count: file.ranges.length })}
                </Text> : null}
                {ranges.controls}
                <Row gap="xs" wrap>
                  {file.threadIds.length ? <Button size="xs" variant="ghost" onPress={() => select(file.path)}>
                    {t(lang, 'reviewFile')}
                  </Button> : null}
                  <Button size="xs" disabled={stale || busy || file.unavailable} onPress={() => {
                    if (patch?.path === file.path) { set(patchAtom, null); return }
                    void runScoped(async scope => {
                      const result = await plugin.request('notes.documentDiff', { ...scope, base: comparison.base, filePath: file.path })
                      if (!sameWorkspace(scope) || read(staleAtom)) return
                      set(pageAtom, { ...read(pageAtom), 'copy:currentPatch': 0 })
                      set(patchAtom, { path: file.path, ...result })
                    })
                  }}>{t(lang, patch?.path === file.path ? 'closePreview' : 'gitPreview')}</Button>
                </Row>
                {patch?.path === file.path ? <Stack gap="xs">
                  {copyView(t(lang, 'currentPatch'), patch.text, 'currentPatch', lang, 10)}
                  {patch.truncated ? <Text size="xs" tone="warning">{t(lang, 'gitPartial')}</Text> : null}
                </Stack> : null}
              </Stack>
            })}
            {page.controls}
            <Text size="xs" muted>{t(lang, 'reviewHint')}</Text>
            <Button size="xs" disabled={busy || stale} onPress={() => void runScoped(async scope => {
              const latest = await plugin.request('notes.recentRevisions', scope)
              if (!sameWorkspace(scope) || read(staleAtom)) return
              if (latest.commits[0]?.hash !== comparison.head) {
                set(staleAtom, true)
                throw new Error(t(lang, 'headChanged'))
              }
              set(savedAtom, { ...read(savedAtom), [key(snapshot)]: comparison.head })
              set(confirmedAtom, comparison.head)
            })}>{t(lang, 'markReviewed')}</Button>
            {read(confirmedAtom) ? <Text size="xs" tone="success">
              {t(lang, 'reviewed', { hash: comparison.head.slice(0, 12) })}
            </Text> : null}
          </Stack> : null}
        </Stack>
      </Card> : null}
    </Stack>
  )
}
