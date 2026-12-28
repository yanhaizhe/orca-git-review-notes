export type LanguageSetting = 'auto' | 'zh-CN' | 'en'
export type ResolvedLanguage = 'zh-CN' | 'en'

export type ThreadStatus = 'open' | 'resolved'
export type StatusAction = 'opened' | 'resolved' | 'reopened'

export interface ReviewAuthor {
  name: string
  email?: string
}

export interface TextAnchor {
  exact: string
  prefix?: string
  suffix?: string
  startLine: number
  endLine: number
  /** 1-based column in the rendered line, for repeated text. */
  startColumn?: number
  baseCommit?: string
}

export interface ReviewReply {
  id: string
  parentId: string | null
  author: ReviewAuthor
  body: string
  createdAt: string
  updatedAt?: string
  deleted?: boolean
}

export interface StatusHistoryEntry {
  id: string
  action: StatusAction
  by: ReviewAuthor
  at: string
  note?: string
}

export interface ReviewThread {
  schemaVersion: 1
  id: string
  filePath: string
  status: ThreadStatus
  createdAt: string
  updatedAt: string
  author: ReviewAuthor
  anchor: TextAnchor
  body: string
  bodyUpdatedAt?: string
  replies: ReviewReply[]
  /** Removed replies must stay removed when a stale version is merged. */
  deletedReplyIds?: string[]
  statusHistory: StatusHistoryEntry[]
}

export interface ThreadReadIssue {
  path: string
  reason: 'unreadable' | 'invalidJson' | 'invalidThread' | 'unsupportedVersion'
}

export interface ReplyTreeNode {
  reply: ReviewReply
  depth: number
  parentAuthorName: string | null
  children: ReplyTreeNode[]
}

export interface FlatReplyItem {
  reply: ReviewReply
  depth: number
  parentAuthorName: string | null
}

export interface ThreadFilter {
  status?: 'all' | ThreadStatus
  filePath?: string
  author?: string
  query?: string
}

export interface WorkspaceMarkdownFile {
  relativePath: string
  fileName: string
  sha256: string
  size: number
  mtimeMs: number
  openCount: number
  resolvedCount: number
}

export interface WorkspaceSnapshot {
  issues: ThreadReadIssue[]
  workspaceId: string | null
  workspaceName: string
  workspacePath: string | null
  branch: string | null
  storageDir: string
  currentAuthor: ReviewAuthor
  headCommit: string | null
  language: ResolvedLanguage
  languageSetting: LanguageSetting
  showResolvedInEditor: boolean
  threads: ReviewThread[]
  markdownFiles: WorkspaceMarkdownFile[]
  authors: string[]
  counts: {
    total: number
    open: number
    resolved: number
    replies: number
  }
}

export interface ResolvedDocumentResult {
  issues: ThreadReadIssue[]
  matchedPath: string | null
  candidates: string[]
  workspaceId: string | null
  workspaceName: string
  branch: string | null
  storageDir: string
  currentAuthor: ReviewAuthor
  headCommit: string | null
  language: ResolvedLanguage
  showResolvedInEditor: boolean
  threads: ReviewThread[]
  focusThreadId: string | null
}

export interface AnchorMatchResult {
  matched: boolean
  startOffset: number
  endOffset: number
  startLine: number
  endLine: number
  confidence: 'exact' | 'context' | 'normalized' | 'line-fallback' | 'orphaned'
}
