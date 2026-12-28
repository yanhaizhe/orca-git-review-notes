import { atom, Button, Card, read, Row, set, Stack, storage, Text } from 'orca'
import { t } from './i18n'
import {
  busyAtom, draftKey, errorAtom, formatShortTime, pageAtom, pageOf, renderChoice, runScoped,
  sameWorkspace, saveCopy
} from './panel-common'
import { replyExcerpt } from './thread-model'
import type { ResolvedLanguage, WorkspaceSnapshot } from './types'

interface ReplyTargetState {
  savedId?: string
  threadId: string
  parentId: string | null
  parentAuthor: string
}

interface EditTargetState {
  savedId?: string
  threadId: string
  replyId?: string
  originalBody: string
}

// Reply & edit composer state
export const replyTargetAtom = atom<ReplyTargetState | null>('replyTarget', null)
export const replyDraftAtom = atom<string>('replyDraft', '')
export const editTargetAtom = atom<EditTargetState | null>('editTarget', null)
export const editDraftAtom = atom<string[]>('editDraft', [''])

export const submissionAtom = atom<{ payload: string; requestId: string } | null>('replySubmission', null)

// Quick new thread on a Markdown file from the Files tab
export const newThreadFileAtom = atom<string | null>('newThreadFile', null)
export const newThreadQuoteAtom = atom<string>('newThreadQuote', '')
export const newThreadLineAtom = atom<string>('newThreadLine', '1')
export const newThreadBodyAtom = atom<string>('newThreadBody', '')

// Unsaved drafts stay in this panel session. Changing scope must never attach
// unsent text to the same thread ID in a different branch or review folder.
export function captureDrafts() {
  return {
    replyTarget: read(replyTargetAtom), replyBody: read(replyDraftAtom), submission: read(submissionAtom),
    editTarget: read(editTargetAtom), editParts: read(editDraftAtom),
    newSaved: read(newSavedAtom), file: read(newThreadFileAtom), quote: read(newThreadQuoteAtom), line: read(newThreadLineAtom),
    newBody: read(newThreadBodyAtom)
  }
}
export const draftsByScopeAtom = atom<Record<string, ReturnType<typeof captureDrafts>>>('draftsByScope', {})

export function resumeDrafts(snap: WorkspaceSnapshot) {
  const key = draftKey(snap)
  const { [key]: draft, ...others } = read(draftsByScopeAtom)
  if (!draft) return
  set(draftsByScopeAtom, others)
  set(replyTargetAtom, draft.replyTarget)
  set(replyDraftAtom, draft.replyBody)
  set(submissionAtom, draft.submission)
  set(editTargetAtom, draft.editTarget)
  set(editDraftAtom, draft.editParts)
  set(newSavedAtom, draft.newSaved)
  set(newThreadFileAtom, draft.file)
  set(newThreadQuoteAtom, draft.quote)
  set(newThreadLineAtom, draft.line)
  set(newThreadBodyAtom, draft.newBody)
}

type Contents = { kind: 'reply'; target: ReplyTargetState; body: string; submission: ReturnType<typeof captureDrafts>['submission'] }
  | { kind: 'edit'; target: EditTargetState; parts: string[] }
  | { kind: 'new'; file: string; quote: string; line: string; body: string }
type SavedDraft = { id: string; scope: string; savedAt: string; data: Contents }
const PREFIX = 'review.draft.v1.'
const shelfAtom = atom<SavedDraft[] | null>('draftShelf', null)
const removeAtom = atom<string | null>('draftRemove', null)
export const newSavedAtom = atom<string | null>('savedNewDraft', null)

export function resetShelf() {
  set(shelfAtom, null)
  set(removeAtom, null)
  set(newSavedAtom, null)
}

function active(kind: Contents['kind']): Contents | null {
  const draft = captureDrafts()
  if (kind === 'reply' && draft.replyTarget && draft.replyBody.trim()) {
    return { kind, target: draft.replyTarget, body: draft.replyBody, submission: draft.submission }
  }
  if (kind === 'edit' && draft.editTarget && draft.editParts.join('') !== draft.editTarget.originalBody) {
    return { kind, target: draft.editTarget, parts: draft.editParts }
  }
  if (kind === 'new' && draft.file && (draft.newBody.trim() || draft.quote || draft.line !== '1')) {
    return { kind, file: draft.file, quote: draft.quote, line: draft.line, body: draft.newBody }
  }
  return null
}

