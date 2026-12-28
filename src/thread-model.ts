import { ownerKey, triage } from './inbox'
import type {
  FlatReplyItem,
  LocationFilter,
  ReplyTreeNode,
  ReviewCategory,
  ReviewReply,
  ReviewThread,
  SuggestionStatus,
  ThreadFilter
} from './types'

export function compareReplies(a: ReviewReply, b: ReviewReply): number {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
}

/** Build a multi-level reply tree with cycle protection and deterministic ordering. */
export function buildReplyTree(replies: readonly ReviewReply[]): ReplyTreeNode[] {
  const sorted = [...replies].sort(compareReplies)
  const byId = new Map<string, ReviewReply>()
  for (const r of sorted) {
    byId.set(r.id, r)
  }

  const childrenMap = new Map<string | null, ReviewReply[]>()
  for (const r of sorted) {
    const validParent = r.parentId && r.parentId !== r.id && byId.has(r.parentId) ? r.parentId : null
    const bucket = childrenMap.get(validParent) ?? []
    bucket.push(r)
    childrenMap.set(validParent, bucket)
  }

  const visited = new Set<string>()
  const buildNodes = (
    parentId: string | null,
    depth: number,
    parentAuthorName: string | null
  ): ReplyTreeNode[] => {
    const list = childrenMap.get(parentId) ?? []
    const result: ReplyTreeNode[] = []
    for (const reply of list) {
      if (visited.has(reply.id)) continue
      visited.add(reply.id)
      result.push({
        reply,
        depth,
        parentAuthorName,
        children: buildNodes(reply.id, depth + 1, reply.author.name)
      })
    }
    return result
  }

  const roots = buildNodes(null, 0, null)

  // Recover any cycle orphans so no reply is ever silently dropped
  for (const r of sorted) {
    if (!visited.has(r.id)) {
      visited.add(r.id)
      roots.push({
        reply: r,
        depth: 0,
        parentAuthorName: null,
        children: buildNodes(r.id, 1, r.author.name)
      })
    }
  }

  return roots
}

export function flattenReplyTree(nodes: readonly ReplyTreeNode[]): FlatReplyItem[] {
  const out: FlatReplyItem[] = []
  const visit = (items: readonly ReplyTreeNode[], parent: FlatReplyItem['parent']) => {
    for (const [index, node] of items.entries()) {
      const label = (parent ? parent.label + '.' : '#') + (index + 1)
      out.push({
        reply: node.reply,
        depth: node.depth,
        parentAuthorName: node.parentAuthorName,
        label, parent
      })
      if (node.children.length > 0) {
        visit(node.children, { reply: node.reply, label })
      }
    }
  }
  visit(nodes, null)
  return out
}

export function replyExcerpt(body: string, length = 36): string {
  const line = body.replace(/\s+/g, ' ').trim()
  return line.length <= length ? line : Array.from(line).slice(0, length).join('') + '…'
}

export function locationState(thread: ReviewThread): Exclude<LocationFilter, 'all'> {
  const current = thread.currentLocation
  const confidence = current?.confidence
  if (confidence === 'ambiguous' || confidence === 'line-fallback' || confidence === 'orphaned') return confidence
  if (!thread.anchor.exact.trim()) return 'line-fallback'
  return current && (current.startLine !== thread.anchor.startLine || current.endLine !== thread.anchor.endLine ||
    confidence === 'normalized' || confidence === 'context') ? 'changed' : 'reliable'
}

export function filterThreads(threads: readonly ReviewThread[], filter: ThreadFilter): ReviewThread[] {
  const status = filter.status ?? 'all'
  const filePath = filter.filePath?.trim()
  const author = filter.author?.trim().toLowerCase()
  const query = filter.query?.trim().toLowerCase()

  return threads.filter((thread) => {
    if (status !== 'all' && thread.status !== status) return false
    if (filePath && thread.filePath !== filePath) return false
    if (filter.location && filter.location !== 'all' && locationState(thread) !== filter.location) return false
    const proposals = thread.review?.suggestions ?? []
    if (filter.suggestions && filter.suggestions !== 'all' && !proposals.some(item => filter.suggestions === 'stale'
      ? item.status === 'proposed' && thread.staleSuggestionIds?.includes(item.id)
      : item.status === filter.suggestions)) return false
    if (filter.assignee && ownerKey(thread) !== filter.assignee) return false
    if (filter.category && filter.category !== 'all' && triage(thread).category !== filter.category) return false
    if (author) {
      const hasAuthor =
        thread.author.name.toLowerCase() === author ||
        thread.replies.some((r) => !r.deleted && r.author.name.toLowerCase() === author)
      if (!hasAuthor) return false
    }
    if (query) {
      const haystack = [
        thread.filePath,
        thread.author.name,
        triage(thread).assignee?.name ?? '',
        thread.id,
        thread.anchor.exact,
        thread.body,
        ...proposals.flatMap(item => [item.replacement, item.reason]),
        ...thread.replies.filter((r) => !r.deleted).map((r) => `${r.author.name} ${r.body}`)
      ]
        .join('\n')
        .toLowerCase()
      if (!haystack.includes(query)) return false
    }
    return true
  })
}

