import { createAnchorFromRange } from '../src/anchor'
import type { TextAnchor } from '../src/types'

export interface TextSegment {
  node: Text
  start: number
  end: number
}

/** Map DOM positions into rendered text with the same line numbers as the Markdown source. */
export function collectTextSegments(root: HTMLElement) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const segments: TextSegment[] = []
  let fullText = ''
  let line = 1
  let previousCell: Element | null = null
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    const node = current as Text
    const parent = node.parentElement
    const source = parent?.closest<HTMLElement>('[data-source-start]')
    // The renderer joins HTML blocks with formatting whitespace outside the blocks.
    if (!node.length || !parent || !source) continue
    const sourceLine = Number(source.dataset.sourceStart) + (source.tagName === 'PRE' ? 1 : 0)
    const cell = parent.closest('td,th')
    if (sourceLine > line) {
      fullText += '\n'.repeat(sourceLine - line)
      line = sourceLine
    } else if (cell && previousCell && cell !== previousCell) {
      fullText += '\t'
    }
    previousCell = cell
    const start = fullText.length
    fullText += node.data
    line += node.data.match(/\n/g)?.length ?? 0
    segments.push({ node, start, end: fullText.length })
  }
  return { fullText, segments }
}

export function anchorForSelection(root: HTMLElement, range: Range, baseCommit?: string): TextAnchor | null {
  if (range.collapsed || !root.contains(range.commonAncestorContainer)) return null
  const { fullText, segments } = collectTextSegments(root)
  let start = -1
  let end = -1
  for (const seg of segments) {
    const { node } = seg
    if (range.comparePoint(node, node.length) < 0) continue
    if (range.comparePoint(node, 0) > 0) break
    const from = node === range.startContainer ? seg.start + range.startOffset : seg.start
    const to = node === range.endContainer ? seg.start + range.endOffset : seg.end
    if (from >= to) continue
    if (start < 0) start = from
    end = to
  }
  if (start < 0) return null
  const raw = fullText.slice(start, end)
  if (!raw.trim()) return null
  start += raw.length - raw.trimStart().length
  end -= raw.length - raw.trimEnd().length
  return createAnchorFromRange(fullText, start, end, baseCommit)
}
