'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const loadTs = require('./load-ts.cjs');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const css = read('src/renderer/src/design/tokens.css').replace(/\/\*[\s\S]*?\*\//g, '');
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({
  selector: selector.trim(),
  vars: Object.fromEntries([...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, k, v]) => [k, v.trim()]))
}));
const OURS = ['--cth-font-display-localized', '--cth-display-min', '--cth-display-lh-min', '--cth-display-heading-weight'];
const localized = rules.filter((r) => r.selector !== ':root' && OURS.some((k) => k in r.vars));
const langsOf = (r) => [...r.selector.matchAll(/:lang\(([^)]+)\)/g)].map((m) => m[1]);
const forLang = (lang) => Object.assign({}, rules.find((r) => r.selector === ':root').vars,
  ...localized.filter((r) => langsOf(r).includes(lang)).map((r) => r.vars));

/** Type properties set after a displayText() or displayHeading() spread, which would undo it. */
function overrides(src) {
  const found = [];
  const file = ts.createSourceFile('x.tsx', src, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const any = (node, test) => test(node) || !!ts.forEachChild(node, (n) => any(n, test));
  const isHelper = (n) => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && /^display(Text|Heading)$/.test(n.expression.text);
  const setsType = (n) => (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) && ['fontSize', 'lineHeight', 'fontFamily', 'font'].includes(n.name.text);
  (function walk(node) {
    if (ts.isObjectLiteralExpression(node)) {
      const at = node.properties.findIndex((p) => ts.isSpreadAssignment(p) && any(p, isHelper));
      if (at >= 0) found.push(...node.properties.slice(at + 1).filter((p) => any(p, setsType)).map((p) => p.getText(file)));
    }
    ts.forEachChild(node, walk);
  })(file);
  return found;
}

// Windows, macOS, Linux.
const FACES = {
  'zh-TW': ['Microsoft JhengHei', 'PingFang TC', 'Noto Sans CJK TC'],
  'zh-CN': ['Microsoft YaHei', 'PingFang SC', 'Noto Sans CJK SC'],
  ja: ['Yu Gothic UI', 'Hiragino Sans', 'Noto Sans CJK JP'],
  tr: [],
  ko: ['Malgun Gothic', 'Apple SD Gothic Neo', 'Noto Sans CJK KR'],
  ar: ['Segoe UI', 'Geeza Pro', 'Noto Sans Arabic']
};

test('without a language rule, display text is exactly the display face at its own size', () => {
  const base = forLang('en');
  assert.equal(base['--cth-font-display-localized'], 'var(--cth-font-display)');
  assert.equal(base['--cth-display-min'], '0px');
  assert.equal(base['--cth-display-lh-min'], '0px');
  assert.equal(base['--cth-display-heading-weight'], '400');
});

test('only the languages the display face cannot fully draw have a rule', () => {
  assert.deepEqual([...new Set(localized.flatMap(langsOf))].sort(), Object.keys(FACES).sort());
});

test('each of them reads in Inter plus a face for its own letters, at 11/16 or more', () => {
  for (const [lang, faces] of Object.entries(FACES)) {
    const v = forLang(lang);
    const stack = v['--cth-font-display-localized'];
    assert.match(stack.replace(/^var\(--cth-font-ui\)$/, v['--cth-font-ui']), /^"Inter", /, `${lang}: Inter draws the Latin, digits and spaces`);
    assert.doesNotMatch(stack, /Press Start 2P/, `${lang}: its spaces are the bug`);
    for (const face of faces) assert.ok(stack.includes(`"${face}"`), `${lang}: no ${face}`);
    assert.match(stack, /(^|, )var\(--cth-font-ui\)$/, `${lang}: must end in the UI stack`);
    assert.equal(v['--cth-display-min'], '11px', lang);
    assert.equal(v['--cth-display-lh-min'], '16px', lang);
    assert.equal(v['--cth-display-heading-weight'], '700', `${lang}: headings must still stand out`);
  }
});

test('Japanese punctuation keeps its own width', () => {
  assert.match(css, /:root:where\(:lang\(ja\)\) \{\s*text-spacing-trim: space-all;/);
});

test('Japanese body and mono text reaches a Japanese face before any Chinese one', () => {
  const base = forLang('en');
  const ja = forLang('ja');
  const names = (stack) => stack.split(',').map((f) => f.trim().replace(/"/g, ''));
  const chinese = ['system-ui', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans Mono CJK SC', 'Noto Sans CJK SC'];
  for (const [key, faces] of [
    ['--cth-font-ui', ['Yu Gothic UI', 'Hiragino Sans', 'Noto Sans CJK JP']],
    ['--cth-font-mono', ['Yu Gothic', 'Hiragino Sans', 'Noto Sans Mono CJK JP', 'Noto Sans CJK JP']]
  ]) {
    const stack = names(ja[key]);
    const firstChinese = Math.min(...chinese.map((f) => stack.indexOf(f)).filter((i) => i >= 0));
    for (const f of faces) {
      assert.ok(stack.includes(f), `${key}: no ${f}`);
      assert.ok(stack.indexOf(f) < firstChinese, `${key}: ${f} comes after a Chinese face`);
    }
    const shared = names(base[key]).filter((f) => !/Malgun|Apple SD Gothic|\bKR$/.test(f));
    assert.deepEqual(stack.filter((f) => !faces.includes(f) && !/Malgun|Apple SD Gothic|\bKR$/.test(f)), shared, key);
  }
});

test('a :root[data-...] block can override the language rules', () => {
  assert.ok(localized.length, 'no language rules found');
  for (const r of localized) {
    assert.match(r.selector, /^:root:where\((:lang\([\w-]+\)(, )?)+\)$/, r.selector);
    assert.ok(!('--cth-font-display' in r.vars), 'text that has not moved to displayText() must not change');
  }
});

test('the check below sees type set after a helper, and only there', () => {
  for (const bad of ['...displayText(8), fontSize: 7', "...displayText(8), 'fontSize': 7", '...displayText(8), fontSize: on ? 7 : 8',
    '...displayText(8), ...(on ? { fontSize: 7 } : {})', '...(on ? displayText(8) : displayHeading(8)), lineHeight: 1']) {
    assert.equal(overrides(`const s = { ${bad} };`).length, 1, bad);
  }
  for (const good of ['...displayText(8), color: x, fontWeight: 400', 'lineHeight: 1.5, ...displayText(8)', 'fontSize: 7']) {
    assert.deepEqual(overrides(`const s = { ${good} };`), [], good);
  }
});

test('displayText carries face, size and line height together', () => {
  const { displayText } = loadTs('src/renderer/src/design/displayText.ts');
  assert.deepEqual(displayText(8, 12), {
    fontFamily: 'var(--cth-font-display-localized)',
    fontSize: 'max(8px, var(--cth-display-min))',
    lineHeight: 'max(12px, var(--cth-display-lh-min))'
  });
  const fromTokens = displayText('var(--cth-text-display-sm)', 'var(--cth-lh-display-sm)');
  assert.equal(fromTokens.fontSize, 'max(var(--cth-text-display-sm), var(--cth-display-min))');
  assert.equal(fromTokens.lineHeight, 'max(var(--cth-lh-display-sm), var(--cth-display-lh-min))');

  assert.ok(!('lineHeight' in displayText(8)), 'without a line, the text keeps its parent\'s');
});

test('displayHeading is displayText with the heading weight of the language', () => {
  const { displayText, displayHeading } = loadTs('src/renderer/src/design/displayText.ts');
  assert.deepEqual(displayHeading(8, 12), { ...displayText(8, 12), fontWeight: 'var(--cth-display-heading-weight)' });
});

test('the command center, triggers, banners, toasts and the editor set display text through displayText only', () => {
  const C = 'components';
  const files = ['App', 'ide/MarkdownReview', 'ide/NewFileDialog', 'realtime/CompletionToast', 'realtime/CostHud',
    ...['SchedulesSection', 'TriggerHistoryTab', 'ui'].map((n) => `${C}/triggers/${n}`),
    ...['AskChoices', 'AskMeTab', 'BlockedBanner', 'CodeEditor', 'CodexFolderCard', 'CommandCenterPanel', 'DegradedToast',
      'ErrorBoundary', 'GitTab', 'HistoryView', 'IntegrityBanner', 'MemoryPanel', 'MessageQueueComposer', 'RecentText',
      'SkillsTab', 'SleepOverlay', 'ThreadsPanel', 'UpdateToast'].map((n) => `${C}/${n}`)];
  for (const n of files) {
    const src = read(`src/renderer/src/${n}.tsx`);
    assert.doesNotMatch(src, /var\(--cth-font-display\)/, `${n} names the display face itself`);
    assert.deepEqual(overrides(src), [], `${n} sets type beside the helper`);
  }
});

test('the Settings window sets display text through displayText only', () => {
  const C = 'src/renderer/src/components';
  const inDir = (d) => fs.readdirSync(path.join(root, d)).filter((f) => /\.tsx?$/.test(f)).map((f) => `${d}/${f}`);
  const files = [
    ...inDir(`${C}/settings`), ...inDir(`${C}/integrations`),
    ...['SettingsModal', 'UpdatesSection', 'AiEnginesSettings', 'CodexFoldersSection', 'McpDefaultsSettings',
      'AgentMcpGrants', 'SetupPanel', 'ResponseStyleSection', 'WorktreesPanel'].map((n) => `${C}/${n}.tsx`),
    'src/renderer/src/realtime/DevicePicker.tsx'
  ];
  for (const f of files) {
    assert.doesNotMatch(read(f), /var\(--cth-font-display\)/, `${f} names the display face itself`);
    assert.deepEqual(overrides(read(f)), [], `${f} sets type beside the helper`);
  }
});

test('onboarding, the task board, the dialogs and the panel title bar set display text through displayText only', () => {
  for (const n of ['PixelPanel', 'OnboardingWizard', 'TasksKanban', 'AddAgentModal', 'EditAgentModal', 'HivePicker', 'NewFloorPicker', 'QuitWarningModal']) {
    const src = read(`src/renderer/src/components/${n}.tsx`);
    assert.doesNotMatch(src, /var\(--cth-font-display\)/, `${n} names the display face itself`);
    assert.deepEqual(overrides(src), [], `${n} sets type beside the helper`);
  }
});

test('the Settings nav scrolls when its rows are taller than the dialog', () => {
  const kit = read('src/renderer/src/components/settings/classicChrome.ts');
  const nav = kit.slice(kit.indexOf('  navColumn: {'), kit.indexOf('  navRow:', kit.indexOf('  navColumn: {')));
  assert.match(nav, /overflowY: 'auto'/);
});

test('the main view sets display text through displayText only', () => {
  const C = 'src/renderer/src/components';
  for (const n of ['AgentCard', 'AgentStrip', 'AgentNameEditor', 'AgentDetailPanel', 'SidebarTabs', 'FullscreenTerminal']) {
    // Brand text keeps the pixel face.
    const src = read(`${C}/${n}.tsx`).replace(/<span style=\{\{[^}]*\}\}>MUNDER DIFFLIN · FOCUS MODE</, '');
    assert.doesNotMatch(src, /var\(--cth-font-display\)/, `${n} names the display face itself`);
    assert.doesNotMatch(src, /display(Text|Heading)\([^,()]+, [0-2](\.\d+)?\)/, `${n} passes a unitless line height`);
    assert.deepEqual(overrides(src), [], `${n} sets type beside the helper`);
  }
});

test('the boxes around an agent name grow with its line height', () => {
  const line = "max(14px, var(--cth-display-lh-min))";
  assert.ok(read('src/renderer/src/components/AgentCard.tsx').includes(`height: '${line}'`));
  assert.ok(read('src/renderer/src/components/AgentDetailPanel.tsx').includes(`lineHeight: '${line}'`));
});

test('the sidebar tabs scroll, and show the open one, when their words are wider than the panel', () => {
  const src = read('src/renderer/src/components/SidebarTabs.tsx');
  assert.match(src, /overflowX: 'auto'/);
  assert.match(src, /whiteSpace: 'nowrap'/, 'Korean, Japanese and Chinese words would break in two');
  assert.match(src, /aria-current=\{active \? 'true' : undefined\}/);
  assert.match(src, /keepInView\(rowRef\.current, '\[aria-current\]'\) : undefined\), \[current\]\)/);
});

test('a row scrolls just far enough to show an item, in either direction', () => {
  const { scrollToShow } = loadTs('src/renderer/src/components/keepInView.ts');
  const row = { left: 100, right: 420 };
  for (const [left, right, by] of [[120, 200, 0], [100, 420, 0], [400, 530, 110], [40, 130, -60]]) {
    assert.equal(scrollToShow(row, { left, right }), by);
    assert.equal(scrollToShow(row, { left: left - by, right: right - by }), 0, 'once it is there, it stays');
  }
  // Wider than the row.
  assert.equal(scrollToShow(row, { left: 100, right: 500 }), 0);
  assert.equal(scrollToShow(row, { left: 20, right: 420 }), 0);
});

test('the open tab stays in view when the row or the words change size', (t) => {
  const { keepInView } = loadTs('src/renderer/src/components/keepInView.ts');
  let width = 600, x = 0, resized;
  const watched = new Set();
  const before = globalThis.ResizeObserver;
  t.after(() => { globalThis.ResizeObserver = before; });
  globalThis.ResizeObserver = class {
    constructor(cb) { resized = cb; }
    observe(el) { watched.add(el); }
    disconnect() { watched.clear(); }
  };
  const tabs = [0, 1, 2, 3, 4].map((i) => ({ getBoundingClientRect: () => ({ left: i * 106 - x, right: (i + 1) * 106 - x }) }));
  const row = {
    children: tabs,
    querySelector: (s) => (s === '.open' ? tabs[4] : null),
    getBoundingClientRect: () => ({ left: 0, right: width }),
    scrollBy: ({ left }) => { x += left; }
  };
  const stop = keepInView(row, '.open');
  assert.equal(x, 0, 'it all fits');
  assert.deepEqual([...watched], [row, ...tabs]);
  width = 320; resized();
  assert.equal(x, 210, 'the panel was narrowed');
  resized();
  assert.equal(x, 210);
  stop();
  assert.equal(watched.size, 0);
  x = 0; width = 320; keepInView(row, '.open');
  assert.equal(x, 210, 'and at once, when another tab is opened');
});
