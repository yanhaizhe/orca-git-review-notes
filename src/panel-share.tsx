import { atom, Badge, Button, Card, Checkbox, files, plugin, read, Row, Select, set, Stack, Text } from 'orca'
import { categoryLabels, locationLabels, proposalLabels, t } from './i18n'
import { busyAtom, copyView, errorAtom, gitBadge, pageAtom, pageOf, runScoped, sameWorkspace } from './panel-common'
import { formatThreadsMarkdownSummary } from './thread-model'
import type { GitFileChange, ResolvedLanguage, ReviewThread, WorkspaceSnapshot } from './types'

const initial = { hideAuthors: false, hideQuotes: false, onlyOpen: false }
const prefsAtom = atom('summaryOptions', initial)
const openAtom = atom('summaryPreview', false)
const groupAtom = atom('gitGroup', 'all')
const selectedAtom = atom<string[]>('gitSelection', [])
const diffAtom = atom<{ text: string; title: string; truncated: boolean } | null>('gitDiff', null)

export function resetSharing() {
  set(prefsAtom, initial)
  set(openAtom, false)
  set(groupAtom, 'all')
  set(selectedAtom, [])
  set(diffAtom, null)
}

export function onGitRefresh(snapshot: WorkspaceSnapshot) {
  const paths = new Set(snapshot.gitChanges?.map(item => item.path))
  set(selectedAtom, read(selectedAtom).filter(path => paths.has(path)))
  set(diffAtom, null)
}

export function shareable(threads: readonly ReviewThread[]) {
  return read(prefsAtom).onlyOpen ? threads.filter(th => th.status === 'open') : threads
}

function summary(snapshot: WorkspaceSnapshot, threads: readonly ReviewThread[], lang: ResolvedLanguage) {
  return formatThreadsMarkdownSummary(threads, {
    ...read(prefsAtom),
    title: t(lang, 'summaryTitle'),
    metaLine: t(lang, 'summaryMeta', {
      workspace: snapshot.workspaceName || 'workspace', branch: snapshot.branch ?? '-', count: threads.length
    }),
    openLabel: t(lang, 'statusOpen'),
    resolvedLabel: t(lang, 'statusResolved'),
    deletedReplyLabel: t(lang, 'deletedReplyNotice'),
    proposalLabels: proposalLabels(lang),
    categoryLabels: categoryLabels(lang), ownerLabel: t(lang, 'owner'),
    locationLabels: locationLabels(lang)
  })
}

export async function exportMarkdown(snapshot: WorkspaceSnapshot, markdown: string) {
  set(errorAtom, null)
  try {
    const name = (snapshot.workspaceName || 'workspace').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-|-$/g, '') || 'workspace'
    await files.saveAs({
      suggestedName: name + '-review-notes.md', mimeType: 'text/markdown;charset=utf-8', data: markdown
    })
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  }
}

export function quickExport(snapshot: WorkspaceSnapshot, threads: readonly ReviewThread[], lang: ResolvedLanguage) {
  const included = shareable(threads)
  if (included.length) void exportMarkdown(snapshot, summary(snapshot, included, lang))
}

function shareControls(lang: ResolvedLanguage, showOpen: boolean) {
  const options = read(prefsAtom)
  return (
    <Stack gap="xs">
      <Checkbox label={t(lang, 'shareHideNames')} checked={options.hideAuthors}
        onChange={hideAuthors => set(prefsAtom, { ...read(prefsAtom), hideAuthors })} />
      <Checkbox label={t(lang, 'shareHideQuotes')} checked={options.hideQuotes}
        onChange={hideQuotes => set(prefsAtom, { ...read(prefsAtom), hideQuotes })} />
      {showOpen ? <Checkbox label={t(lang, 'shareOpen')} checked={options.onlyOpen}
        onChange={onlyOpen => set(prefsAtom, { ...read(prefsAtom), onlyOpen })} /> : null}
      <Text size="xs" muted>{t(lang, 'shareWarning')}</Text>
    </Stack>
  )
}

