import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Stand-ins that record how they were called and save the registration where and how the real clients do: Claude Code
 * refuses to replace an entry and keeps its file in CLAUDE_CONFIG_DIR when that is set, and Codex replaces it without its other settings. A command named in ~/<client>-fails
 * fails and repeats its input, as a client may.
 */
export function fakeClients(bin: string, clients: ('claude' | 'codex')[]): void {
  const start = (name: string) => `#!${process.execPath}
const fs = require('fs'), home = process.env.HOME, a = process.argv.slice(2);
fs.appendFileSync(home + '/${name}-calls', a.join(' ') + '\\n');
const input = a.includes('-') ? fs.readFileSync(0, 'utf8') : '';
const fails = fs.existsSync(home + '/${name}-fails') ? fs.readFileSync(home + '/${name}-fails', 'utf8').split(' ') : [];
if (fails.includes(a[1])) { console.error('cannot ' + a[1] + ' ' + input); process.exit(1); }
const command = a.slice(a.indexOf('--') + 1);
`;
  if (clients.includes('claude')) writeFileSync(join(bin, 'claude'), `${start('claude')}
const p = (process.env.CLAUDE_CONFIG_DIR || home) + '/.claude.json', cfg = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : {}, servers = cfg.mcpServers ??= {};
if (a[1] === 'remove') { if (!servers.yardmaster) process.exit(1); delete servers.yardmaster; }
if (a[1].startsWith('add')) {
  if (servers.yardmaster) { console.error('MCP server yardmaster already exists in user config'); process.exit(1); }
  servers.yardmaster = a[1] === 'add-json' ? JSON.parse(input) : { type: 'stdio', command: command[0], args: command.slice(1), env: {} };
}
fs.writeFileSync(p, JSON.stringify(cfg));
`, { mode: 0o755 });
  if (clients.includes('codex')) writeFileSync(join(bin, 'codex'), `${start('codex')}
const p = home + '/.codex/config.toml', text = fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : 'model = "x"\\n\\n[other]\\ncommand = "no"\\n';
const rest = text.split(/^(?=\\[)/m).filter((t) => !/^\\[mcp_servers\\.yardmaster[.\\]]/.test(t)).join('').replace(/^mcp_servers\\.yardmaster\\b.*\\n/m, '');
fs.mkdirSync(home + '/.codex', { recursive: true });
if (a[1] === 'remove') fs.writeFileSync(p, rest);
if (a[1] === 'add') fs.writeFileSync(p, rest + '\\n[mcp_servers.yardmaster]\\ncommand = ' + JSON.stringify(command[0]) + '\\nargs = ' + JSON.stringify(command.slice(1)) + '\\n');
`, { mode: 0o755 });
}
