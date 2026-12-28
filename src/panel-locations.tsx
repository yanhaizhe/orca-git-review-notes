import { atom, Badge, Button, Card, Input, plugin, read, Row, Select, set, Stack, Text } from 'orca'
import { formatLineLabel, locationLabels, t } from './i18n'
import {
  busyAtom, copyView, formatShortTime, pageAtom, pageOf, renderChoice, resetThreadPage, runScoped, sameWorkspace
} from './panel-common'
import type { LocationPreview, MigrationPreview, MigrationResult, Passage } from './protocol'
import { locationState, replyExcerpt } from './thread-model'
import type { LocationFilter, ResolvedLanguage, ReviewThread, WorkspaceMarkdownFile, WorkspaceSnapshot } from './types'

type Refresh = () => Promise<void>
const NO_DOCUMENT = '__choose__'
export const locationFilterAtom = atom<LocationFilter>('locationFilter', 'all')
const previewAtom = atom<LocationPreview | null>('sourcePreview', null)
const selectedAtom = atom<Passage | null>('sourceSelection', null)
const linesAtom = atom('sourceRange', { start: '', end: '' })
const targetAtom = atom<Record<string, string>>('migrateTargets', {})
const migrationAtom = atom<MigrationPreview | null>('migrationPlan', null)
const resultAtom = atom<(MigrationResult & { from: string; to: string }) | null>('migrationOutcomes', null)
const searchAtom = atom('fileQuery', '')
const filesAtom = atom<{ files: WorkspaceMarkdownFile[]; truncated: boolean } | null>('searchFiles', null)

export function resetLocations() {
  set(locationFilterAtom, 'all')
  set(previewAtom, null)
  set(selectedAtom, null)
  set(targetAtom, {})
  set(migrationAtom, null)
  set(resultAtom, null)
  set(filesAtom, null)
  set(searchAtom, '')
}

export function documentList(snapshot: WorkspaceSnapshot) {
  return read(filesAtom) ?? { files: snapshot.markdownFiles, truncated: snapshot.scanTruncated }
}

export function renderDocumentSearch(lang: ResolvedLanguage) {
  const query = read(searchAtom)
  const result = read(filesAtom)
  return (
    <Stack gap="xs">
      <Input label={t(lang, 'searchFiles')} type="search" value={query} onChange={val => set(searchAtom, val)} />
      <Row gap="xs" wrap>
        <Button size="xs" disabled={read(busyAtom) || !query.trim()} onPress={() => void runScoped(async scope => {
          const found = await plugin.request('notes.findDocuments', { ...scope, query })
          if (sameWorkspace(scope) && read(searchAtom) === query) {
            set(pageAtom, { ...read(pageAtom), files: 0 })
            set(filesAtom, found)
            set(migrationAtom, null)
          }
        })}>{t(lang, 'findFiles')}</Button>
        {result ? <Button variant="ghost" size="xs" onPress={() => {
          set(searchAtom, '')
          set(filesAtom, null)
          set(migrationAtom, null)
          set(pageAtom, { ...read(pageAtom), files: 0 })
        }}>{t(lang, 'resetFiles')}</Button> : null}
      </Row>
      {result ? <Text size="xs" muted>{t(lang, result.truncated ? 'scanTruncatedHint' : 'resultsCount', {
        count: result.files.length
      })}</Text> : null}
    </Stack>
  )
}

export function locationFilter(lang: ResolvedLanguage) {
  return <Select label={t(lang, 'locationLabel')} value={read(locationFilterAtom)}
    options={Object.entries(locationLabels(lang)).map(([value, label]) => ({ value, label }))}
    onChange={val => { resetThreadPage(); set(locationFilterAtom, val as LocationFilter) }} />
}

function preview(threadId: string, page = 0, custom = false) {
  void runScoped(async scope => {
    const { start, end } = read(linesAtom)
    const result = await plugin.request('notes.previewLocation', {
      ...scope, threadId, page, ...(custom ? { lines: { start: Number(start), end: Number(end || start) } } : {})
    })
    if (!sameWorkspace(scope)) return
    set(previewAtom, result)
    set(selectedAtom, custom ? result.candidates[0] : null)
    if (!custom) set(linesAtom, { start: String(result.current.startLine), end: String(result.current.endLine) })
  })
}

export function locationButton(thread: ReviewThread, snapshot: WorkspaceSnapshot, lang: ResolvedLanguage) {
  const saved = read(previewAtom)
  const open = saved?.threadId === thread.id && saved.filePath === thread.filePath
  const state = locationState(thread)
  const label = locationLabels(lang)[state]
  const busy = read(busyAtom)
  const missing = snapshot.missingFiles?.includes(thread.filePath)
  return (
    <Row gap="xs" wrap align="center">
      {state !== 'reliable' ? <Badge tone="warning">{label}</Badge> : null}
      {!missing ? <Button size="xs" variant="ghost" disabled={busy}
        onPress={() => open ? set(previewAtom, null) : preview(thread.id)}>
        {t(lang, open ? 'closePreview' : 'previewLocation')}
      </Button> : null}
    </Row>
  )
}