export function sharePreview(
  snapshot: WorkspaceSnapshot, threads: readonly ReviewThread[], lang: ResolvedLanguage, filters: string[]
) {
  const open = read(openAtom)
  const included = shareable(threads)
  const markdown = open && included.length ? summary(snapshot, included, lang) : ''
  return (
    <Stack gap="xs">
      <Button variant="ghost" size="xs" onPress={() => set(openAtom, !open)}>
        {t(lang, open ? 'shareClose' : 'sharePreview')}
      </Button>
      {open ? <Card title={t(lang, 'shareScope')}>
        <Stack gap="xs">
          <Text size="xs" muted>{filters.filter(Boolean).join(' · ').slice(0, 800) || t(lang, 'statusAll')}</Text>
          {shareControls(lang, true)}
          <Text size="xs">{t(lang, 'shareCount', { count: included.length })}</Text>
          {markdown ? copyView(t(lang, 'shareBody'), markdown, 'summary', lang, 9) : null}
          <Button size="xs" disabled={!markdown} onPress={() => void exportMarkdown(snapshot, markdown)}>
            {t(lang, 'shareSave')}
          </Button>
        </Stack>
      </Card> : null}
    </Stack>
  )
}

const groups = ['all', 'staged', 'unstaged', 'untracked', 'ignored', 'deleted', 'unmerged'] as const
function belongs(item: GitFileChange, group: string) {
  return group === 'all' || (group === 'staged' || group === 'unstaged' ? item[group] : item.status === group)
}

function inspectFields(thread: ReviewThread, lang: ResolvedLanguage) {
  const anchors = [thread.anchor, ...(thread.review?.anchorHistory ?? []).map(event => event.anchor)]
  const people = [thread.author, ...thread.replies.map(item => item.author),
    ...thread.statusHistory.map(item => item.by), ...(thread.review?.anchorHistory ?? []).map(item => item.by),
    ...(thread.review?.suggestions ?? []).flatMap(item => item.decision ? [item.by, item.decision.by] : [item.by]),
    ...(thread.review?.triage ?? []).flatMap(item => item.assignee ? [item.by, item.assignee] : [item.by])]
  return t(lang, 'gitPersonal', {
    email: new Set(people.map(who => who.email).filter(Boolean)).size,
    quote: anchors.filter(anchor => anchor.exact).length + (thread.review?.suggestions?.length ?? 0),
    context: anchors.filter(anchor => anchor.prefix || anchor.suffix).length,
    notes: thread.statusHistory.filter(event => event.note).length
  })
}

function diffButton(item: GitFileChange, staged: boolean, lang: ResolvedLanguage) {
  if (staged ? !item.staged : !item.unstaged && item.staged) return null
  const label = t(lang, staged ? 'gitPreviewIndex' : 'gitPreview')
  return (
    <Button size="xs" disabled={read(busyAtom)} onPress={() => void runScoped(async scope => {
      set(diffAtom, null)
      const result = await plugin.request('notes.gitDiff', { ...scope, threadId: item.id, staged })
      if (sameWorkspace(scope)) {
        set(pageAtom, { ...read(pageAtom), 'copy:gitDiff': 0 })
        set(diffAtom, { ...result, title: label + ' · ' + item.path })
      }
    })}>{label}</Button>
  )
}

