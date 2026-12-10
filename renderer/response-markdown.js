const MarkdownIt = require('markdown-it');
const texmath = require('markdown-it-texmath');
const katex = require('katex');

// texmath's stock `brackets` set only treats \[...\] as math when it opens a
// block, and then drops any text after \] on that line. OpenAI models usually
// write \[ mid-paragraph or right after a text line, where markdown-it's
// escape rule strips the backslashes (\, becomes ,). This set keeps texmath's
// \(...\) rule, matches \[...\] inline as display math anywhere (before
// 'escape', after code spans have had their chance), and only takes the block
// form when \] (plus an optional equation number) ends the line.
texmath.rules.clarityBrackets = {
  inline: [
    { ...texmath.rules.brackets.inline[0], rex: /\\\(((?:(?!\\\))[^`])+?)\\\)/gy },
    {
      name: 'math_inline_bracket_display',
      // Stop at the first \]; never reach across a backtick into a code span.
      rex: /\\\[((?:(?!\\\])[^`])+?)\\\]/gy,
      tmpl: '$1',
      tag: '\\[',
      displayMode: true,
      // Not right after a letter/digit, so prose like arr\[i\] stays text.
      pre: (str, _outerSpace, beg) => beg === 0 || !/[A-Za-z0-9]/.test(str[beg - 1])
    }
  ],
  block: [
    {
      name: 'math_block_eqno',
      rex: /\\\[((?:(?!\\\]|\\\[|^[ \t]*(?:`{3}|~{3}))[\s\S])+?)\\\]\s*?\(([^)$\r\n]+?)\)[ \t]*$/gmy,
      tmpl: '<section class="eqno"><eqn>$1</eqn><span>($2)</span></section>',
      tag: '\\['
    },
    {
      name: 'math_block',
      rex: /\\\[((?:(?!\\\]|^[ \t]*(?:`{3}|~{3}))[\s\S])+?)\\\][ \t]*$/gmy,
      tmpl: '<section><eqn>$1</eqn></section>',
      tag: '\\['
    }
  ]
};

// A dollar block must end on its closing line. Otherwise the inline rule
// consumes just the equation and leaves the rest of the paragraph intact.
texmath.rules.clarityDollars = {
  inline: texmath.rules.dollars.inline,
  block: [
    { ...texmath.rules.dollars.block[0],
      rex: /\$\$((?:(?!\$\$|^[ \t]*(?:`{3}|~{3}))[\s\S])+?)\$\$[ \t]*\(([^)$\r\n]+?)\)[ \t]*$/gmy },
    { ...texmath.rules.dollars.block[1],
      rex: /\$\$((?:(?!\$\$|^[ \t]*(?:`{3}|~{3}))[\s\S])+?)\$\$[ \t]*$/gmy }
  ]
};

function createParser() {
  // Fresh macros per response: model output must not redefine later responses.
  const options = { trust: false, throwOnError: false, strict: 'ignore', maxExpand: 1000, maxSize: 20, macros: {} };
  const md = new MarkdownIt({ html: false, breaks: true, linkify: false })
    .use(texmath, { engine: katex, delimiters: ['clarityDollars', 'clarityBrackets', 'beg_end'], katexOptions: options });
  // Images from model text are not fetched; explicit screen capture is separate.
  md.disable('image');
  const fence = md.renderer.rules.fence;
  md.renderer.rules.fence = (tokens, index, ...args) => {
    const token = tokens[index];
    if (/^(math|latex|tex)$/i.test(token.info.trim())) {
      return '<div class="math-block">' + katex.renderToString(token.content, { ...options, displayMode: true }) + '</div>';
    }
    return fence(tokens, index, ...args);
  };
  md.renderer.rules.math_inline_double = (tokens, index) =>
    katex.renderToString(tokens[index].content, { ...options, displayMode: true });
  return { md, options };
}

