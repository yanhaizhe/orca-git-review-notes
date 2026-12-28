import type {
  FlatReplyItem,
  ReplyTreeNode,
  ReviewReply,
  ReviewThread,
  ThreadFilter
} from './types'

/** Build a multi-level reply tree with cycle protection and deterministic ordering. */
export function buildReplyTree(replies: readonly ReviewReply[]): ReplyTreeNode[] {
  const sorted = [...replies].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)
  )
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
  const visit = (items: readonly ReplyTreeNode[]) => {
    for (const node of items) {
      out.push({
        reply: node.reply,
        depth: node.depth,
        parentAuthorName: node.parentAuthorName
      })
      if (node.children.length > 0) {
        visit(node.children)
      }
    }
  }
  visit(nodes)
  return out
}

export function filterThreads(threads: readonly ReviewThread[], filter: ThreadFilter): ReviewThread[] {
  const status = filter.status ?? 'all'
  const filePath = filter.filePath?.trim()
  const author = filter.author?.trim().toLowerCase()
  const query = filter.query?.trim().toLowerCase()

  return threads.filter((thread) => {
    if (status !== 'all' && thread.status !== status) return false
    if (filePath && thread.filePath !== filePath) return false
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
        thread.anchor.exact,
        thread.body,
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
