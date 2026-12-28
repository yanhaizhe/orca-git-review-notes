import type { LanguageSetting, ResolvedLanguage, StatusAction, ThreadStatus } from './types'

export function normalizeLanguageSetting(value: unknown): LanguageSetting {
  if (value === 'zh-CN' || value === 'en' || value === 'auto') {
    return value
  }
  return 'auto'
}

export function resolveLanguage(
  setting: LanguageSetting,
  hostLocale?: string | null
): ResolvedLanguage {
  if (setting === 'zh-CN' || setting === 'en') {
    return setting
  }
  const locale = (hostLocale ?? '').toLowerCase()
  if (!locale || locale.startsWith('zh')) {
    return 'zh-CN'
  }
  return 'en'
}

const MESSAGES = {
  'zh-CN': {
    appTitle: 'Git 协作批注',
    refresh: '刷新',
    loading: '正在加载协作批注…',
    noWorkspaceTitle: '未检测到本地工作区',
    noWorkspaceDesc: '打开一个本地 Git 仓库或文件夹工作区后，即可在此查看和协作批注 Markdown 文档。',
    emptyThreadsTitle: '暂无协作批注',
    emptyThreadsDesc: '在 Markdown 文件上选择「使用 Git 协作批注阅读器打开」，划词即可新建可随 Git 提交的协作批注。',
    emptyFilteredTitle: '没有符合筛选条件的批注',
    emptyFilteredDesc: '尝试切换状态、作者、文件筛选条件或清空搜索关键词。',
    statusAll: '全部',
    statusOpen: '待处理',
    statusResolved: '已解决',
    filterStatus: '状态',
    filterFile: '文件',
    filterAuthor: '作者',
    allFiles: '全部文件',
    allAuthors: '全部作者',
    searchPlaceholder: '搜索批注、摘录、回复或作者…',
    filters: '搜索与筛选',
    locate: '定位原文',
    writeNote: '输入你的批注意见…',
    finishNote: '请先保存或取消正在编辑的批注。',
    clearFilters: '重置筛选',
    openInReader: '打开文档',
    reply: '回复',
    replyTo: '回复 {author}',
    replyPlaceholder: '输入回复内容…',
    submitReply: '发送回复',
    cancel: '取消',
    resolve: '标记已解决',
    reopen: '重新打开',
    deleteThread: '删除线程',
    deleteReply: '删除',
    deletedReplyNotice: '[该回复已删除]',
    edit: '编辑',
    save: '保存',
    newNoteTitle: '新建协作批注',
    newNotePlaceholder: '输入你的批注意见（将保存到仓库的 {dir}/threads/）…',
    submitNote: '保存批注',
    repliesCount: '{count} 条回复',
    noReplies: '暂无回复',
    lineBadge: '第 {line} 行',
    lineRangeBadge: '第 {start}-{end} 行',
    orphanedAnchor: '原文已变动',
    storageHint: '存储于 {dir}/threads/（可随 Git 提交共享）',
    authorLabel: '当前身份：{author}',
    statusBarText: '批注 {open}',
    statusBarTooltip: 'Git 协作批注：{open} 条待处理 / 共 {total} 条',
    markdownFilesTab: 'Markdown 文档',
    threadsTab: '批注线程',
    openFile: '打开',
    noMarkdownFiles: '当前工作区未发现 Markdown 文件',
    showResolved: '显示已解决',
    hideResolved: '隐藏已解决',
    unmatchedFileWarning: '当前文档尚未匹配到工作区内的 Markdown 路径，请手动选择绑定后新建批注：',
    bindFileSelect: '选择对应的工作区文件',
    selectTextToAnnotate: '划选正文文字即可添加批注',
    annotateSelection: '添加批注',
    allAnnotations: '全部批注',
    closeDrawer: '收起侧栏',
    openDrawer: '展开批注',
    actionOpened: '创建了批注',
    actionResolved: '标记为已解决',
    actionReopened: '重新打开了批注',
    statusHistoryTitle: '状态记录',
    confirmChanged: '线程有新变化，请刷新并查看最新内容，再确认删除。',
    confirmDelete: '确认删除',
    workspaceChanged: '工作区或批注目录已变更，请刷新后重试。',
    issueTitle: '有 {count} 个批注文件或目录需要检查',
    invalidJson: 'JSON 格式错误，请检查合并冲突',
    invalidThread: '批注结构无效或文件名与 ID 不符',
    unsupportedVersion: '不支持此数据版本',
    unreadable: '无法读取，请检查文件权限',
    confirmDeleteThread: '确认删除这条批注线程及其所有回复？',
    confirmDeleteReply: '确认删除这条回复？',
    justNow: '刚刚',
    threadCountSummary: '{open} 待处理 · {resolved} 已解决 · {replies} 条回复',
    newThreadOnFile: '添加文档批注',
    quoteOptional: '引用原文（可选）',
    lineOptional: '行号'
  },
  en: {
    appTitle: 'Git Review Notes',
    refresh: 'Refresh',
    loading: 'Loading collaborative review notes…',
    noWorkspaceTitle: 'No local workspace active',
    noWorkspaceDesc: 'Open a local Git repository or folder workspace to view and collaborate on Markdown review notes.',
    emptyThreadsTitle: 'No review notes yet',
    emptyThreadsDesc: 'Open any Markdown file with "Git Review Reader" and select text to create Git-trackable review threads.',
    emptyFilteredTitle: 'No matching threads',
    emptyFilteredDesc: 'Try adjusting status, file, author filters or clearing the search query.',
    statusAll: 'All',
    statusOpen: 'Open',
    statusResolved: 'Resolved',
    filterStatus: 'Status',
    filterFile: 'File',
    filterAuthor: 'Author',
    allFiles: 'All files',
    allAuthors: 'All authors',
    searchPlaceholder: 'Search notes, quotes, replies, or authors…',
    filters: 'Search and filter',
    locate: 'Go to text',
    writeNote: 'Write a note…',
    finishNote: 'Save or cancel the current note first.',
    clearFilters: 'Reset filters',
    openInReader: 'Open doc',
    reply: 'Reply',
    replyTo: 'Reply to {author}',
    replyPlaceholder: 'Write a reply…',
    submitReply: 'Send reply',
    cancel: 'Cancel',
    resolve: 'Resolve',
    reopen: 'Reopen',
    deleteThread: 'Delete thread',
    deleteReply: 'Delete',
    deletedReplyNotice: '[Reply deleted]',
    edit: 'Edit',
    save: 'Save',
    newNoteTitle: 'New review note',
    newNotePlaceholder: 'Write your review comment (saved to {dir}/threads/ for Git sharing)…',
    submitNote: 'Save note',
    repliesCount: '{count} replies',
    noReplies: 'No replies yet',
    lineBadge: 'L{line}',
    lineRangeBadge: 'L{start}-L{end}',
    orphanedAnchor: 'Anchor drifted',
    storageHint: 'Stored in {dir}/threads/ (commit with Git to share)',
    authorLabel: 'Author: {author}',
    statusBarText: 'Notes {open}',
    statusBarTooltip: 'Git Review Notes: {open} open / {total} total',
    markdownFilesTab: 'Markdown Files',
    threadsTab: 'Threads',
    openFile: 'Open',
    noMarkdownFiles: 'No Markdown files found in this workspace',
    showResolved: 'Show resolved',
    hideResolved: 'Hide resolved',
    unmatchedFileWarning: 'This document could not be uniquely matched to a workspace Markdown path. Pick a file to bind:',
    bindFileSelect: 'Select matching workspace file',
    selectTextToAnnotate: 'Select text in the document to add a review note',
    annotateSelection: 'Annotate',
    allAnnotations: 'All notes',
    closeDrawer: 'Hide panel',
    openDrawer: 'Notes',
    actionOpened: 'opened thread',
    actionResolved: 'marked resolved',
    actionReopened: 'reopened thread',
    statusHistoryTitle: 'Status history',
    confirmChanged: 'The thread changed. Refresh and review it before confirming deletion again.',
    confirmDelete: 'Confirm deletion',
    workspaceChanged: 'The workspace or review directory changed. Refresh and try again.',
    issueTitle: '{count} review files or directories need attention',
    invalidJson: 'Invalid JSON. Check for merge conflicts.',
    invalidThread: 'Invalid thread data or mismatched file name and ID',
    unsupportedVersion: 'Unsupported data version',
    unreadable: 'Unable to read. Check file permissions.',
    confirmDeleteThread: 'Delete this review thread and all its replies?',
    confirmDeleteReply: 'Delete this reply?',
    justNow: 'just now',
    threadCountSummary: '{open} open · {resolved} resolved · {replies} replies',
    newThreadOnFile: 'Add file note',
    quoteOptional: 'Quoted text (optional)',
    lineOptional: 'Line'
  }
} as const

export type MessageKey = keyof (typeof MESSAGES)['zh-CN']

export function t(
  lang: ResolvedLanguage,
  key: MessageKey,
  vars?: Record<string, string | number>
): string {
  const table = MESSAGES[lang] ?? MESSAGES['zh-CN']
  let text: string = table[key] ?? MESSAGES['zh-CN'][key] ?? key
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll(`{${k}}`, String(v))
    }
  }
  return text
}

export function formatStatusLabel(lang: ResolvedLanguage, status: ThreadStatus): string {
  return status === 'resolved' ? t(lang, 'statusResolved') : t(lang, 'statusOpen')
}

export function formatStatusAction(lang: ResolvedLanguage, action: StatusAction): string {
  if (action === 'resolved') return t(lang, 'actionResolved')
  if (action === 'reopened') return t(lang, 'actionReopened')
  return t(lang, 'actionOpened')
}

export function formatLineLabel(lang: ResolvedLanguage, startLine: number, endLine: number): string {
  if (endLine > startLine) {
    return t(lang, 'lineRangeBadge', { start: startLine, end: endLine })
  }
  return t(lang, 'lineBadge', { line: Math.max(1, startLine) })
}
