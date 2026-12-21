import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import plugin from '../src/claude_note/opencode_plugin_v2.mjs';

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'claude-note-opencode-v2-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const executable = join(root, 'fake-memory.mjs'), log = join(root, 'calls');
  writeFileSync(executable, `#!/usr/bin/env node
import fs from 'node:fs';
let raw=''; for await(const chunk of process.stdin) raw+=chunk;
fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({args:process.argv.slice(2),payload:JSON.parse(raw)})+'\\n');
console.log(JSON.stringify({hookSpecificOutput:{additionalContext:'synthetic '+(process.argv[3]||'capture')}}));
`, {mode: 0o700});
  process.env.CLAUDE_NOTE_COMMAND = executable;
  t.after(() => delete process.env.CLAUDE_NOTE_COMMAND);
  const hooks = {}, register = domain => async (name, fn) => { hooks[domain + '.' + name] = fn; };
  const state = {messages: [{id: 'm1', type: 'user', text: 'Keep the cache', time: {created: 1}}]};
  const cleanup = await plugin.setup({
    location: {directory: root},
    shell: {hook: register('shell')},
    tool: {hook: register('tool')},
    session: {hook: register('session'), context: async () => state.messages,
      get: async () => ({id: 'ses_1', location: {directory: root}})},
    event: {subscribe: () => ({[Symbol.asyncIterator]: () => ({next: () => new Promise(() => {}), return: async () => ({done: true})})})},
  });
  t.after(cleanup);
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  return {hooks, state, calls, cleanup};
}

test('recall runs once per user message and enters the system context', async t => {
  const {hooks, calls} = await fixture(t);
  const first = {sessionID: 'ses_1', agent: 'build', system: []};
  await hooks['session.context'](first);
  await hooks['session.context']({sessionID: 'ses_1', agent: 'build', system: []});
  assert.equal(calls().length, 1);
  assert.equal(calls()[0].payload.prompt, 'Keep the cache');
  assert.deepEqual(first.system.at(-1), {type: 'text', text: 'synthetic recall'});
});

test('excluded agents get no memory', async t => {
  const {hooks} = await fixture(t);
  const event = {sessionID: 'ses_1', agent: 'glm-worker', system: []};
  await hooks['session.context'](event);
  assert.deepEqual(event.system, []);
});

test('only failed shell commands receive sentinel advice', async t => {
  const {hooks, calls} = await fixture(t);
  const run = exit => ({tool: 'shell', status: 'completed', sessionID: 'ses_1', input: {command: 'x'},
    result: {content: [{type: 'text', text: 'out'}], metadata: {exit}}});
  const failed = run(3), passed = run(0);
  await hooks['tool.execute.after'](failed);
  await hooks['tool.execute.after'](passed);
  assert.match(failed.result.content.at(-1).text, /synthetic sentinel/);
  assert.equal(passed.result.content.length, 1);
  assert.equal(calls().length, 1);
});

test('capture keeps messages that compaction removed from context', async t => {
  const {hooks, state, calls} = await fixture(t);
  await hooks['session.compaction']({sessionID: 'ses_1', system: []});
  state.messages = [{id: 'm2', type: 'assistant', time: {created: 2}, content: [{type: 'text', text: 'done'}]}];
  await hooks['session.compaction']({sessionID: 'ses_1', system: []});
  assert.deepEqual(calls().at(-1).payload.messages.map(row => row.info.id), ['m1', 'm2']);
});
