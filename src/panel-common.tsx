import { atom, Button, env, files, Input, read, Row, Select, set, Stack, Text, Textarea } from 'orca'
import { resolveLanguage, t, type MessageKey } from './i18n'
import type { ResolvedLanguage, ThreadGitStatus, WorkspaceSnapshot } from './types'
import type { WorkspaceTarget } from './protocol'

export const snapshotAtom = atom<WorkspaceSnapshot | null>('snapshot', null)
export const errorAtom = atom<string | null>('error', null)
export const busyAtom = atom<boolean>('busy', false)
export const ALL_FILTER = '__all__'
export const optionQueriesAtom = atom<Record<string, string>>('optionQueries', {})
export const pageAtom = atom<Record<string, number>>('pages', {})
export function currentLang(snapshot: WorkspaceSnapshot | null): ResolvedLanguage {
  if (snapshot?.language) return snapshot.language
  return resolveLanguage('auto', env.locale)
}

export function formatShortTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const yyyy = date.getFullYear()
  const mm = String(date.getMonth() + 1).padStart(2, '0')
  const dd = String(date.getDate()).padStart(2, '0')
  const hh = String(date.getHours()).padStart(2, '0')
  const min = String(date.getMinutes()).padStart(2, '0')
  const currentYear = new Date().getFullYear()
  return yyyy === currentYear ? `${mm}-${dd} ${hh}:${min}` : `${yyyy}-${mm}-${dd} ${hh}:${min}`
}

export function workspaceTarget() {
  const snap = read(snapshotAtom)
  if (!snap?.workspaceId || !snap.workspacePath) throw new Error(t(currentLang(snap), 'workspaceChanged'))
  return { workspaceId: snap.workspaceId, storageDir: snap.storageDir, branch: snap.branch }
}

export async function saveCopy(name: string, body: string) {
  try {
    await files.saveAs({ suggestedName: name + '.txt', mimeType: 'text/plain;charset=utf-8', data: body })
  } catch (err) {
    set(errorAtom, err instanceof Error ? err.message : String(err))
  }
}

// Hidden Collapsibles and Tabs still count against Orca's render limits. Slice
// data before constructing nodes and keep exports based on the full filter.
export function pageOf<T>(rows: readonly T[], key: string, size: number, lang: ResolvedLanguage, initial = 0) {
  const count = Math.ceil(rows.length / size)
  const index = Math.max(0, Math.min(read(pageAtom)[key] ?? initial, count - 1))
  const start = index * size
  const change = (next: number) => set(pageAtom, { ...read(pageAtom), [key]: next })
  const controls = count > 1 ? (
    <Row gap="xs" align="center" justify="between" wrap>
      <Button size="xs" variant="ghost" disabled={index === 0} onPress={() => change(index - 1)}>
        {t(lang, 'previousPage')}
      </Button>
      <Text size="xs" muted>{t(lang, 'pageRange', {
        start: start + 1, end: Math.min(start + size, rows.length), total: rows.length
      })}</Text>
      <Button size="xs" variant="ghost" disabled={index + 1 >= count} onPress={() => change(index + 1)}>
        {t(lang, 'nextPage')}
      </Button>
    </Row>
  ) : null
  return { items: rows.slice(start, start + size), controls, index }
}

export function resetThreadPage() {
  set(pageAtom, { ...read(pageAtom), threads: 0 })
}

// Limit both the number of options and their text size. Searches always run
// on the complete list, and the active choice survives a narrower search.
export function renderChoice(
  key: string, label: string, values: readonly string[], selected: string,
  placeholder: { value: string; label: string }, onChange: (value: string) => void,
  lang: ResolvedLanguage
) {
  const search = read(optionQueriesAtom)[key] ?? ''
  const needle = search.trim().toLowerCase()
  const options = [placeholder]
  if (selected && selected !== placeholder.value) options.push({ value: selected, label: selected })
  let chars = 0
  let limited = false
  for (const value of values) {
    if (value === selected || value === placeholder.value || !value.toLowerCase().includes(needle)) continue
    chars += value.length
    if (options.length >= 100 || chars > 6000) {
      limited = true
      break
    }
    options.push({ value, label: value })
  }
  return (
    <Stack gap="xs">
      {limited || search ? (
        <Input type="search" label={label + ' · ' + t(lang, 'narrowOptions')} labelHidden
          placeholder={t(lang, 'narrowOptions')} value={search}
          onChange={(val) => set(optionQueriesAtom, { ...read(optionQueriesAtom), [key]: val })} />
      ) : null}
      <Select label={label} value={selected} options={options} onChange={onChange} />
    </Stack>
  )
}

export const gitBadge: Record<ThreadGitStatus, MessageKey> = {
  ignored: 'gitIgnored', staged: 'gitStaged', unmerged: 'gitUnmerged',
  untracked: 'gitUntracked', modified: 'gitModified', deleted: 'gitDeleted'
}

export function draftKey(snap: WorkspaceSnapshot) {
  return JSON.stringify([snap.workspaceId, snap.workspacePath, snap.storageDir, snap.branch])
}


export function sameWorkspace(scope: WorkspaceTarget) {
  const snap = read(snapshotAtom)
  return snap?.workspaceId === scope.workspaceId && snap.storageDir === scope.storageDir && snap.branch === scope.branch
}

/** Ignore old async results if the user has changed workspaces or branches. */
export async function runScoped(action: (scope: ReturnType<typeof workspaceTarget>) => Promise<void>) {
  if (read(busyAtom)) return
  const before = read(snapshotAtom)
  if (!before?.workspacePath) return
  set(busyAtom, true)
  set(errorAtom, null)
  try {
    await action(workspaceTarget())
  } catch (error) {
    const current = read(snapshotAtom)
    if (current && draftKey(current) === draftKey(before)) {
      set(errorAtom, error instanceof Error ? error.message : String(error))
    }
  } finally {
    set(busyAtom, false)
  }
}

/** The panel API has no clipboard write capability. Provide selectable plain text. */
export function copyView(label: string, text: string, key: string, lang: ResolvedLanguage, rows = 6) {
  const page = pageOf(text.match(/[\s\S]{1,6000}/gu) ?? [''], 'copy:' + key, 1, lang)
  return (
    <Stack gap="xs">
      <Textarea label={label} value={page.items[0]} rows={rows} />
      {page.controls}
    </Stack>
  )
}
