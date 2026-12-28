// Optional DOM regression test. Run with Node 24 and Chrome, no npm dependencies.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const chrome = process.env.CHROME_BIN || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome')

// Embed the local TypeScript modules into a standalone, temporary test page.
function moduleUrl(file) {
  const js = stripTypeScriptTypes(readFileSync(file, 'utf8')).replace(
    /^(import (?:.*? from )?)'([.][^']+)'/gm,
    (_, prefix, path) => prefix + "'" + moduleUrl(new URL(path + '.ts', file)) + "'"
  )
  return 'data:text/javascript;base64,' + Buffer.from(js).toString('base64')
}

async function exercise(entry, compact) {
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const wait = () => new Promise((resolve) => setTimeout(resolve, 20))
  const q = (selector) => document.querySelector(selector)
  const click = (action) => q('[data-action="' + action + '"]').click()
  function type(input, value) {
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const text = 'alpha\nbeta\n\ngamma\n\nabc abc\n\n- last\n- item'
  let workspaceId = 'A'
  let changeDocument
  const listeners = {}
  const writes = []
  const resolutions = []
  const thread = {
    id: 'thr_1', filePath: 'file.md', author: { name: 'Bob' }, body: 'Initial text',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', status: 'open', replies: [], statusHistory: [],
    anchor: { exact: 'gamma', startLine: 4, endLine: 4 }
  }
  const threads = [thread]
  globalThis.orca = {
    locale: 'en', on() {},
    document: {
      onDidChange(handler) {
        changeDocument = (value) => handler({ content: { kind: 'text', text: value } })
        changeDocument(text)
      }
    },
    plugin: {
      on: (name, handler) => { listeners[name] = handler },
      request: async (name, input) => {
        if (name === 'notes.resolveDocument') {
          resolutions.push(input)
          return { matchedPath: 'file.md', candidates: ['file.md', 'duplicate.md'], workspaceId, storageDir: 'reviews',
            currentAuthor: { name: 'Alice' }, headCommit: null, language: 'en', showResolvedInEditor: true,
            issues: [{ path: 'broken.json', reason: 'invalidJson' }], threads: structuredClone(threads) }
        }
        writes.push({ name, input })
        if (name === 'notes.createThread') {
          const created = { ...thread, ...input, id: 'thr_' + (threads.length + 1) }
          threads.push(created)
          return { thread: created }
        }
        return {}
      }
    }
  }
  await import(entry)
  for (let i = 0; i < 100 && !q('mark'); i++) await wait()
  const paragraph = q('#markdown-body p')
  check(paragraph && q('mark').textContent === 'gamma', 'Initial highlights')
  check(q('#issue-list').textContent.includes('broken.json'), 'Invalid file warning')
  const rect = (selector) => q(selector).getBoundingClientRect()
  const checkCardGaps = () => {
    const cards = Array.from(document.querySelectorAll('[data-thread-card]'), (node) => node.getBoundingClientRect())
    for (let i = 1; i < cards.length; i++) check(cards[i].top >= cards[i - 1].bottom + 8, 'No overlapping notes')
    check(cards.every((card) => card.right <= innerWidth && card.left >= 0), 'Cards stay inside frame')
  }
  check(matchMedia('(max-width: 659px)').matches === compact, 'Requested layout')
  if (compact) {
    check(rect('#notes-drawer').top >= rect('#markdown-body').bottom - 1, 'Separate notes below narrow documents')
  } else {
    check(rect('#notes-drawer').left > rect('#markdown-body').right, 'Notes in document margin')
    check(Math.abs(rect('mark').top - rect('.thread-card').top) < 1, 'Card aligned with quote')
  }
  check(Array.from(document.querySelectorAll('.icon-button')).every((btn) =>
    btn.title && btn.getAttribute('aria-label')), 'Accessible icon names')
  check(q('#filters').hidden, 'Search controls tucked away')
  q('#btn-filters').click()
  check(document.activeElement === q('#search-input'), 'Search focus')
  q('#search-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  check(q('#filters').hidden && document.activeElement === q('#btn-filters'), 'Filter close and focus return')
  q('#btn-toggle-drawer').click()
  check(!rect('#notes-drawer').width, 'Reader can use full width')
  q('mark').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  check(document.activeElement === q('.thread-card.active') && rect('#notes-drawer').width, 'Keyboard jumps to note')
  click('locate')
  check(q('mark.active')?.textContent === 'gamma', 'Back to quote')

  click('start-reply')
  check(q('[data-action="submit-reply"]').disabled, 'Blank reply disabled')
  type(q('[data-reply-input]'), 'unsent reply')
  check(!q('[data-action="submit-reply"]').disabled, 'Non-empty reply enabled')
  q('[data-reply-input]').setSelectionRange(2, 4)
  listeners['notes.changed']({ reason: 'external' })
  await wait()
  check(resolutions.at(-1).preferredPath === 'file.md' && resolutions.at(-1).workspaceId === 'A', 'Stable binding')
  check(q('[data-reply-input]').value === 'unsent reply', 'Reply after refresh')
  check(document.activeElement.selectionStart === 2 && document.activeElement.selectionEnd === 4, 'Caret')
  type(q('#search-input'), 'unmatched')
  type(q('#search-input'), '')
  check(q('[data-reply-input]').value === 'unsent reply', 'Reply after filtering')
  click('cancel-reply')
  click('edit-thread')
  check(q('[data-action="save-thread-edit"]').disabled, 'Unchanged edit disabled')
  type(q('[data-edit-thread-input]'), 'unsent edit')
  q('#btn-toggle-resolved').click()
  listeners['notes.changed']({ reason: 'external' })
  await wait()
  check(q('[data-edit-thread-input]').value === 'unsent edit', 'Edit after refresh')
  check(q('#btn-toggle-resolved').textContent === 'Show resolved', 'Local toggle after refresh')
  check(q('#markdown-body p') === paragraph, 'Unchanged document nodes reused')
  click('cancel-edit')

  async function annotate(start, a, end, b) {
    const range = document.createRange()
    range.setStart(start, a)
    range.setEnd(end, b)
    getSelection().removeAllRanges()
    getSelection().addRange(range)
    q('#markdown-body').dispatchEvent(new MouseEvent('mouseup'))
    await wait()
    q('#btn-annotate-selection').click()
    type(q('#composer-textarea'), 'Another note')
    q('#btn-composer-submit').click()
    await wait()
    return writes.at(-1).input.anchor
  }
  const first = paragraph.firstElementChild.firstChild
  const second = paragraph.lastElementChild.firstChild
  const multiline = await annotate(first, 0, second, 4)
  check(multiline.exact === 'alpha\nbeta' && multiline.startLine === 1 && multiline.endLine === 2, 'Soft break')
  check(paragraph.querySelectorAll('mark').length === 2, 'Both lines highlighted')
  check(q('[data-thread-card]').dataset.threadCard === 'thr_2', 'Reading order independent of update order')
  checkCardGaps()
  click('start-reply')
  checkCardGaps()
  q('[data-reply-input]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  check(!q('[data-reply-input]'), 'Escape closes reply form')
  checkCardGaps()
  const repeated = q('[data-source-start="6"] span').firstChild
  const selected = await annotate(repeated, 4, repeated, 7)
  check(selected.startColumn === 5 && selected.startLine === 6, 'Second occurrence position')
  check(q('[data-source-start="6"] mark').previousSibling.data === 'abc ', 'Second occurrence highlighted')
  const list = await annotate(q('li').firstChild, 0, q('li:last-child').firstChild, 4)
  check(list.exact === 'last\nitem' && list.startLine === 8 && list.endLine === 9, 'List lines')
  check(writes.length === 3 && writes.every((w) => w.input.workspaceId === 'A'), 'Scoped creation')

  const mark = q('mark')
  const range = document.createRange()
  range.selectNodeContents(mark)
  getSelection().removeAllRanges()
  getSelection().addRange(range)
  q('#markdown-body').dispatchEvent(new MouseEvent('mouseup'))
  await wait()
  q('#btn-annotate-selection').click()
  type(q('#composer-textarea'), 'Work in progress')
  const quote = q('#composer-quote').textContent
  const other = document.createRange()
  other.selectNodeContents(q('li mark'))
  getSelection().removeAllRanges()
  getSelection().addRange(other)
  q('#markdown-body').dispatchEvent(new MouseEvent('mouseup'))
  await wait()
  q('#btn-annotate-selection').click()
  check(q('#composer-quote').textContent === quote && q('#composer-textarea').value === 'Work in progress',
    'Changing selection cannot silently retarget a draft')
  q('#btn-composer-cancel').click()
  const root = threads[1]
  root.replies = [
    { id: 'reply-1', parentId: null, body: 'first', author: { name: 'Taylor' }, createdAt: root.createdAt },
    { id: 'reply-2', parentId: 'reply-1', body: 'nested', author: { name: 'Kim' }, createdAt: root.createdAt }
  ]
  listeners['notes.changed']({ reason: 'external' })
  await wait()
  check(q('.reply-item.nested .reply-target-label').textContent.includes('Taylor'), 'Nested reply target')
  checkCardGaps()
  click('toggle-replies')
  check(!q('.reply-item') && q('[data-action="toggle-replies"]').getAttribute('aria-expanded') === 'false', 'Collapse replies')
  checkCardGaps()
  click('toggle-replies')
  check(q('.reply-item.nested'), 'Expand replies')
  click('delete-thread')
  check(document.activeElement === q('[data-action="cancel-delete"]'), 'Safe default focus on delete')
  click('cancel-delete')
  check(writes.length === 3, 'Delete cancelled')
  click('delete-thread')
  click('confirm-delete')
  await wait()
  check(writes.at(-1).name === 'notes.deleteThread' && writes.length === 4, 'Delete confirmed once')
  click('start-reply')
  type(q('[data-reply-input]'), 'private draft')
  workspaceId = 'B'
  listeners['notes.changed']({ reason: 'workspace' })
  await wait()
  check(!q('[data-reply-input]'), 'Draft isolated on workspace change')
  click('start-reply')
  check(q('[data-reply-input]').value === '', 'New workspace has no old text')
  click('cancel-reply')

  // Reverse the old line order, move the last quote below the fold and remove one quote.
  const longText = ['Moved up', ...Array(90).fill('Contents of a long document.'), 'Final paragraph'].join('\n\n')
  threads.splice(0, threads.length,
    { ...thread, id: 'bottom', body: 'Check this ending', anchor: { exact: 'Final paragraph', startLine: 1, endLine: 1 } },
    { ...thread, id: 'missing', anchor: { exact: 'Removed quote', startLine: 5, endLine: 5 } },
    { ...thread, id: 'top', author: { name: 'A'.repeat(100) }, anchor: { exact: 'Moved up', startLine: 15, endLine: 15 } })
  changeDocument(longText)
  for (let i = 0; i < 60 && !q('[data-thread-card="bottom"]'); i++) await wait()
  check(q('[data-thread-card]').dataset.threadCard === 'top', 'Relocated document order')
  check(q('[data-thread-card="bottom"]').dataset.line === '183' && threads[0].anchor.startLine === 1,
    'Show current lines without changing stored anchors')
  check(q('[data-thread-card="missing"] .drift-label') && !q('[data-thread-card="missing"] button.quote-box'),
    'Do not link a missing quote to unrelated text')
  check(q('.thread-card').scrollWidth <= q('.thread-card').clientWidth, 'Long author stays within card')
  if (!compact) {
    check(Math.abs(rect('mark[data-thread-id="bottom"]').top - rect('[data-thread-card="bottom"]').top) < 1,
      'A relocated quote below the fold still aligns')
  }
  q('#btn-filters').click()
  type(q('#search-input'), 'ending')
  check(document.activeElement === q('#search-input'), 'Filter retains keyboard focus')
  check(q('#btn-toggle-drawer').textContent === '1/3', 'Filter count')
  check(rect('[data-thread-card="bottom"]').top < innerHeight, 'Distant match visible')
  q('#btn-reset').click()
  checkCardGaps()
}

const folder = mkdtempSync(join(tmpdir(), 'review-notes-browser-'))
try {
  const source = readFileSync(new URL('../editor/index.html', import.meta.url), 'utf8')
  const style = readFileSync(new URL('../editor/style.css', import.meta.url), 'utf8')
  const entry = moduleUrl(new URL('../editor/main.ts', import.meta.url))
  const html = (compact) => source
    .replace(/<link rel="stylesheet"[^>]+>/, () => '<style>' + style + '</style>')
    .replace(/<script type="module"[^>]+><\/script>/, () => `<script type="module">
      try {
        await (${exercise.toString()})('${entry}', ${compact})
        document.body.textContent = 'EDITOR_TEST_OK'
      } catch (err) {
        document.body.textContent = 'EDITOR_TEST_FAILED ' + err.message
      }
    </script>`)
  const page = join(folder, 'index.html')
  for (const width of [1040, 490]) {
    writeFileSync(page, html(width < 660))
    const output = execFileSync(chrome, [
      '--headless', '--disable-background-networking', '--disable-extensions', '--no-first-run',
      '--force-prefers-reduced-motion',
      '--window-size=' + width + ',800', '--user-data-dir=' + join(folder, 'profile-' + width),
      '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(page).href
    ], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] })
    if (!output.includes('<body>EDITOR_TEST_OK</body>')) {
      throw new Error(width + 'px ' + (output.match(/<body>EDITOR_TEST_FAILED [^<]*/)?.[0] ?? 'Editor test did not complete'))
    }
    console.log('Editor DOM tests passed at ' + width + 'px')
  }
} finally {
  rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
}