// Markdown splits paragraphs before running inline math rules. Normalize blank
// lines only inside complete display formulas, and withhold incomplete formulas
// only during a stream. Use Markdown's block parser to locate literal code.
function prepareMath(md, text, streaming) {
  if (!text.includes('\\[') && !text.includes('$$')) return text;
  const offsets = [0];
  for (const newline of text.matchAll(/\n/g)) offsets.push(newline.index + 1);
  offsets.push(text.length);
  const blocks = [];
  md.block.parse(text, md, {}, blocks);
  const fences = blocks.filter(t => t.type === 'fence').map(t => offsets[t.map[0]]);
  let fenceIndex = 0;
  const code = blocks.filter(t => t.type === 'fence' || t.type === 'code_block')
    .map(t => [offsets[t.map[0]], offsets[t.map[1]]]);
  const markers = /`+|\\[\s\S]|\$\$/g;
  let codeIndex = 0;
  let copied = 0;
  let result = '';
  let marker;
  while ((marker = markers.exec(text))) {
    const start = marker.index;
    while (codeIndex < code.length && code[codeIndex][1] <= start) codeIndex++;
    const boundary = code[codeIndex]?.[0] ?? text.length;
    if (start >= boundary) {
      markers.lastIndex = code[codeIndex][1];
      continue;
    }
    const token = marker[0];
    if (token[0] === '`') {
      const runs = /`+|\n[ \t]*\n/g;
      runs.lastIndex = markers.lastIndex;
      let run;
      while ((run = runs.exec(text)) && run.index < boundary && run[0][0] !== '\n') {
        if (run[0] === token) { markers.lastIndex = runs.lastIndex; break; }
      }
      continue;
    }
    if (token !== '$$' && token !== '\\[') continue;
    if (token === '\\[' && /[\da-z]/i.test(text[start - 1] || '')) continue;
    while (fenceIndex < fences.length && fences[fenceIndex] <= start) fenceIndex++;
    const nextFence = fences[fenceIndex] ?? text.length;
    const endToken = token === '$$' ? '$$' : '\\]';
    const end = text.indexOf(endToken, markers.lastIndex);
    const nextTick = text.indexOf('`', markers.lastIndex);
    if (end < 0 || end >= nextFence || (nextTick >= 0 && nextTick < end)) {
      if (streaming && nextFence === text.length && nextTick < 0) return result + text.slice(copied, start);
      continue;
    }
    const after = end + endToken.length;
    result += text.slice(copied, start) + text.slice(start, after).replace(/\n(?:[ \t]*\n)+/g, '\n');
    copied = markers.lastIndex = after;
  }
  return result + text.slice(copied);
}

function renderMarkdown(text, { streaming = false } = {}) {
  const { md } = createParser();
  return md.render(prepareMath(md, String(text || '').replace(/\r\n?/g, '\n'), streaming));
}

// Parse the full Markdown document so late reference definitions, loose lists
// and tables can still change earlier blocks. Reuse the unchanged top-level DOM
// prefix. KaTeX macros at the retained boundary belong only to this response.
function createStreamingRenderer() {
  let previous = [];
  return function update(text) {
    const { md, options } = createParser();
    const env = {};
    const tokens = md.parse(prepareMath(md, text.replace(/\r\n?/g, '\n'), true), env);
    const groups = [];
    for (const token of tokens) {
      if (token.level === 0 && token.nesting !== -1) groups.push([]);
      groups[groups.length - 1].push(token);
    }
    let keep = 0;
    const next = [];
    const html = [];
    for (const group of groups) {
      const key = JSON.stringify(group);
      const old = previous[next.length];
      if (next.length === keep && old?.key === key) {
        next.push(old);
        keep++;
        continue;
      }
      if (next.length === keep && keep) Object.assign(options.macros, previous[keep - 1].macros);
      html.push(md.renderer.render(group, md.options, env));
      next.push({ key, macros: { ...options.macros } });
    }
    previous = next;
    return { keep, html };
  };
}
module.exports = { renderMarkdown, createStreamingRenderer };