export function renderLocation(thread: ReviewThread, snapshot: WorkspaceSnapshot, lang: ResolvedLanguage, refresh: Refresh) {
  const saved = read(previewAtom)
  if (saved?.threadId !== thread.id || saved.filePath !== thread.filePath) return null
  const state = locationState(thread)
  const label = locationLabels(lang)[state]
  const range = read(linesAtom)
  const selected = read(selectedAtom)
  const busy = read(busyAtom)
  const past = pageOf([...(thread.review?.anchorHistory ?? [])].reverse(), 'anchorHistory:' + thread.id, 3, lang)
  return (
    <Card title={label}>
      <Stack gap="xs">
        <Text size="xs">{t(lang, 'originalLine', {
          line: formatLineLabel(lang, thread.anchor.startLine, thread.anchor.endLine)
        })}</Text>
        {thread.anchor.exact ? copyView(t(lang, 'copyQuote'), thread.anchor.exact, thread.id, lang, 3) : null}
        {copyView(t(lang, 'nearby'), saved.context, 'nearby', lang, 5)}
        <Text size="xs" weight="medium">{t(lang, 'locationCount', { count: saved.total })}</Text>
        {saved.candidates.map(candidate => (
          <Stack gap="xs" key={String(candidate.start)}>
            <Text size="xs">{candidate.excerpt}</Text>
            <Button size="xs" variant={selected?.start === candidate.start ? 'solid' : 'outline'}
              disabled={candidate.end - candidate.start > 8192}
              onPress={() => set(selectedAtom, candidate)}>
              {t(lang, 'choosePassage') + ' · ' + formatLineLabel(lang, candidate.line, candidate.endLine)}
            </Button>
          </Stack>
        ))}
        {saved.total > 4 ? <Row gap="xs">
          <Button size="xs" disabled={busy || !saved.page} onPress={() => preview(thread.id, saved.page - 1)}>
            {t(lang, 'previousPage')}
          </Button>
          <Button size="xs" disabled={busy || (saved.page + 1) * 4 >= saved.total}
            onPress={() => preview(thread.id, saved.page + 1)}>{t(lang, 'nextPage')}</Button>
        </Row> : null}
        <Row gap="xs" wrap>
          <Input label={t(lang, 'rangeStart')} value={range.start} onChange={start => {
            set(linesAtom, { ...read(linesAtom), start }); set(selectedAtom, null)
          }} />
          <Input label={t(lang, 'rangeEnd')} value={range.end} onChange={end => {
            set(linesAtom, { ...read(linesAtom), end }); set(selectedAtom, null)
          }} />
        </Row>
        <Button size="xs" disabled={busy} onPress={() => preview(thread.id, 0, true)}>{t(lang, 'rangePreview')}</Button>
        {selected ? <Stack gap="xs">
          {saved.selectedText
            ? copyView(t(lang, 'rangePreview'), saved.selectedText, 'chosenLines', lang)
            : <Text size="xs">{selected.excerpt}</Text>}
          <Text size="xs" tone="warning">{t(lang, 'reanchorHint')}</Text>
          <Button size="xs" disabled={busy} tone="accent" onPress={() => void runScoped(async scope => {
            const { threadId, version, digest, filePath } = saved
            await plugin.request('notes.reanchor', {
              ...scope, threadId, version, digest, filePath, start: selected.start, end: selected.end
            })
            if (sameWorkspace(scope)) {
              set(previewAtom, null)
              await refresh()
            }
          })}>{t(lang, 'confirmPassage')}</Button>
        </Stack> : null}
        {past.items.length ? <Stack gap="xs">
          <Text size="xs" weight="medium">{t(lang, 'anchorHistory')}</Text>
          {past.items.map(entry => <Text size="xs" key={entry.at}>
            {entry.filePath + ' · L' + entry.anchor.startLine + ' · ' + entry.by.name + ' · ' +
              formatShortTime(entry.at) + ' · ' + replyExcerpt(entry.anchor.exact, 100)}
          </Text>)}
          {past.controls}
        </Stack> : null}
        {snapshot.scanTruncated ? renderDocumentSearch(lang) : null}
        {renderMigration(thread.filePath, snapshot, lang)}
      </Stack>
    </Card>
  )
}

function prepareMove(fromFilePath: string, toFilePath: string, threadId?: string) {
  void runScoped(async scope => {
    const plan = await plugin.request('notes.previewMigration', { ...scope, fromFilePath, toFilePath, ...(threadId ? { threadId } : {}) })
    if (!sameWorkspace(scope)) return
    set(targetAtom, { ...read(targetAtom), [fromFilePath]: toFilePath })
    set(pageAtom, { ...read(pageAtom), migration: 0 })
    set(migrationAtom, plan)
  })
}

