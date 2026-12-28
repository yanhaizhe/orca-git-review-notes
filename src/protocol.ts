import type {
  NativeReviewStatus,
  ReviewAuthor,
  ReviewCategory,
  WorkspaceMarkdownFile,
  ThreadLocation,
  ReviewThread,
  TextAnchor,
  ThreadFilter,
  ThreadStatus,
  SuggestionStatus,
  WorkspaceSnapshot
} from './types'

export interface GetSnapshotInput {
  locale?: string
  rescan?: boolean
}

export interface WorkspaceTarget {
  workspaceId: string
  storageDir?: string
  branch?: string | null
}

export interface CreateThreadInput extends WorkspaceTarget {
  filePath: string
  anchor: TextAnchor
  body: string
}

export interface UpdateThreadInput extends WorkspaceTarget {
  threadId: string
  body: string
  expectedBody?: string
}

export interface SetStatusInput extends WorkspaceTarget {
  threadId: string
  status: ThreadStatus
  note?: string
}

export interface DeleteThreadInput extends WorkspaceTarget {
  expectedUpdatedAt?: string
  threadId: string
}

export interface AddReplyInput extends WorkspaceTarget {
  threadId: string
  parentId?: string | null
  body: string
  resolve?: boolean
  requestId?: string
}

export interface UpdateReplyInput extends WorkspaceTarget {
  threadId: string
  replyId: string
  body: string
  expectedBody?: string
}

export interface DeleteReplyInput extends WorkspaceTarget {
  expectedUpdatedAt?: string
  threadId: string
  replyId: string
}

export interface OpenDocumentInput extends WorkspaceTarget {
  filePath: string
  threadId?: string
}

export interface ResolveConflictInput extends WorkspaceTarget {
  path: string
  expectedVersion?: string
}

export interface MigrateFilePathInput extends WorkspaceTarget {
  fromFilePath: string
  toFilePath: string
}

export interface LocationQuery extends WorkspaceTarget {
  threadId: string
  /** Optional, 1-based inclusive line range for selecting rewritten passages. */
  lines?: { start: number; end: number }
  page?: number
}

export interface Passage {
  start: number
  end: number
  line: number
  endLine: number
  excerpt: string
}

export interface LocationPreview {
  threadId: string
  filePath: string
  version: string
  digest: string
  current: ThreadLocation
  context: string
  total: number
  page: number
  candidates: Passage[]
  selectedText?: string
}

export interface MigrationPreview {
  fromFilePath: string
  toFilePath: string
  digest: string
  items: Array<{
    id: string
    version: string
    location: ThreadLocation
    quote: string
    excerpt: string
  }>
}

export interface MigrationResult {
  migrated: number
  results: Array<{ id: string; status: 'moved' | 'skipped' | 'failed'; error?: string }>
}

export interface SuggestionSource {
  threadId: string
  version: string
  original: string
  binding: string
  digest: string
}

export interface Proposal extends SuggestionSource {
  replacement: string
  reason: string
}

export interface SuggestionDecision {
  threadId: string
  expectedUpdatedAt: string
  suggestionId: string
  status: Exclude<SuggestionStatus, 'proposed'>
}

export interface Revision {
  hash: string
  subject: string
}

export interface DiffRange {
  oldStart: number
  oldCount: number
  start: number
  count: number
}

export interface ChangedDocument {
  path: string
  previousPath?: string
  status: 'A' | 'M' | 'D' | 'R' | 'U' | '?'
  threadIds: string[]
  affectedIds: string[]
  ranges: DiffRange[]
  rangeCount?: number
  missingBaseText?: boolean
  unavailable?: boolean
}

export interface Comparison {
  base: string
  head: string
  files: ChangedDocument[]
  reopenedIds: string[]
  /** Files or histories that could not be compared are reported, never silently treated as clean. */
  warnings: string[]
}

export type ReviewAgent = 'codex' | 'claude' | 'gemini' | 'opencode' | 'qwen-code'
export type AIIntent = 'review' | 'summary' | 'rewrite'

export interface AIRequest {
  threadIds: string[]
  intent: AIIntent
  agent: ReviewAgent
  includeReplies: boolean
  includeQuotes: boolean
  includePaths: boolean
  /** Optional comparison base. Only supplied if paths and quotes are both included. */
  base?: string
}

export interface AIRecord {
  threadId: string
  version: string
  original?: string
}

export type AIResult = { threadId: string; version: string } & (
  { kind: 'reply'; body: string } |
  { kind: 'suggestion'; original: string; replacement: string; reason: string }
)

export interface AIPreview {
  token: string
  agent: ReviewAgent
  canLaunch: boolean
  prompt: string
  records: AIRecord[]
}

