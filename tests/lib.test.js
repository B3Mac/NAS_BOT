// Run with: node tests/lib.test.js
'use strict';
const assert = require('assert');
const lib = require('../app/lib.js');

// config validation blocks option injection into ssh
const good = lib.normalizeConfig({ host: '192.168.1.20', user: 'admin' });
assert.deepStrictEqual(lib.validateConfig(good), []);
assert(lib.validateConfig({ ...good, host: '-oProxyCommand=calc' }).length, 'host starting with - must be rejected');
assert(lib.validateConfig({ ...good, user: 'root;rm -rf /' }).length, 'odd user must be rejected');
assert(lib.validateConfig({ ...good, sshKey: '~/.ssh/k"; calc' }).length, 'quotes in key path must be rejected');
assert(lib.validateConfig({ ...good, agent: 'custom', customCommand: '' }).length, 'custom agent needs a command');
assert.strictEqual(lib.normalizeConfig({ mode: 'yolo' }).mode, 'suggest');

// ssh args: options, then --, then the target
const args = lib.runScriptArgs({ ...good, port: 2222, sshKey: '/home/me/.ssh/nas' });
assert.deepStrictEqual(args.slice(args.indexOf('--')), ['--', 'admin@192.168.1.20', lib.REMOTE_RUNNER]);
assert(args.includes('2222') && args.includes('/home/me/.ssh/nas') && args.includes('BatchMode=yes'));

// suggest mode never grants shell; autopilot grants ssh only
assert(!lib.allowedTools(good).some(t => t.startsWith('Bash')));
assert(lib.allowedTools({ ...good, mode: 'autopilot' }).includes('Bash(ssh:*)'));
assert(/cannot run commands yourself/.test(lib.systemPrompt(good)));
assert(/may run commands yourself/.test(lib.systemPrompt({ ...good, mode: 'autopilot' })));
const cargs = lib.buildClaudeArgs(good, { sessionId: 'abc' });
assert.deepStrictEqual(cargs.slice(-2), ['--resume', 'abc']);

// custom prompt carries context + bounded history
const p = lib.buildCustomPrompt({ ...good, agent: 'custom', includeContext: true },
  { context: 'CTX', history: [{ prompt: 'q1', reply: 'a1' }], prompt: 'q2' });
assert(p.includes('CTX') && p.includes('User: q1') && p.trim().endsWith('User: q2'));

// terminal command keeps the script opaque (base64)
const t = lib.terminalSshCommand(good, 'sudo reboot "now"');
assert(!t.includes('reboot') && t.includes('base64 -d'));

// stream-json parsing across chunk boundaries
const stream = [
  { type: 'system', subtype: 'init', session_id: 'S1' },
  { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hi' } } },
  { type: 'assistant', message: { id: 'm', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } },
  { type: 'assistant', message: { id: 's', content: [{ type: 'text', text: 'sub' }] }, parent_tool_use_id: 'x' },
  { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'ok' }] }] } },
  { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'S1' }
].map(e => JSON.stringify(e)).join('\n') + '\n';
const out = [];
const parser = lib.createLineParser(e => { const s = lib.slimEvent(e); if (s) out.push(s); });
for (let i = 0; i < stream.length; i += 13) parser.push(Buffer.from(stream.slice(i, i + 13)));
parser.flush();
assert.deepStrictEqual(out.map(o => o.type), ['init', 'text_delta', 'assistant', 'tool_results', 'result']);
assert.strictEqual(lib.stripAnsi('\u001b[32mgreen\u001b[0m'), 'green');

// status parsing: restart=no and ignore globs count as "stopped on purpose"
const sample = [
  '@@PS', 'vpn\tUp 3 hours (unhealthy)', 'web\tUp 2 days (healthy)', 'old-app\tExited (0) 6 days ago',
  'parked\tExited (0) 1 hour ago', 'crashy\tExited (137) 5 minutes ago',
  '@@RP', '/vpn|unless-stopped', '/web|always', '/old-app|unless-stopped', '/parked|no', '/crashy|unless-stopped',
  '@@MEM', 'mem 8000000000 3000000000', 'swap 4000000000 1000000000',
  '@@DF', '/volume1 9000000000000 8000000000000 1000000000000',
  '@@LOAD', '1.50 1.20 1.00 1/300 999', '4',
  '@@UP', '90000.5 1000.0',
  '@@TS', 'none',
  '@@VPN', 'vpn',
  '@@END'
].join('\n');
const s = lib.parseStatus(sample, { ignoreStopped: ['old-*'] });
assert(s.ok);
assert.deepStrictEqual(s.containers.filter(c => c.problem).map(c => c.name), ['crashy', 'vpn']);
assert.strictEqual(s.vpn, 'unhealthy');
assert.strictEqual(s.tailscale, 'not installed');
assert.strictEqual(s.disks[0].target, '/volume1');
assert(!lib.parseStatus('ssh: connect to host x port 22: Connection refused', {}).ok);

// the status script decodes back to itself
const sa = lib.statusSshArgs(good);
const b64 = sa[sa.length - 1].match(/^echo (\S+) \| base64 -d \| sh$/)[1];
assert.strictEqual(Buffer.from(b64, 'base64').toString(), lib.statusScript(good));

assert.strictEqual(Buffer.from(lib.encodePowerShell('ssh "x"'), 'base64').toString('utf16le'), 'ssh "x"');
console.log('All lib tests passed.');
