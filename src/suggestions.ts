import { suggestionText } from './document'
import { identity } from './inbox'
import { checkedDocument, threadVersion } from './locations'
import type { Proposal, SuggestionDecision, SuggestionSource } from './protocol'
import { generateId, mutateThreadOnDisk, readThreadFromDisk, updateMetadata } from './store'
import { validChange } from './suggestion-model'
import type { ReviewAuthor, ReviewThread, Suggestion } from './types'

export interface ReviewTarget {
  root: string
  dir: string
  author: ReviewAuthor
  checkActive: () => Promise<void>
}

export async function sourceFor(root: string, dir: string, threadId: string): Promise<SuggestionSource> {
  const thread = await readThreadFromDisk(root, threadId, dir)
  if (!thread) throw new Error('Discussion not found.')
  const doc = await checkedDocument(root, dir, thread.filePath)
  const source = suggestionText(thread, doc)
  if (!source) throw new Error('Choose an unambiguous source passage of at most 8192 characters before proposing a change.')
  return { threadId, version: threadVersion(thread), ...source }
}

export function proposeChange(
  { root, dir, author, checkActive }: ReviewTarget, input: Proposal, origin: Suggestion['origin'] = 'reviewer'
) {
  const { original, replacement, reason, binding } = input
  if (!validChange(original, replacement, reason) || !input.digest) throw new Error('Invalid suggested change.')
  let baseline: ReviewThread
  return mutateThreadOnDisk(root, input.threadId, dir, thread => {
    if (input.version !== threadVersion(thread)) throw new Error('Discussion changed. Review the current selection.')
    baseline = thread
    const previous = thread.review?.suggestions ?? []
    if (previous.some(item => item.status === 'proposed' && item.binding === binding &&
        item.replacement === replacement && item.reason === reason.trim())) throw new Error('This proposal is already pending.')
    return updateMetadata(thread, at => ({
      suggestions: [...previous, {
        id: generateId('sug'), by: author, at, binding, original, replacement,
        reason: reason.trim(), status: 'proposed', origin
      }]
    }))
  }, async () => {
    const doc = await checkedDocument(root, dir, baseline.filePath, input.digest)
    const now = suggestionText(baseline, doc)
    if (!now || now.binding !== binding || now.original !== original) throw new Error('Source changed. Recheck the passage.')
    await checkActive()
  })
}

export function decideChange(
  { root, dir, author, checkActive }: ReviewTarget, input: SuggestionDecision
) {
  if (!['accepted', 'rejected', 'withdrawn'].includes(input.status)) throw new Error('Invalid proposal status.')
  let accepted: { thread: ReviewThread; item: Suggestion } | undefined
  return mutateThreadOnDisk(root, input.threadId, dir, thread => {
    if (thread.updatedAt !== input.expectedUpdatedAt) throw new Error('Discussion changed. Refresh and review again.')
    const items = thread.review?.suggestions ?? []
    const item = items.find(suggestion => suggestion.id === input.suggestionId)
    if (!item || item.status !== 'proposed') throw new Error('Proposal no longer pending.')
    if (input.status === 'withdrawn' && identity(author) !== identity(item.by)) {
      throw new Error('Only the original reviewer can withdraw their proposal.')
    }
    if (input.status === 'accepted') accepted = { thread, item }
    return updateMetadata(thread, at => ({
      suggestions: items.map(row => row !== item ? row : {
        ...row, status: input.status, decision: { at, by: author }
      })
    }))
  }, async () => {
    if (accepted) {
      const { thread, item } = accepted
      const doc = await checkedDocument(root, dir, thread.filePath)
      const source = suggestionText(thread, doc)
      if (!source || source.binding !== item.binding || source.original !== item.original) {
        throw new Error('Source changed. Recheck the original before accepting.')
      }
    }
    await checkActive()
  })
}