function clearComposer(kind: Contents['kind']) {
  if (kind === 'new') {
    set(newSavedAtom, null)
    set(newThreadFileAtom, null)
    set(newThreadBodyAtom, '')
    set(newThreadQuoteAtom, '')
    set(newThreadLineAtom, '1')
    return
  }
  set(replyTargetAtom, null)
  set(replyDraftAtom, '')
  set(submissionAtom, null)
  set(editTargetAtom, null)
  set(editDraftAtom, [''])
}

async function listLocal(snapshot: WorkspaceSnapshot) {
  const scope = draftKey(snapshot)
  const all: SavedDraft[] = []
  for (const id of await storage.keys()) {
    if (!id.startsWith(PREFIX)) continue
    const draft = await storage.get(id) as unknown as SavedDraft | null
    if (draft?.id !== id || draft.scope !== scope || typeof draft.savedAt !== 'string' || !draft.data) continue
    const data = draft.data
    if (data.kind === 'edit' && Array.isArray(data.parts) && data.target?.threadId ||
        data.kind === 'reply' && data.target?.threadId && typeof data.body === 'string' ||
        data.kind === 'new' && data.file && typeof data.body === 'string') all.push(draft)
  }
  return all.sort((a, b) => b.savedAt.localeCompare(a.savedAt))
}

export async function finishDraft(id: string | null | undefined, lang: ResolvedLanguage) {
  if (!id?.startsWith(PREFIX)) return
  try {
    await storage.delete(id)
    const list = read(shelfAtom)
    if (list) set(shelfAtom, list.filter(draft => draft.id !== id))
  } catch {
    set(errorAtom, t(lang, 'draftDoneError'))
  }
}

export function saveLocal(kind: Contents['kind'], snapshot: WorkspaceSnapshot, lang: ResolvedLanguage) {
  const data = active(kind)
  if (!data) return null
  return (
    <Button size="xs" variant="outline" disabled={read(busyAtom)} onPress={() => void runScoped(async scope => {
      const prior = data.kind === 'new' ? read(newSavedAtom) : data.target.savedId
      // Never clear unsent text until storage confirms the write. New keys also
      // prevent a second panel from overwriting a version saved after resume.
      const id = PREFIX + Date.now().toString(36) + '.' + Math.random().toString(36).slice(2)
      const draft: SavedDraft = { id, scope: draftKey(snapshot), savedAt: new Date().toISOString(), data }
      await storage.set(id, JSON.parse(JSON.stringify(draft)))
      if (prior?.startsWith(PREFIX)) await storage.delete(prior)
      if (!sameWorkspace(scope)) return
      if (JSON.stringify(active(kind)) === JSON.stringify(data)) clearComposer(kind)
      const list = await listLocal(snapshot)
      if (sameWorkspace(scope)) {
        set(shelfAtom, list)
        set(pageAtom, { ...read(pageAtom), savedDrafts: 0 })
      }
    })}>{t(lang, 'saveLocalDraft')}</Button>
  )
}

export function retargetDraft(snapshot: WorkspaceSnapshot, lang: ResolvedLanguage) {
  const file = read(newThreadFileAtom)
  if (!file || snapshot.markdownFiles.some(entry => entry.relativePath === file)) return null
  return renderChoice('draftFile', t(lang, 'draftRetarget'), snapshot.markdownFiles.map(entry => entry.relativePath),
    file, { value: file, label: file }, value => set(newThreadFileAtom, value), lang)
}

export function draftButton(snapshot: WorkspaceSnapshot, lang: ResolvedLanguage) {
  const list = read(shelfAtom)
  const busy = read(busyAtom)
  return (
    <Button size="xs" variant="ghost" disabled={busy} onPress={() => {
      set(removeAtom, null)
      if (list) set(shelfAtom, null)
      else void runScoped(async scope => {
        const drafts = await listLocal(snapshot)
        if (sameWorkspace(scope)) set(shelfAtom, drafts)
      })
    }}>{t(lang, 'draftShelf')}</Button>
  )
}

