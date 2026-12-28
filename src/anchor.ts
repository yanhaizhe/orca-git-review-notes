import type { AnchorMatchResult, TextAnchor } from './types'

const CONTEXT_WINDOW = 36

/** Build 1-based line start offsets for fast offset <-> line conversion. */
export function buildLineStarts(text: string): number[] {
  const starts: number[] = [0]
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1)
    }
  }
  return starts
}

export function offsetToLine(lineStarts: number[], offset: number): number {
  if (lineStarts.length === 0) return 1
  const clamped = Math.max(0, offset)
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lineStarts[mid] <= clamped) {
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return Math.max(1, hi + 1)
}

export function createAnchorFromRange(
  sourceText: string,
  startOffset: number,
  endOffset: number,
  baseCommit?: string
): TextAnchor {
  const safeStart = Math.max(0, Math.min(startOffset, sourceText.length))
  const safeEnd = Math.max(safeStart, Math.min(endOffset, sourceText.length))
  const exact = sourceText.slice(safeStart, safeEnd)
  const prefix = sourceText.slice(Math.max(0, safeStart - CONTEXT_WINDOW), safeStart)
  const suffix = sourceText.slice(safeEnd, Math.min(sourceText.length, safeEnd + CONTEXT_WINDOW))
  const lineStarts = buildLineStarts(sourceText)
  const startLine = offsetToLine(lineStarts, safeStart)
  const endLine = offsetToLine(lineStarts, Math.max(safeStart, safeEnd - 1))

  return {
    exact,
    ...(prefix ? { prefix } : {}),
    ...(suffix ? { suffix } : {}),
    startLine,
    startColumn: safeStart - lineStarts[startLine - 1] + 1,
    endLine,
    ...(baseCommit ? { baseCommit } : {})
  }
}

function suffixSimilarity(a: string, b: string): number {
  if (!a || !b) return 0
  let matched = 0
  const maxLen = Math.min(a.length, b.length)
  for (let i = 1; i <= maxLen; i++) {
    if (a.charCodeAt(a.length - i) === b.charCodeAt(b.length - i)) {
      matched++
    } else {
      break
    }
  }
  return matched / Math.max(a.length, b.length)
}

function prefixSimilarity(a: string, b: string): number {
  if (!a || !b) return 0
  let matched = 0
  const maxLen = Math.min(a.length, b.length)
  for (let i = 0; i < maxLen; i++) {
    if (a.charCodeAt(i) === b.charCodeAt(i)) {
      matched++
    } else {
      break
    }
  }
  return matched / Math.max(a.length, b.length)
}

function normalizeWithMap(input: string): { normalized: string; indexMap: number[] } {
  let normalized = ''
  const indexMap: number[] = []
  let prevWasSpace = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (/\s/.test(ch)) {
      if (!prevWasSpace && normalized.length > 0) {
        normalized += ' '
        indexMap.push(i)
        prevWasSpace = true
      }
    } else {
      normalized += ch
      indexMap.push(i)
      prevWasSpace = false
    }
  }
  if (normalized.endsWith(' ')) {
    normalized = normalized.slice(0, -1)
    indexMap.pop()
  }
  return { normalized, indexMap }
}

/** The line index and optional whitespace map are shared by every annotation in a document. */
export function createAnchorLocator(text: string) {
  const lines = buildLineStarts(text)
  let normalizedText: ReturnType<typeof normalizeWithMap> | undefined

  function match(start: number, end: number, confidence: AnchorMatchResult['confidence']): AnchorMatchResult {
    return {
      matched: true,
      startOffset: start,
      endOffset: end,
      startLine: offsetToLine(lines, start),
      endLine: offsetToLine(lines, Math.max(start, end - 1)),
      confidence
    }
  }

  return (anchor: TextAnchor): AnchorMatchResult => {
    const exact = anchor.exact
    const line = Math.max(1, anchor.startLine || 1)
    if (!exact) {
      const index = Math.min(lines.length, line) - 1
      return match(lines[index], lines[index + 1] === undefined ? text.length : lines[index + 1] - 1, 'line-fallback')
    }

    // Even a complete prefix/quote/suffix can occur repeatedly (templates, tables).
    // Prefer the original line and column among equal contextual matches.
    function proximity(start: number): number {
      const actualLine = offsetToLine(lines, start)
      const column = start - lines[actualLine - 1] + 1
      const delta = anchor.startColumn ? Math.abs(anchor.startColumn - column) : 0
      return 1 / (1 + Math.abs(actualLine - line) * 0.15 + 0.12 * delta / (delta + 10))
    }

    const prefix = anchor.prefix ?? ''
    const suffix = anchor.suffix ?? ''
    const combined = prefix + exact + suffix
    let best = -1
    let score = -1
    if (prefix || suffix) {
      for (let pos = text.indexOf(combined); pos >= 0; pos = text.indexOf(combined, pos + 1)) {
        const start = pos + prefix.length
        const rank = proximity(start)
        if (rank > score) {
          best = start
          score = rank
          if (score === 1) break
        }
      }
      if (best >= 0) return match(best, best + exact.length, 'exact')
    }

    let hits = 0
    for (let pos = text.indexOf(exact); pos >= 0; pos = text.indexOf(exact, pos + 1)) {
      hits++
      const before = text.slice(Math.max(0, pos - CONTEXT_WINDOW), pos)
      const after = text.slice(pos + exact.length, pos + exact.length + CONTEXT_WINDOW)
      const rank = 2.5 * (suffixSimilarity(before, prefix) + prefixSimilarity(after, suffix)) + proximity(pos)
      if (rank > score) {
        best = pos
        score = rank
      }
    }
    if (best >= 0) return match(best, best + exact.length, hits === 1 && !prefix && !suffix ? 'exact' : 'context')

    const needle = normalizeWithMap(exact).normalized
    if (needle.length >= 2) {
      normalizedText ??= normalizeWithMap(text)
      const { normalized, indexMap } = normalizedText
      for (let pos = normalized.indexOf(needle); pos >= 0; pos = normalized.indexOf(needle, pos + 1)) {
        const rank = proximity(indexMap[pos])
        if (rank > score) {
          best = pos
          score = rank
          if (score === 1) break
        }
      }
      if (best >= 0) return match(indexMap[best], indexMap[best + needle.length - 1] + 1, 'normalized')
    }
    return {
      matched: false,
      startOffset: -1,
      endOffset: -1,
      startLine: line,
      endLine: Math.max(line, anchor.endLine || line),
      confidence: 'orphaned'
    }
  }
}

export function locateAnchorInText(text: string, anchor: TextAnchor): AnchorMatchResult {
  return createAnchorLocator(text)(anchor)
}
