import { parse } from 'micromark'
import { SKIP, visit } from 'unist-util-visit'

const URL_BOUNDARIES = '`"（）、，。：；！？《》【】「」『』“”‘’〈〉〔〕〖〗'
const boundaryCodes = new Set(Array.from(URL_BOUNDARIES, char => char.charCodeAt(0)))
const boundedUrl = new RegExp('(?<![^\\p{P}\\p{S}\\s])(?:https?://|www\\.)[^\\s' + URL_BOUNDARIES + ']*(?=[' + URL_BOUNDARIES + '])', 'giu')
const urlConstructNames = new Set(['protocolAutolink', 'wwwAutolink'])
const urlCodes = [72, 104, 87, 119] // H, h, W, w

// Give only GFM's URL states a whitespace view of each boundary. Their lookahead
// checks then discard ASCII trailing punctuation as usual. The Markdown cursor,
// token offsets and the next construct still see the original input.
const boundedPartials = new WeakMap()

function boundedPartial(construct) {
  let bounded = boundedPartials.get(construct)
  if (bounded) return bounded

  bounded = {
    ...construct,
    tokenize(effects, ok, nok) {
      let originalCode
      let state
      let handedOff = false

      function run(code) {
        originalCode = code
        handedOff = false
        state = state(boundaryCodes.has(code) ? 32 : code)
        return handedOff ? state : run
      }

      // Checks and attempts hand control back with micromark's real cursor.
      const handOff = next => () => {
        handedOff = true
        return next(originalCode)
      }
      const resume = next => code => {
        state = next
        return run(code)
      }
      const nested = method => (child, yes, no) =>
        handOff(effects[method](boundedPartial(child), resume(yes), resume(no)))

      state = construct.tokenize.call(this, {
        ...effects,
        attempt: nested('attempt'),
        check: nested('check'),
      }, handOff(ok), handOff(nok))
      return run
    },
  }
  boundedPartials.set(construct, bounded)
  return bounded
}

function withUrlBoundaries(construct) {
  return {
    ...construct,
    tokenize(effects, ok, nok) {
      const nested = method => (child, yes, no) => effects[method](boundedPartial(child), yes, no)
      return construct.tokenize.call(this, {
        ...effects,
        attempt: nested('attempt'),
        check: nested('check'),
      }, ok, nok)
    },
  }
}

function withBoundedFallback(extension, urlSyntax) {
  if (!extension.enter?.literalAutolink) return extension
  return {
    ...extension,
    transforms: extension.transforms.map(transform => tree => {
      // Character references and escapes can reveal a URL only after tokenization.
      // Resolve boundary-sensitive URLs in decoded text before the GFM fallback.
      // Reuse the URL tokenizer so its ASCII trail rules apply here too.
      visit(tree, (node, index, parent) => {
        if (node.type === 'link' || node.type === 'linkReference') return SKIP
        if (node.type !== 'text') return

        const pieces = []
        let start = 0
        for (const match of node.value.matchAll(boundedUrl)) {
          const events = parse({ extensions: [urlSyntax] }).text().write([match[0], null])
          const event = events.find(([phase, token]) => phase === 'exit' && token.type === 'literalAutolink')
          if (!event || event[1].start.offset !== 0) {
            const end = match.index + match[0].length
            pieces.push({ type: 'text', value: node.value.slice(start, end) })
            start = end
            continue
          }
          const value = match[0].slice(0, event[1].end.offset)
          if (start < match.index) pieces.push({ type: 'text', value: node.value.slice(start, match.index) })
          pieces.push({
            type: 'link',
            title: null,
            url: /^www\./i.test(value) ? 'http://' + value : value,
            children: [{ type: 'text', value }],
          })
          start = match.index + value.length
        }
        if (pieces.length === 0) return

        pieces.push({ type: 'text', value: node.value.slice(start) })
        parent.children.splice(index, 1, ...pieces)
        return index + pieces.length
      })
      return transform(tree)
    }),
  }
}

export function remarkCjkAutolink() {
  // This plugin runs immediately after remarkGfm. Replace its registered copies
  // so no unbounded URL construct remains available as a fallback.
  const data = this.data()
  const syntax = data.micromarkExtensions.at(-1)
  const text = { ...syntax.text }
  const urlText = {}
  for (const code of urlCodes) {
    text[code] = text[code].map(construct => {
      if (!urlConstructNames.has(construct.name)) return construct
      return urlText[code] = withUrlBoundaries(construct)
    })
  }
  data.micromarkExtensions[data.micromarkExtensions.length - 1] = { ...syntax, text }

  const ast = data.fromMarkdownExtensions.at(-1)
  data.fromMarkdownExtensions[data.fromMarkdownExtensions.length - 1] =
    ast.map(extension => withBoundedFallback(extension, { text: urlText }))
}
