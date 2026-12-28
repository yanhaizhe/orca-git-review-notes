import type { AIRecord, AIResult, ReviewAgent } from './protocol'
import { validChange } from './suggestion-model'

export const agents: ReviewAgent[] = ['codex', 'claude', 'gemini', 'opencode', 'qwen-code']
export const MAX_AI_THREADS = 8

/** Only accept typed review data. Never evaluate output or accept file paths, tool requests or commands. */
export function validateResult(raw: unknown, records: readonly AIRecord[]): AIResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Expected a review result object.')
  const item = raw as Record<string, unknown>
  const record = records.find(row => row.threadId === item.threadId && row.version === item.version)
  if (!record) throw new Error('Unselected discussion or outdated review version.')
  const fields = Object.keys(item).sort().join(',')
  const { threadId, version } = record
  if (item.kind === 'reply' && fields === 'body,kind,threadId,version' &&
      typeof item.body === 'string' && !!item.body.trim() && item.body.length <= 4000) {
    return { kind: 'reply', threadId, version, body: item.body.trim() }
  }
  if (item.kind === 'suggestion' && fields === 'kind,original,reason,replacement,threadId,version' &&
      record.original && item.original === record.original &&
      typeof item.replacement === 'string' && typeof item.reason === 'string' &&
      validChange(record.original, item.replacement, item.reason)) {
    return {
      kind: 'suggestion', threadId, version, original: record.original,
      replacement: item.replacement, reason: item.reason.trim()
    }
  }
  throw new Error('Unexpected result fields or mismatched original text.')
}

export function parseAIResults(text: string, records: readonly AIRecord[]): AIResult[] {
  if (!text.trim() || text.length > 16384) throw new Error('Paste one JSON response of up to 16384 characters.')
  const block = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(text.trim())
  const json = JSON.parse(block ? block[1] : text)
  if (!json || Object.keys(json).join() !== 'items' || !Array.isArray(json.items) ||
      !json.items.length || json.items.length > records.length) throw new Error('Expected a non-empty items array.')
  const items: AIResult[] = json.items.map((item: unknown) => validateResult(item, records))
  if (new Set(items.map(item => item.threadId)).size !== items.length) {
    throw new Error('Keep only one result for each discussion.')
  }
  return items
}
