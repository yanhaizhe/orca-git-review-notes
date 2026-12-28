import type {
  ResolvedDocumentResult,
  ReviewThread,
  TextAnchor,
  ThreadStatus,
  WorkspaceSnapshot
} from './types'

export interface GetSnapshotInput {
  locale?: string
  rescan?: boolean
}

export interface ResolveDocumentInput {
  text: string
  sha256: string
  locale?: string
  preferredPath?: string
  workspaceId?: string
}

export interface WorkspaceTarget {
  workspaceId: string
  storageDir?: string
}

export interface CreateThreadInput extends WorkspaceTarget {
  filePath: string
  anchor: TextAnchor
  body: string
}

export interface UpdateThreadInput extends WorkspaceTarget {
  threadId: string
  body: string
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
}

export interface UpdateReplyInput extends WorkspaceTarget {
  threadId: string
  replyId: string
  body: string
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

export interface NotesChangedEvent {
  reason: 'created' | 'updated' | 'deleted' | 'status' | 'replied' | 'external' | 'workspace'
  filePath?: string
  threadId?: string
}

declare module 'orca' {
  interface PluginRequests {
    'notes.getSnapshot': {
      input: GetSnapshotInput
      output: WorkspaceSnapshot
    }
    'notes.resolveDocument': {
      input: ResolveDocumentInput
      output: ResolvedDocumentResult
    }
    'notes.createThread': {
      input: CreateThreadInput
      output: { thread: ReviewThread }
    }
    'notes.updateThread': {
      input: UpdateThreadInput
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
  }

  interface PluginPanelEvents {
    'notes.changed': NotesChangedEvent
    'notes.focusThread': { workspaceId: string; filePath: string; threadId: string }
  }
}