export function renderMigration(from: string, snapshot: WorkspaceSnapshot, lang: ResolvedLanguage) {
  const paths = documentList(snapshot).files.map(file => file.relativePath).filter(path => path !== from)
  const selected = read(targetAtom)[from]
  const target = paths.includes(selected) ? selected : ''
  const busy = read(busyAtom)
  return (
    <Stack gap="xs">
      <Text size="xs" tone="warning">{from}</Text>
      {paths.length ? (
        <Row gap="xs" align="center" wrap>
          {renderChoice('move:' + from, t(lang, 'migrateToFile'), paths, target || NO_DOCUMENT,
            { value: NO_DOCUMENT, label: t(lang, 'chooseTarget') },
            val => {
              set(migrationAtom, null)
              set(targetAtom, { ...read(targetAtom), [from]: val })
            }, lang)}
          <Button size="xs" variant="outline" tone="accent" disabled={busy || !target}
            onPress={() => prepareMove(from, target)}>{t(lang, 'migrateAction')}</Button>
        </Row>
      ) : null}
    </Stack>
  )
}

export function migrationPlan(lang: ResolvedLanguage, refresh: Refresh) {
  const plan = read(migrationAtom)
  if (!plan) return null
  const { fromFilePath: from, toFilePath: target } = plan
  const items = pageOf(plan.items, 'migration', 4, lang)
  const quotes = plan.items.filter(item => !!item.quote)
  const hits = quotes.filter(item => !['ambiguous', 'orphaned', 'line-fallback'].includes(item.location.confidence)).length
  const busy = read(busyAtom)
  return (
    <Card title={t(lang, 'previewMigration')}>
        <Stack gap="xs">
          <Text size="xs">{from + ' → ' + target}</Text>
          <Text size="xs">{t(lang, 'migrationCounts', {
            count: plan.items.length, quotes: quotes.length, hits,
            rate: quotes.length ? Math.round(hits / quotes.length * 100) + '%' : '—'
          })}</Text>
          {items.items.map(item => (
            <Stack gap="xs" key={item.id}>
              <Text size="xs" weight="medium">{item.id + ' · L' + item.location.startLine + ' · ' +
                t(lang, item.location.confidence === 'orphaned' ? 'quoteMissing' :
                  item.location.confidence === 'ambiguous' ? 'ambiguous' :
                  item.location.confidence === 'line-fallback' ? 'lineOnly' : 'reliableLocation')}</Text>
              {item.quote ? <Text size="xs" muted>{item.quote}</Text> : null}
              {item.excerpt ? <Text size="xs">{item.excerpt}</Text> : null}
            </Stack>
          ))}
          {items.controls}
          <Row gap="xs" wrap>
            <Button size="xs" onPress={() => set(migrationAtom, null)}>{t(lang, 'cancel')}</Button>
            <Button size="xs" disabled={busy || !plan.items.length} tone="accent" onPress={() => void runScoped(async scope => {
              const result = await plugin.request('notes.migrateFilePath', {
                ...scope, fromFilePath: from, toFilePath: target, digest: plan.digest,
                items: plan.items.map(({ id, version }) => ({ id, version }))
              })
              if (!sameWorkspace(scope)) return
              set(migrationAtom, null)
              set(previewAtom, null)
              const previous = read(resultAtom)
              const retained = previous?.from === from && previous.to === target
                ? previous.results.filter(row => !result.results.some(item => item.id === row.id)) : []
              const results = [...retained, ...result.results]
              set(resultAtom, { results, migrated: results.filter(row => row.status === 'moved').length, from, to: target })
              await refresh()
            })}>{t(lang, 'confirmMigration')}</Button>
          </Row>
        </Stack>
    </Card>
  )
}

export function migrationResult(lang: ResolvedLanguage) {
  const result = read(resultAtom)
  if (!result) return null
  const failed = result.results.filter(row => row.status !== 'moved')
  const page = pageOf(failed, 'moveFailures', 4, lang)
  return (
    <Stack gap="xs">
      <Text size="xs" tone={failed.length ? 'warning' : 'success'}>{t(lang, 'migrationResult', {
        moved: result.migrated, failed: failed.filter(row => row.status === 'failed').length,
        skipped: failed.filter(row => row.status === 'skipped').length
      })}</Text>
      {page.items.map(row => <Stack key={row.id} gap="xs">
        <Text size="xs">{row.id + ' · ' + (row.error || t(lang, 'migrationStale'))}</Text>
        <Button size="xs" disabled={read(busyAtom)} onPress={() => prepareMove(result.from, result.to, row.id)}>
          {t(lang, 'migrationRetry')}
        </Button>
      </Stack>)}
      {page.controls}
      <Button size="xs" variant="ghost" onPress={() => set(resultAtom, null)}>{t(lang, 'closePreview')}</Button>
    </Stack>
  )
}
