/**
 * Land a reader on their card's passage: find the text in the rendered article and scroll
 * it to the middle of the screen. A semantic answer is also highlighted; a lexical
 * snippet isn't. Falls back to the passage's section heading when the text can't be
 * matched.
 */

export const ANSWER_MARK_CLASS = 'semantic-search-answer'

/** Blocks searched for the answer, in order: prose first, then lists, then tables. */
const BLOCK_GROUPS = ['p', 'li, dd, blockquote, figcaption', 'td, th']

/** Text the search index never saw: footnote markers, edit links, inline styles. */
const SKIP_SELECTOR =
  'sup.reference, .mw-ref, .mw-editsection, .pcs-edit-section-link-container, style, script'

/**
 * The article may live in another document (the app view's frame), out of reach of
 * this app's CSS, so the highlight brings its own style. Same yellow as v2's cards.
 */
const ANSWER_STYLE = `
.${ANSWER_MARK_CLASS} {
  border-radius: 2px;
  background-color: #fdf2d5;
  color: inherit;
  box-decoration-break: clone;
  -webkit-box-decoration-break: clone;
}
.pcs-theme-dark .${ANSWER_MARK_CLASS},
.pcs-theme-black .${ANSWER_MARK_CLASS} {
  background-color: #4a3e1d;
}
`

function injectAnswerStyle(doc: Document): void {
  if (doc.getElementById(`${ANSWER_MARK_CLASS}-style`)) return
  const style = doc.createElement('style')
  style.id = `${ANSWER_MARK_CLASS}-style`
  style.textContent = ANSWER_STYLE
  doc.head.appendChild(style)
}

interface IndexedText {
  /**
   * Lowercased text with all whitespace dropped: snippets space things differently
   * from the article (e.g. "short- wavelength" for "short-wavelength").
   */
  text: string
  /** For each character of `text`, where it came from in the DOM. */
  positions: Array<{ node: Text; offset: number }>
}

function compact(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/g, '')
}

function normalize(value: string): string {
  return value.toLocaleLowerCase().replace(/\s+/g, ' ').trim()
}

function indexText(element: Element): IndexedText {
  const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest(SKIP_SELECTOR) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  })

  let text = ''
  const positions: IndexedText['positions'] = []

  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    for (let offset = 0; offset < node.data.length; offset++) {
      const char = node.data[offset]
      if (/\s/.test(char)) continue
      for (const lower of char.toLocaleLowerCase()) {
        text += lower
        positions.push({ node, offset })
      }
    }
  }

  return { text, positions }
}

/** Wrap characters `start`–`end` of `indexed` in marks, one per text node they span. */
function markRange(indexed: IndexedText, start: number, end: number): HTMLElement[] {
  const spans = new Map<Text, { from: number; to: number }>()
  for (const { node, offset } of indexed.positions.slice(start, end)) {
    const span = spans.get(node)
    if (span) span.to = offset + 1
    else spans.set(node, { from: offset, to: offset + 1 })
  }

  const entries = [...spans]
  return entries.map(([node, { from, to }], i) => {
    // Whitespace at a link edge belongs to the answer: keep the highlight unbroken.
    if (i > 0 && !node.data.slice(0, from).trim()) from = 0
    if (i < entries.length - 1 && !node.data.slice(to).trim()) to = node.data.length
    const middle = node.splitText(from)
    middle.splitText(to - from)
    const mark = node.ownerDocument.createElement('mark')
    mark.className = ANSWER_MARK_CLASS
    middle.replaceWith(mark)
    mark.appendChild(middle)
    return mark
  })
}

/**
 * The full answer, then fallbacks, since snippets and article text can drift apart: the
 * text after a leading sentence fragment (a lexical snippet can start with the end of the
 * previous paragraph, e.g. "stones. In sufficient amounts…"), then each half.
 */
function needles(answer: string): string[] {
  const normalized = normalize(answer)
  const words = normalized.split(' ')
  const full = compact(answer)
  if (words.length < 8) return [full]
  const fragmentEnd = normalized.search(/[.!?]\s/)
  const afterFragment =
    fragmentEnd !== -1 && fragmentEnd < normalized.length / 3
      ? compact(normalized.slice(fragmentEnd + 2))
      : ''
  const middle = Math.ceil(words.length / 2)
  const firstHalf = compact(words.slice(0, middle).join(''))
  const secondHalf = compact(words.slice(middle).join(''))
  return [full, afterFragment, firstHalf, secondHalf].filter(Boolean)
}

interface TextMatch {
  block: Element
  indexed: IndexedText
  start: number
  end: number
}

function findText(root: HTMLElement, text: string): TextMatch | null {
  for (const needle of needles(text)) {
    if (!needle) continue
    for (const selector of BLOCK_GROUPS) {
      for (const block of root.querySelectorAll(selector)) {
        const indexed = indexText(block)
        const start = indexed.text.indexOf(needle)
        if (start !== -1) return { block, indexed, start, end: start + needle.length }
      }
    }
  }
  return null
}

function findAnswer(root: HTMLElement, answer: string): HTMLElement[] {
  const match = findText(root, answer)
  return match ? markRange(match.indexed, match.start, match.end) : []
}

/** Where an unhighlighted passage starts: the element holding its first character. */
function passageTarget(root: HTMLElement, passage: string): HTMLElement | null {
  const match = findText(root, passage)
  if (!match) return null
  const first = match.indexed.positions[match.start]?.node.parentElement
  return (first ?? match.block) as HTMLElement
}

function findSectionHeading(root: HTMLElement, section: string): HTMLElement | null {
  const wanted = normalize(section)
  const headings = root.querySelectorAll<HTMLElement>('h2, h3, h4, h5, h6')
  return [...headings].find((heading) => normalize(heading.textContent ?? '') === wanted) ?? null
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()))
}

/** Scroll, then again a frame later once layout (highlight, lead image) has settled. */
async function scrollToTarget(target: HTMLElement, block: ScrollLogicalPosition): Promise<void> {
  await nextFrame()
  target.scrollIntoView({ block })
  await nextFrame()
  target.scrollIntoView({ block })
}

/**
 * Resolves once the article is scrolled into place (so the caller can reveal it), with
 * what it landed on: the highlighted answer, the unhighlighted passage, the section
 * heading, or nothing.
 */
export async function landOnPassage(
  root: HTMLElement,
  target: { answer?: string; passage?: string; section?: string },
): Promise<'answer' | 'passage' | 'section' | null> {
  const marks = target.answer ? findAnswer(root, target.answer) : []
  if (marks.length) {
    injectAnswerStyle(root.ownerDocument)
    await scrollToTarget(marks[0], 'center')
    return 'answer'
  }

  const passage = target.passage ? passageTarget(root, target.passage) : null
  if (passage) {
    await scrollToTarget(passage, 'center')
    return 'passage'
  }

  const heading = target.section ? findSectionHeading(root, target.section) : null
  if (heading) {
    await scrollToTarget(heading, 'start')
    return 'section'
  }

  return null
}
