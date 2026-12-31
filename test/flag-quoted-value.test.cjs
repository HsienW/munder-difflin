'use strict';

/**
 * A quoted value attached to a flag (`--model="foo bar"`) used to be cut at the
 * space. The two halves reached the CLI as two arguments, and a model change
 * left the second half behind in the saved command.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const { joinCommandLine, tokenizeCommand } = loadTs('src/shared/commandLine.ts');
const { commandWithModel, modelInCommand } = loadTs('src/shared/liveModel.ts');
const { spawnedCard } = loadTs('src/shared/spawnedCard.ts');
const { buildWorkerLaunch, cloneEngine } = loadTs('src/main/workerLaunch.ts');

test('a quoted value attached to a flag stays one argument', () => {
  assert.deepEqual(tokenizeCommand('claude --flag="a b" -p'), ['claude', '--flag=a b', '-p']);
  assert.deepEqual(tokenizeCommand("claude --flag='a b' -p"), ['claude', '--flag=a b', '-p']);
  assert.deepEqual(tokenizeCommand('agy --model="Gemini 3.1 Pro (High)"'), ['agy', '--model=Gemini 3.1 Pro (High)']);
  assert.deepEqual(tokenizeCommand(`claude --flag="it's here"`), ['claude', "--flag=it's here"]);
  assert.deepEqual(tokenizeCommand('claude --dir="C:\\my dir\\"'), ['claude', '--dir=C:\\my dir\\']);
});

test('quotes attached to a flag are removed when the value has no space', () => {
  assert.deepEqual(tokenizeCommand('codex --model="foo" --x=""'), ['codex', '--model=foo', '--x=']);
});

test('a model change replaces the whole quoted value', () => {
  assert.equal(commandWithModel('codex --model="foo bar"', 'new', 'codex'), 'codex --model new');
  assert.equal(commandWithModel("codex --model='foo bar' -q", 'new', 'codex'), 'codex --model new -q');
  assert.equal(commandWithModel('codex --model="a b" -q --model="c d"', 'new', 'codex'), 'codex --model new -q');
});

test('a model change keeps another quoted flag as it was written', () => {
  assert.equal(commandWithModel('codex --title="a b" --model=old', 'new', 'codex'), 'codex --title="a b" --model new');
});

test('the model is read whole from a quoted value', () => {
  assert.equal(modelInCommand('codex --model="foo bar"', 'codex'), 'foo bar');
  assert.equal(spawnedCard({ id: 'a', command: 'codex --model="foo bar"' }).model, 'foo bar');
});

test('temps and clones get the whole value', () => {
  const temp = buildWorkerLaunch({ requestCommand: 'agy --model="foo bar"', autoMode: false });
  assert.deepEqual(temp.args, ['--model=foo bar']);
  const clone = cloneEngine({ model: 'new' }, { command: 'codex --model="foo bar" --title="a b"', provider: 'codex' });
  assert.equal(clone.command, 'codex --title="a b"');
});

test('a command joined again keeps the flag readable as a flag', () => {
  const line = joinCommandLine(tokenizeCommand('codex --model="foo bar"'));
  assert.equal(line, 'codex --model="foo bar"');
  assert.equal(commandWithModel(line, 'new', 'codex'), 'codex --model new');
  assert.equal(joinCommandLine(['C:\\my dir\\node.exe', 'a b', '-x']), '"C:\\my dir\\node.exe" "a b" -x');
});

test('a fully quoted word is still an argument, never a flag', () => {
  assert.equal(commandWithModel('codex "--model=foo bar"', 'new', 'codex'), 'codex "--model=foo bar" --model new');
  assert.equal(modelInCommand('codex "--model=foo bar"', 'codex'), undefined);
});

test('every other form splits as before', () => {
  const cases = [
    ['claude --model opus -p', ['claude', '--model', 'opus', '-p']],
    ['claude --model=opus', ['claude', '--model=opus']],
    [`a "b c" 'd e' f`, ['a', 'b c', 'd e', 'f']],
    ['C:\\x\\codex.exe --cd C:\\work\\', ['C:\\x\\codex.exe', '--cd', 'C:\\work\\']],
    ['"C:\\Program Files\\codex.exe" -q', ['C:\\Program Files\\codex.exe', '-q']],
    [`claude "" ''`, ['claude', '', '']],
    ['claude "foo bar', ['claude', '"foo', 'bar']],
    ['claude --flag="foo bar', ['claude', '--flag="foo', 'bar']],
    ["claude it's a dog's life", ['claude', "it's", 'a', "dog's", 'life']],
    ["claude --name=it's a dog's", ['claude', "--name=it's", 'a', "dog's"]],
    ['codex -c model_reasoning_effort="high"', ['codex', '-c', 'model_reasoning_effort="high"']],
    ['codex --config=a="1" -c b=["X","Y"]', ['codex', '--config=a="1"', '-c', 'b=["X","Y"]']],
    ['x --list="a","b"', ['x', '--list="a","b"']],
    ['  ', []]
  ];
  for (const [line, words] of cases) assert.deepEqual(tokenizeCommand(line), words, line);
});
