// Claude Note OpenCode integration (managed by claude-note)
// OpenCode V2 (tested with 2.6.6). No second model server or package dependency.
import {spawn} from 'node:child_process';

const COMMAND = "__CLAUDE_NOTE_COMMAND__";
const RULES = `Claude Note shared memory is available through the existing local CLI.
Before acting on past work, incidents or decisions, search with claude-note recall "two or three content words".
Automatic recall is a shortlist of leads, not verified facts. Read each source and check current applicability.
A miss does not prove nothing is known: drop a word and search again.
Save durable lessons with claude-note remember --type gotcha "what, why, the fix"; choose gotcha, pattern or decision as appropriate.
Never retry failed auth, quota or disk-full commands unchanged.
Session capture queues local evidence; synthesis follows Claude Note's configured mode and source policy.`;
const UNAVAILABLE = 'Claude Note automatic recall is unavailable. Do not infer that no prior knowledge exists; retry with the memory CLI when needed.';
const MAX_INPUT = 16 * 1024 * 1024;

function invoke(args, payload, timeout = 10000) {
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > MAX_INPUT) return Promise.reject(new Error('Memory input exceeds 16 MiB'));
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.CLAUDE_NOTE_COMMAND || COMMAND, args, {
      stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32',
    });
    const output = [];
    let bytes = 0, failure;
    const kill = signal => {
      try {
        if (process.platform === 'win32') child.kill(signal);
        else process.kill(-child.pid, signal);
      } catch {}
    };
    const timer = setTimeout(() => {
      failure = new Error('Memory command timed out');
      kill('SIGKILL');
    }, timeout);
    const collect = (chunk, stdout) => {
      bytes += chunk.length;
      if (bytes > 65536) {
        failure = new Error('Memory command output exceeds bound');
        kill('SIGKILL');
      } else if (stdout) output.push(chunk);
    };
    child.stdout.on('data', chunk => collect(chunk, true));
    child.stderr.on('data', chunk => collect(chunk, false));
    child.stdin.on('error', () => {});
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (failure || code !== 0) reject(failure || new Error('Memory command failed'));
      else {
        try {
          const text = Buffer.concat(output).toString('utf8').trim();
          resolve(text ? JSON.parse(text) : {});
        } catch { reject(new Error('Invalid memory command response')); }
      }
    });
    child.stdin.end(body);
  });
}

const context = value => {
  const text = value?.hookSpecificOutput?.additionalContext;
  return typeof text === 'string' ? text.slice(0, 16384) : '';
};
const promptText = parts => parts.filter(p => p.type === 'text' && !p.synthetic && !p.ignored)
  .map(p => p.text).join('\n\n');

// Agents that must run without claude-note: injected system text breaks the local model's prefix cache.
const OFF_AGENTS = new Set(['glm-worker']);

