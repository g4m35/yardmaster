import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Stand-ins that record how they were called and save the registration where the real clients do. */
export function fakeClients(bin: string, clients: ('claude' | 'codex')[]): void {
  const node = process.execPath;
  if (clients.includes('claude')) writeFileSync(join(bin, 'claude'), `#!${node}
const fs = require('fs'), p = process.env.HOME + '/.claude.json', a = process.argv.slice(2);
fs.appendFileSync(process.env.HOME + '/claude-calls', a.join(' ') + '\\n');
if (a[1] === 'add') { const cmd = a.slice(a.indexOf('--') + 1); fs.writeFileSync(p, JSON.stringify({ mcpServers: { yardmaster: { type: 'stdio', command: cmd[0], args: cmd.slice(1), env: {} } } })); }
`, { mode: 0o755 });
  if (clients.includes('codex')) writeFileSync(join(bin, 'codex'), `#!${node}
const fs = require('fs'), dir = process.env.HOME + '/.codex', a = process.argv.slice(2);
fs.appendFileSync(process.env.HOME + '/codex-calls', a.join(' ') + '\\n');
if (a[1] === 'add') { const cmd = a.slice(a.indexOf('--') + 1); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(dir + '/config.toml', 'model = "x"\\n\\n[mcp_servers.yardmaster]\\ncommand = ' + JSON.stringify(cmd[0]) + '\\nargs = ' + JSON.stringify(cmd.slice(1)) + '\\n\\n[other]\\ncommand = "no"\\n'); }
`, { mode: 0o755 });
}
