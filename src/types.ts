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
  /** Explicit confirmation of this occurrence in an identical document. */
  confirmedDigest?: string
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
  replyId?: string
}

export type ReviewCategory = 'general' | 'blocker' | 'suggestion' | 'question' | 'nitpick'

export interface TriageEvent {
  id: string
  by: ReviewAuthor
  at: string
  assignee: ReviewAuthor | null
  category: ReviewCategory
}

export type SuggestionStatus = 'proposed' | 'accepted' | 'rejected' | 'withdrawn'

export interface Suggestion {
  id: string
  by: ReviewAuthor
  at: string
  binding: string
  original: string
  replacement: string
  reason: string
  status: SuggestionStatus
  origin: 'reviewer' | 'ai'
  decision?: { by: ReviewAuthor; at: string }
}

export interface AnchorRevision {
  filePath: string
  anchor: TextAnchor
  by: ReviewAuthor
  at: string
}

/** v2 clients preserve all extension keys on read/write, including newer features. */
export interface ReviewMetadata {
  updatedAt: string
  anchorHistory?: AnchorRevision[]
  triage?: TriageEvent[]
  suggestions?: Suggestion[]
}

export interface ReviewThread {
  schemaVersion: 1 | 2
  review?: ReviewMetadata
  id: string
  filePath: string
  status: ThreadStatus
  createdAt: string
  updatedAt: string
  author: ReviewAuthor
  anchor: TextAnchor
  currentLocation?: ThreadLocation
  /** Derived from a fresh source lookup. This list is never written to Git. */
  staleSuggestionIds?: string[]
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
  conflict?: boolean
}

export type ThreadGitStatus = 'untracked' | 'modified' | 'staged' | 'deleted' | 'ignored' | 'unmerged'

export interface NativeEditedThread {
  threadId: string
  filePath: string
  editVersion?: string
  blocked?: 'changed' | 'truncated' | 'unavailable' | 'summary'
}

export interface NativeSkippedImport {
  filePath: string
  reason: 'tooLarge' | 'symlink' | 'invalidPath' | 'unreadable'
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
  /** Derived from the displayed tree, never persisted or used as an ID. */
  label: string
  parent: { reply: ReviewReply; label: string } | null
}

export interface ThreadFilter {
  status?: 'all' | ThreadStatus
  filePath?: string
  author?: string
  query?: string
  location?: LocationFilter
  category?: ReviewCategory | 'all'
  /** Stable identity key or 'unassigned'. Author filtering remains independent. */
  assignee?: string
  suggestions?: 'all' | 'stale' | SuggestionStatus
}

export type LocationFilter = 'all' | 'changed' | 'orphaned' | 'ambiguous' | 'line-fallback' | 'reliable'

export interface GitFileChange {
  id: string
  code: string
  path: string
  status: ThreadGitStatus
  staged: boolean
  unstaged: boolean
}

export interface WorkspaceMarkdownFile {
  relativePath: string
  fileName: string
  sha256?: string
  size: number
  mtimeMs: number
  openCount: number
  resolvedCount: number
}

export interface NativeReviewStatus {
  enabled: boolean
  shown: number
  edited: number
  editedThreads?: NativeEditedThread[]
  skippedImports?: NativeSkippedImport[]
  disabledReason?: 'storageDirChanged'
  unavailable?: boolean
  cleanupPending?: boolean
}

export interface WorkspaceSnapshot {
  nativeReview?: NativeReviewStatus
  issues: ThreadReadIssue[]
  gitStatusByThread?: Record<string, ThreadGitStatus>
  gitChanges?: GitFileChange[]
  gitStatusUnavailable?: boolean
  missingFiles?: string[]
  scanTruncated?: boolean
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

export interface AnchorMatchResult {
  matched: boolean
  startOffset: number
  endOffset: number
  startLine: number
  endLine: number
  confidence: 'exact' | 'context' | 'normalized' | 'line-fallback' | 'orphaned' | 'ambiguous'
}

/** A view of the current file. Never persisted as part of the shared anchor. */
export type ThreadLocation = Pick<AnchorMatchResult, 'startLine' | 'endLine' | 'confidence'>