export function renderDrafts(snapshot: WorkspaceSnapshot, lang: ResolvedLanguage, show: (threadId?: string, replyId?: string) => void) {
  const list = read(shelfAtom)
  if (!list) return null
  const page = pageOf(list, 'savedDrafts', 4, lang)
  const busy = read(busyAtom)
  return (
    <Stack gap="xs">
      <Text size="xs" muted>{t(lang, 'draftPrivacy')}</Text>
      {!page.items.length ? <Text size="xs">{t(lang, 'emptyShelf')}</Text> : null}
      {page.items.map(({ id, savedAt, data }) => {
        const threadId = data.kind === 'new' ? undefined : data.target.threadId
        const thread = snapshot.threads.find(th => th.id === threadId)
        const replyId = data.kind === 'new' ? undefined :
          data.kind === 'reply' ? data.target.parentId ?? undefined : data.target.replyId
        const missing = data.kind !== 'new' && (!thread || !!replyId && !thread.replies.some(r => r.id === replyId && !r.deleted))
        const body = data.kind === 'edit' ? data.parts.join('') : data.body
        const file = data.kind === 'new' ? data.file : thread?.filePath ?? threadId
        const confirm = read(removeAtom) === id
        return (
          <Card key={id} title={t(lang, data.kind === 'new' ? 'draftFile' : data.kind === 'reply' ? 'draftReply' : 'draftEdit') +
            ' · ' + formatShortTime(savedAt)}>
            <Stack gap="xs">
              <Text size="xs" muted truncate>{[file, threadId, replyId].filter(Boolean).join(' · ')}</Text>
              <Text size="xs">{replyExcerpt(body, 120)}</Text>
              {missing ? <Text size="xs" tone="warning">{t(lang, 'draftRemoved')}</Text> : null}
              {data.kind === 'new' && !snapshot.markdownFiles.some(f => f.relativePath === file) ?
                <Text size="xs" tone="warning">{t(lang, 'draftChooseFile')}</Text> : null}
              <Row gap="xs" wrap>
                <Button size="xs" disabled={busy || missing} onPress={() => {
                  if (data.kind === 'new' ? active('new') : active('reply') || active('edit')) {
                    set(errorAtom, t(lang, 'finishNote'))
                    return
                  }
                  set(errorAtom, null)
                  clearComposer(data.kind)
                  if (data.kind === 'new') {
                    set(newSavedAtom, id)
                    set(newThreadFileAtom, data.file)
                    set(newThreadBodyAtom, data.body)
                    set(newThreadQuoteAtom, data.quote)
                    set(newThreadLineAtom, data.line)
                  } else if (data.kind === 'reply') {
                    set(replyTargetAtom, { ...data.target, savedId: id })
                    set(replyDraftAtom, data.body)
                    set(submissionAtom, data.submission)
                  } else {
                    set(editTargetAtom, { ...data.target, savedId: id })
                    set(editDraftAtom, data.parts)
                  }
                  set(shelfAtom, null)
                  show(threadId, replyId)
                }}>{t(lang, 'draftContinue')}</Button>
                <Button size="xs" variant="ghost" onPress={() => void saveCopy('draft', data.kind === 'new' ?
                  data.file + ' L' + data.line + '\n' + data.quote + '\n\n' + body : body)}>
                  {t(lang, 'saveDraft')}
                </Button>
                <Button size="xs" tone="danger" disabled={busy} onPress={() => {
                  if (!confirm) set(removeAtom, id)
                  else void runScoped(async scope => {
                    await storage.delete(id)
                    if (sameWorkspace(scope)) {
                      set(shelfAtom, list.filter(row => row.id !== id))
                      set(removeAtom, null)
                    }
                  })
                }}>{t(lang, confirm ? 'draftConfirm' : 'draftDelete')}</Button>
                {confirm ? <Button size="xs" onPress={() => set(removeAtom, null)}>{t(lang, 'cancel')}</Button> : null}
              </Row>
            </Stack>
          </Card>
        )
      })}
      {page.controls}
    </Stack>
  )
}
