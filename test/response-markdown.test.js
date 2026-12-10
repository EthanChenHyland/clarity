const test = require('node:test');
const assert = require('node:assert/strict');
const { renderMarkdown } = require('../renderer/response-markdown');
const { nextZoomFactor } = require('../src/ui-zoom');

test('renders common inline and display LaTeX including matrices', () => {
  for (const source of [String.raw`A $x^2$ B`, String.raw`A \(\frac{1}{2}\) B`, String.raw`\[\sum_{i=1}^n i\]`, '$$\nx^2\n$$', String.raw`\begin{pmatrix}1&2\\3&4\end{pmatrix}`, '```math\nx^2\n```']) {
    assert.match(renderMarkdown(source), /class="katex"/);
    assert.doesNotMatch(renderMarkdown(source), /katex-error/);
  }
});
test('renders tables and headings while preserving code and currency', () => {
  assert.match(renderMarkdown('# Heading\n\n| A | B |\n|---|---|\n| 1 | 2 |'), /<table>/);
  assert.match(renderMarkdown('# Heading'), /<h1>Heading<\/h1>/);
  assert.doesNotMatch(renderMarkdown('`$x$`\n\n```js\nconst price = "$5";\n```'), /class="katex"/);
  assert.doesNotMatch(renderMarkdown('Costs $5 and $10.'), /class="katex"/);
});
test('model HTML and unsafe math commands cannot inject active content', () => {
  const out = renderMarkdown('<script>alert(1)</script>\n\n[bad](javascript:alert(1))\n\n' + String.raw`$\href{javascript:alert(1)}{bad}$`);
  assert.doesNotMatch(out, /<script|href="javascript:/);
  assert.doesNotThrow(() => renderMarkdown(String.raw`$\frac{incomplete$`));
});
// Pull the TeX source KaTeX embedded for each rendered formula.
const texSources = html => [...html.matchAll(/<annotation encoding="application\/x-tex">([\s\S]*?)<\/annotation>/g)].map(match => match[1].trim());
test('renders \\[...\\] display math mid-paragraph, after a text line and in lists', () => {
  const cases = [
    ['Solve:\n\\[\n\\int_0^1 x^2\\,dx\n\\]', String.raw`\int_0^1 x^2\,dx`],
    ['Result: \\[ x = \\frac{1}{2} \\] so done', String.raw`x = \frac{1}{2}`],
    ['\\[\\sqrt{2}\\] is irrational', String.raw`\sqrt{2}`],
    ['1. Compute:\n   \\[\n   \\frac{a}{b}\\,c\n   \\]\n   then simplify.\n2. Next', String.raw`\frac{a}{b}\,c`],
    ['- term \\[\\sum_{i=1}^n i\\]', String.raw`\sum_{i=1}^n i`]
  ];
  for (const [source, tex] of cases) {
    const out = renderMarkdown(source);
    assert.match(out, /class="katex-display"/, source);
    assert.doesNotMatch(out, /katex-error/, source);
    assert.deepEqual(texSources(out), [tex], source);
  }
  // Prose before and after the formula survives.
  const out = renderMarkdown('Result: \\[ x = 1 \\] so done');
  assert.match(out, /^<p>Result: /);
  assert.match(out, / so done<\/p>/);
  assert.match(renderMarkdown('\\[\\sqrt{2}\\] is irrational'), /is irrational/);
});
test('block-level \\[...\\] keeps working, including equation numbers and inline $$', () => {
  assert.deepEqual(texSources(renderMarkdown('\\[\n\\frac{1}{2}\n\\]')), [String.raw`\frac{1}{2}`]);
  const eqno = renderMarkdown('\\[ E = mc^2 \\] (1)');
  assert.match(eqno, /class="eqno"/);
  assert.match(eqno, /<span>\(1\)<\/span>/);
  assert.deepEqual(texSources(renderMarkdown('Text $$x=1$$ more')), ['x=1']);
  assert.doesNotMatch(renderMarkdown('Index arr\\[i\\] here'), /class="katex"/);
});
test('\\[...\\] inside code spans and fences stays literal', () => {
  for (const source of ['Use `\\[x\\]` here', '```\n\\[x\\]\n```', '```tex\nSolve:\n\\[\\frac{1}{2}\\]\n```']) {
    const out = renderMarkdown(source);
    assert.doesNotMatch(out, /class="katex"/, source);
    assert.match(out, /\\\[/, source);
  }
});
test('unclosed \\[ while streaming does not throw or swallow following text', () => {
  for (const source of ['Stream \\[ \\frac{1}{2', 'Solve:\n\\[\n\\frac{1}{2', '\\[ x\n\nnext paragraph']) {
    let out;
    assert.doesNotThrow(() => { out = renderMarkdown(source); }, source);
    assert.doesNotMatch(out, /katex-error/, source);
  }
  assert.match(renderMarkdown('\\[ x\n\nnext paragraph'), /next paragraph/);
});
test('zoom shortcuts support plus, minus and reset with bounded scaling', () => {
  const input = key => ({ type: 'keyDown', meta: true, key });
  assert.equal(nextZoomFactor(input('+'), 1, true), 1.1);
  assert.equal(nextZoomFactor(input('='), 1, true), 1.1);
  assert.equal(nextZoomFactor(input('-'), 1, true), 0.9);
  assert.equal(nextZoomFactor(input('0'), 1.7, true), 1);
  assert.equal(nextZoomFactor(input('+'), 1.7, true), 1.7);
  assert.equal(nextZoomFactor(input('-'), 0.6, true), 0.6);
  assert.equal(nextZoomFactor({ type: 'keyDown', key: '-' }, 1, true), null);
});

test('display math keeps blank lines inside a formula in a prose paragraph', () => {
  const out = renderMarkdown('Before \\[ x +\n\ny \\] after');
  assert.deepEqual(texSources(out), ['x +\ny']);
  assert.match(out, / after<\/p>/);
});
test('inline parenthesized math spans a line break', () => {
  assert.deepEqual(texSources(renderMarkdown('Value \\(x +\ny\\).')), ['x +\ny']);
});
test('incomplete display math waits for its closing delimiter during streaming', () => {
  for (const [open, close] of [['\\[', '\\]'], ['$$', '$$']]) {
    const partial = 'Answer: ' + open + '\\frac{1}{2}';
    assert.equal(renderMarkdown(partial, { streaming: true }), '<p>Answer:</p>\n');
    assert.deepEqual(texSources(renderMarkdown(partial + close, { streaming: true })), ['\\frac{1}{2}']);
  }
});
test('inline double dollars use phrasing content and preserve following prose', () => {
  const html = renderMarkdown('Use $$x+1$$ here');
  assert.match(html, /^<p>Use <span/);
  assert.doesNotMatch(html, /<section/);
  assert.match(html, / here<\/p>/);
});
test('streaming preserves code spans, fences, and prices', () => {
  const text = 'Use `\\[ x` or ``$$ ` y``.\n\n~~~js\n\\[\n\nx\n~~~\n\nCosts $5 and $10.';
  assert.equal(renderMarkdown(text, { streaming: true }), renderMarkdown(text));
  assert.match(renderMarkdown(text), /Costs \$5 and \$10/);
  assert.deepEqual(texSources(renderMarkdown(text)), []);
});
test('stream updates retain settled blocks and match full rendering across references, lists, and macros', () => {
  const { createStreamingRenderer } = require('../renderer/response-markdown');
  for (const chunks of [
    ['First $x$.\n\nSecond $y$', ' plus $z$'],
    ['[link][id]\n\nnext', '\n\n[id]: https://example.com'],
    ['- a\n- b','\n\n- c'],
    ['Define $\\gdef\\foo{Z} x$.\n\nUse ', '$\\foo$'],
    ['Text \\[','x\n\n','y\\] end']
  ]) {
    const update = createStreamingRenderer(); let source = ''; let blocks = [];
    for (const chunk of chunks) {
      source += chunk;
      const { keep, html } = update(source);
      blocks = blocks.slice(0, keep).concat(html);
      assert.equal(blocks.join(''), renderMarkdown(source, { streaming: true }));
    }
  }
  const update = createStreamingRenderer();
  update('First $x$.\n\nSecond');
  assert.equal(update('First $x$.\n\nSecond grows').keep, 1);
  assert.match(renderMarkdown('$\\foo$'), /#cc0000|katex-error/);
});

test('display delimiters preserve trailing prose and cannot take a closing delimiter from a fence', () => {
  assert.match(renderMarkdown('$$x$$ more'), / more<\/p>/);
  for (const [open, close] of [['\\[', '\\]'], ['$$', '$$']]) {
    for (const fence of ['~~~', '```']) {
      const html = renderMarkdown(open + ' unfinished\n\n' + fence + 'js\n' + close + '\n' + fence);
      assert.deepEqual(texSources(html), []);
      assert.ok(html.includes('<code class="language-js">' + close));
    }
  }
  assert.deepEqual(texSources(renderMarkdown('Value: \\[\n  x\n\n    + y\n\\] after')).map(tex => tex.replace(/\s+/g, ' ')), ['x + y']);
});