export function sortThreadsForDisplay(threads: readonly ReviewThread[]): ReviewThread[] {
  return [...threads].sort((a, b) => {
    if (a.status !== b.status) {
      return a.status === 'open' ? -1 : 1
    }
    return b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)
  })
}

export function formatThreadsMarkdownSummary(
  threads: readonly ReviewThread[],
  options: {
    title: string
    metaLine: string
    openLabel: string
    resolvedLabel: string
    deletedReplyLabel: string
    missingLabel?: string
    locationLabels?: Partial<Record<LocationFilter, string>>
    hideAuthors?: boolean
    hideQuotes?: boolean
    categoryLabels?: Record<ReviewCategory, string>
    ownerLabel?: string
    proposalLabels?: Record<SuggestionStatus | 'stale' | 'original' | 'replacement' | 'reason' | 'deleteText' | 'reviewerAI', string>
  }
): string {
  const lines: string[] = [`# ${options.title}`, '', options.metaLine, '']
  const byFile = new Map<string, ReviewThread[]>()
  for (const thread of threads) {
    const list = byFile.get(thread.filePath) ?? []
    list.push(thread)
    byFile.set(thread.filePath, list)
  }
  const files = [...byFile.keys()].sort((a, b) => a.localeCompare(b))
  for (const file of files) {
    lines.push(`## ${file}`, '')
    const list = (byFile.get(file) ?? []).slice().sort(
      (a, b) => (a.currentLocation ?? a.anchor).startLine - (b.currentLocation ?? b.anchor).startLine ||
        a.createdAt.localeCompare(b.createdAt)
    )
    for (const thread of list) {
      const status = thread.status === 'resolved' ? options.resolvedLabel : options.openLabel
      const { startLine, endLine } = thread.currentLocation ?? thread.anchor
      const range = endLine > startLine ? `L${startLine}-L${endLine}` : `L${Math.max(1, startLine)}`
      const state = locationState(thread)
      const label = options.locationLabels?.[state] ?? (state === 'orphaned' ? options.missingLabel : '')
      const warning = label ? ' · ' + label : ''
      const author = options.hideAuthors ? '' : ' · ' + thread.author.name
      const check = thread.status === 'resolved' ? 'x' : ' '
      lines.push(`- [${check}] **${range}** (${status}${author}${warning}) \`${thread.id}\``)
      const { category, assignee } = triage(thread)
      const details = [
        category !== 'general' ? options.categoryLabels?.[category] ?? category : '',
        assignee && !options.hideAuthors ? (options.ownerLabel ?? 'Owner') + ' ' + assignee.name : ''
      ].filter(Boolean)
      if (details.length) lines.push('  ' + details.join(' · '))
      if (!options.hideQuotes && thread.anchor.exact.trim()) {
        const quoted = thread.anchor.exact.trim().replace(/\r?\n/g, '\n  > ')
        lines.push(`  > ${quoted}`)
      }
      lines.push(`  ${thread.body.replace(/\r?\n/g, '\n  ')}`)
      for (const proposal of thread.review?.suggestions ?? []) {
        const labels = options.proposalLabels
        const stale = thread.staleSuggestionIds?.includes(proposal.id) ? ' · ' + (labels?.stale ?? 'Outdated') : ''
        const by = options.hideAuthors ? '' : ' · ' + proposal.by.name
        const origin = proposal.origin === 'ai' ? ' · ' + (labels?.reviewerAI ?? 'AI assisted') : ''
        lines.push('  - **' + (labels?.[proposal.status] ?? proposal.status) + origin + by + stale + '**')
        const field = (name: string, value: string) => lines.push('    - ' + name + ' · ' + value.replace(/\r?\n/g, '\n      '))
        if (!options.hideQuotes) field(labels?.original ?? 'Original', proposal.original)
        field(labels?.replacement ?? 'Replacement', proposal.replacement || labels?.deleteText || 'Delete')
        field(labels?.reason ?? 'Reason', proposal.reason)
      }
      const flat = flattenReplyTree(buildReplyTree(thread.replies))
      for (const item of flat) {
        const indent = '  '.repeat(Math.min(item.depth, 3) + 1)
        const text = item.reply.deleted
          ? options.deletedReplyLabel
          : item.reply.body.replace(/\r?\n/g, `\n${indent}  `)
        lines.push(`${indent}- **${item.label}${options.hideAuthors ? '' : ' ' + item.reply.author.name}**: ${text}`)
      }
      lines.push('')
    }
  }
  return lines.join('\n').trimEnd() + '\n'
}