export function renderGit(snapshot: WorkspaceSnapshot, lang: ResolvedLanguage) {
  if (!snapshot.gitChanges) return <Text size="xs" muted>{t(lang, 'gitFolder')}</Text>
  const all = snapshot.gitChanges
  const group = read(groupAtom)
  const matches = all.filter(item => belongs(item, group))
  const page = pageOf(matches, 'git', 8, lang)
  const ids = new Set(read(selectedAtom))
  const chosen = all.filter(item => ids.has(item.path))
  const threads = new Map(snapshot.threads.map(item => [item.id, item]))
  const selected = snapshot.threads.filter(thread => chosen.some(item => item.id === thread.id))
  const paths = [...new Set(chosen.map(item => item.path))]
  const diff = read(diffAtom)
  const markdown = paths.length ? summary(snapshot, selected, lang) + '\n## ' + t(lang, 'gitCopy') + '\n\n' +
    chosen.map(item => '- ' + t(lang, gitBadge[item.status]) + '  ' + item.path).join('\n') + '\n' : ''
  return (
    <Stack gap="sm">
      <Text size="xs" muted>{t(lang, 'gitReviewHelp')}</Text>
      <Select label={t(lang, 'gitScope')} value={group} options={groups.map(value => ({
        value, label: t(lang, value === 'all' ? 'gitAll' : value === 'staged' ? 'gitStaged' :
          value === 'unstaged' ? 'gitTree' : gitBadge[value]) + ' (' + all.filter(item => belongs(item, value)).length + ')'
      }))} onChange={value => {
        set(groupAtom, value)
        set(pageAtom, { ...read(pageAtom), git: 0 })
        set(diffAtom, null)
      }} />
      <Row gap="xs" wrap>
        <Button size="xs" disabled={!matches.length}
          onPress={() => set(selectedAtom, [...new Set([...ids, ...matches.map(item => item.path)])])}>
          {t(lang, 'gitSelectAll')}
        </Button>
        <Button size="xs" variant="ghost" disabled={!ids.size} onPress={() => set(selectedAtom, [])}>
          {t(lang, 'gitClear')}
        </Button>
      </Row>
      {!matches.length ? <Text size="xs" muted>{t(lang, 'gitNone')}</Text> : null}
      {diff ? <Card title={diff.title}>
        <Stack gap="xs">
          {copyView(t(lang, 'gitDiff'), diff.text, 'gitDiff', lang, 10)}
          {diff.truncated ? <Text size="xs" tone="warning">{t(lang, 'gitPartial')}</Text> : null}
          <Button size="xs" onPress={() => set(diffAtom, null)}>{t(lang, 'closePreview')}</Button>
        </Stack>
      </Card> : null}
      {page.items.map(item => {
        const thread = threads.get(item.id)
        return <Stack key={item.path + item.code} gap="xs">
          <Checkbox label={item.path} checked={ids.has(item.path)} onChange={checked => {
            const next = new Set(read(selectedAtom))
            if (checked) next.add(item.path)
            else next.delete(item.path)
            set(selectedAtom, [...next])
          }} />
          <Row gap="xs" wrap>
            <Badge tone="warning">{item.code + ' · ' + t(lang, gitBadge[item.status])}</Badge>
            {item.staged && item.status !== 'staged' ? <Badge tone="accent">{t(lang, 'gitStaged')}</Badge> : null}
            {item.unstaged ? <Badge>{t(lang, 'gitTree')}</Badge> : null}
          </Row>
          {thread ? <Text size="xs" muted>{thread.filePath + ' · ' + inspectFields(thread, lang)}</Text> : null}
          <Row gap="xs" wrap>{diffButton(item, true, lang)}{diffButton(item, false, lang)}</Row>
        </Stack>
      })}
      {page.controls}
      {paths.length ? <Card title={t(lang, 'gitSelection', { count: paths.length })}>
        <Stack gap="xs">
          {copyView(t(lang, 'gitPaths'), paths.join('\n'), 'paths', lang, 3)}
          <Text size="xs" muted>{t(lang, 'gitWorkingSummary')}</Text>
          {shareControls(lang, false)}
          {copyView(t(lang, 'shareBody'), markdown, 'gitPreview', lang, 8)}
          <Button size="xs" onPress={() => void exportMarkdown(snapshot, markdown)}>{t(lang, 'gitSave')}</Button>
        </Stack>
      </Card> : null}
    </Stack>
  )
}