// V2 message -> the export shape `claude-note opencode-capture` reads.
function exportRow(message, sessionID, parentID) {
  const base = {messageID: message.id, sessionID};
  const info = {id: message.id, sessionID, role: message.type, time: message.time};
  if (message.type === 'user') return {info, parts: [{...base, type: 'text', text: message.text}]};
  if (parentID) info.parentID = parentID;
  const parts = [];
  for (const item of message.content) {
    if (item.type === 'text') parts.push({...base, type: 'text', text: item.text});
    if (item.type !== 'tool') continue;
    const state = item.state;
    const output = (state.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
    parts.push({...base, type: 'tool', callID: item.id, tool: item.name === 'shell' ? 'bash' : item.name, state: {
      status: state.status === 'streaming' ? 'pending' : state.status,
      input: typeof state.input === 'object' && state.input ? state.input : {raw: state.input},
      output, error: state.error?.message || output, metadata: state.metadata || {},
    }});
  }
  return {info, parts};
}

const remember = (map, key, value) => {
  map.delete(key);
  map.set(key, value);
  if (map.size > 128) map.delete(map.keys().next().value);
  return value;
};

async function setup(ctx) {
  if (process.env.CLAUDE_NOTE_OFF) return;
  const directory = ctx.location.directory;
  const off = new Set();
  // history: context() starts at the last compaction, so keep earlier rows here.
  const recalled = new Map(), history = new Map(), capturing = new Map();
  const report = message => console.warn('claude-note: ' + message);

  const recall = async (sessionID, prompt) => {
    if (!prompt.trim()) return '';
    try {
      return context(await invoke(['hook', 'recall'], {
        hook_event_name: 'UserPromptSubmit', session_id: sessionID, cwd: directory, prompt,
      }));
    } catch { report('Automatic recall unavailable; use claude-note recall manually.'); return UNAVAILABLE; }
  };

  const collect = async sessionID => {
    const rows = history.get(sessionID) || new Map();
    let parent = '';
    for (const message of await ctx.session.context({sessionID})) {
      if (message.type !== 'user' && message.type !== 'assistant') continue;
      if (message.type === 'user') parent = message.id;
      rows.set(message.id, exportRow(message, sessionID, message.type === 'user' ? '' : parent));
    }
    return remember(history, sessionID, rows);
  };

  const capture = sessionID => {
    // Chain, so an idle event during a compaction capture still saves the newer state.
    const pending = (capturing.get(sessionID) || Promise.resolve()).then(async () => {
      try {
        const info = await ctx.session.get({sessionID});
        // Events are server-wide: only the plugin instance of the session's directory captures.
        if (info.parentID || info.location.directory !== directory) return;
        const rows = [...(await collect(sessionID)).values()];
        await invoke(['opencode-capture'], {info: {...info, directory}, messages: rows}, 20000);
      } catch { report('Session capture failed; original session remains in OpenCode.'); }
    });
    capturing.set(sessionID, pending);
    pending.finally(() => { if (capturing.get(sessionID) === pending) capturing.delete(sessionID); });
    return pending;
  };

  const inject = (system, sessionID) => {
    system.push({type: 'text', text: RULES});
    const packet = recalled.get(sessionID)?.packet;
    if (packet) system.push({type: 'text', text: packet});
  };

  await ctx.shell.hook('create.before', event => { event.env.CLAUDE_NOTE_ASSISTANT = 'opencode'; });

  await ctx.session.hook('context', async event => {
    const {sessionID} = event;
    if (OFF_AGENTS.has(event.agent)) off.add(sessionID);
    if (off.has(sessionID)) return;
    try {
      const messages = await ctx.session.context({sessionID});
      const latest = messages.findLast(m => m.type === 'user' && m.text.trim());
      if (latest && recalled.get(sessionID)?.id !== latest.id) {
        remember(recalled, sessionID, {id: latest.id, packet: await recall(sessionID, latest.text)});
      }
    } catch { remember(recalled, sessionID, {id: '', packet: UNAVAILABLE}); }
    inject(event.system, sessionID);
  });

  await ctx.session.hook('compaction', async event => {
    if (off.has(event.sessionID)) return;
    inject(event.system, event.sessionID);
    await capture(event.sessionID);
  });

  await ctx.tool.hook('execute.after', async event => {
    if (event.tool !== 'shell' || event.status !== 'completed' || off.has(event.sessionID)) return;
    const exit = event.result.metadata?.exit;
    if (typeof exit !== 'number' || exit === 0) return;
    const content = Array.isArray(event.result.content) ? event.result.content : [];
    try {
      const packet = context(await invoke(['hook', 'sentinel'], {
        hook_event_name: 'PostToolUse', session_id: event.sessionID, cwd: directory,
        tool_name: 'Bash', tool_input: event.input,
        tool_response: {stdout: content.filter(c => c.type === 'text').map(c => c.text).join('\n').slice(-12000), exit_code: exit},
      }));
      if (packet) event.result = {...event.result, content: [...content,
        {type: 'text', text: '<claude-note-sentinel>\n' + packet + '\n</claude-note-sentinel>'}]};
    } catch { report('Failure recall unavailable.'); }
  });

  const events = ctx.event.subscribe()[Symbol.asyncIterator]();
  (async () => {
    for (;;) {
      const {value, done} = await events.next();
      if (done) return;
      if (/^session\.execution\.(succeeded|failed|interrupted)$/.test(value.type)) {
        if (!off.has(value.data.sessionID)) capture(value.data.sessionID);
      } else if (value.type === 'session.deleted') {
        for (const map of [recalled, history]) map.delete(value.data.sessionID);
      }
    }
  })().catch(() => report('Event stream closed; session capture stopped.'));

  return async () => {
    events.return?.();  // not awaited: it may wait for the next event
    await Promise.allSettled([...capturing.values()]);
  };
}

export default {id: 'claude-note', setup};