export interface ResolveNativeEditInput extends WorkspaceTarget {
  threadId: string
  action: 'push' | 'restore'
  expectedEdit?: string
}

export interface ExportSummaryInput extends WorkspaceTarget {
  filter?: ThreadFilter
}

export interface NotesChangedEvent {
  reason: 'created' | 'updated' | 'deleted' | 'status' | 'replied' | 'external' | 'workspace'
  filePath?: string
  threadId?: string
}

declare module 'orca' {
  interface PluginRequests {
    'notes.setNativeReview': {
      input: WorkspaceTarget & { enabled: boolean }
      output: NativeReviewStatus
    }
    'notes.readNativeEdit': {
      input: WorkspaceTarget & { threadId: string; expectedEdit: string }
      output: { body: string }
    }
    'notes.resolveNativeEdit': {
      input: ResolveNativeEditInput
      output: NativeReviewStatus
    }
    'notes.getSnapshot': {
      input: GetSnapshotInput
      output: WorkspaceSnapshot
    }
    'notes.createThread': {
      input: CreateThreadInput
      output: { thread: ReviewThread }
    }
    'notes.updateThread': {
      input: UpdateThreadInput
      output: { thread: ReviewThread }
    }
    'notes.setTriage': {
      input: WorkspaceTarget & {
        threadId: string
        expectedUpdatedAt: string
        assignee: ReviewAuthor | null
        category: ReviewCategory
      }
      output: { thread: ReviewThread }
    }
    'notes.setStatus': {
      input: SetStatusInput
      output: { thread: ReviewThread }
    }
    'notes.deleteThread': {
      input: DeleteThreadInput
      output: { deleted: true; threadId: string }
    }
    'notes.addReply': {
      input: AddReplyInput
      output: { thread: ReviewThread; replyId: string }
    }
    'notes.updateReply': {
      input: UpdateReplyInput
      output: { thread: ReviewThread }
    }
    'notes.deleteReply': {
      input: DeleteReplyInput
      output: { thread: ReviewThread }
    }
    'notes.openDocument': {
      input: OpenDocumentInput
      output: { opened: true }
    }
    'notes.previewConflict': {
      input: ResolveConflictInput
      output: { thread: ReviewThread; version: string }
    }
    'notes.resolveConflict': {
      input: ResolveConflictInput
      output: { thread: ReviewThread }
    }
    'notes.previewAI': {
      input: WorkspaceTarget & AIRequest
      output: AIPreview
    }
    'notes.launchAI': {
      input: WorkspaceTarget & { token: string; confirmed: true }
      output: { terminalId: string }
    }
    'notes.applyAI': {
      input: WorkspaceTarget & { token: string; result: AIResult; confirmed: true }
      output: { thread: ReviewThread }
    }
    'notes.suggestionSource': {
      input: WorkspaceTarget & { threadId: string }
      output: SuggestionSource
    }
    'notes.addSuggestion': {
      input: WorkspaceTarget & Proposal
      output: { thread: ReviewThread }
    }
    'notes.decideSuggestion': {
      input: WorkspaceTarget & SuggestionDecision
      output: { thread: ReviewThread }
    }
    'notes.recentRevisions': {
      input: WorkspaceTarget
      output: { commits: Revision[] }
    }
    'notes.compare': {
      input: WorkspaceTarget & { base: string }
      output: Comparison
    }
    'notes.documentDiff': {
      input: WorkspaceTarget & { base: string; filePath: string }
      output: { text: string; truncated: boolean }
    }
    'notes.findDocuments': {
      input: WorkspaceTarget & { query: string }
      output: { files: WorkspaceMarkdownFile[]; truncated: boolean }
    }
    'notes.gitDiff': {
      input: WorkspaceTarget & { threadId: string; staged: boolean }
      output: { text: string; truncated: boolean }
    }
    'notes.previewLocation': {
      input: LocationQuery
      output: LocationPreview
    }
    'notes.reanchor': {
      input: WorkspaceTarget & Pick<LocationPreview, 'threadId' | 'filePath' | 'version' | 'digest'> &
        Pick<Passage, 'start' | 'end'>
      output: { thread: ReviewThread }
    }
    'notes.previewMigration': {
      input: MigrateFilePathInput & { threadId?: string }
      output: MigrationPreview
    }
    'notes.migrateFilePath': {
      input: MigrateFilePathInput & { digest: string; items: Array<{ id: string; version: string }> }
      output: MigrationResult
    }
    'notes.exportSummary': {
      input: ExportSummaryInput
      output: { markdown: string; count: number; suggestedName: string }
    }
  }

  interface PluginPanelEvents {
    'notes.changed': NotesChangedEvent
  }
}
