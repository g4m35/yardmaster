import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

/** The service file on disk: writing Yardmaster's own, reading any, and telling the two apart. */

/** What the service runs: the hub, or the worker of a joined computer. */
export type ServiceRole = 'hub' | 'worker';

interface ServiceName {
  label: string;
  unit: string;
  description: string;
  /** What follows the program in its command. */
  command: string[];
  /** The options Yardmaster itself may have added to that command. */
  options: RegExp;
  log: string;
}

const NAMES: Record<ServiceRole, ServiceName> = {
  hub: {
    label: 'dev.yardmaster.hub', unit: 'yardmaster-hub.service', description: 'Yardmaster hub (coordinates coding agents)',
    command: ['hub', 'run'], options: /^(?: --host \S+)?(?: --port \S+)?$/, log: 'hub.log',
  },
  worker: {
    label: 'dev.yardmaster.worker', unit: 'yardmaster-worker.service', description: 'Yardmaster worker (runs coding agents for your hub)',
    command: ['worker'], options: /^$/, log: 'worker.log',
  },
};

export interface ServiceAccount {
  /** The hub, unless said otherwise. */
  role?: ServiceRole;
  platform: NodeJS.Platform;
  home: string;
  user: string;
  uid: number;
}

export interface ServiceFile {
  path: string;
  text: string;
  /** Who wrote it: Yardmaster (this or an earlier release), Yardmaster with a person's changes, or a person. */
  origin: 'yardmaster' | 'edited' | 'own';
  /** The command it runs, one entry per argument. */
  args: string[];
  env: [string, string][];
  yardHome: string;
  host?: string;
  port?: string;
  /** What a worker's file runs when that is not the worker for what this computer joined, which has no hub or option of its own. */
  otherWork?: string;
  /** The file it logs to, when it names one. */
  log: string | null;
}

export const serviceName = (d: Pick<ServiceAccount, 'role'>): ServiceName => NAMES[d.role ?? 'hub'];

export const servicePath = (d: ServiceAccount) => (d.platform === 'darwin'
  ? join(d.home, 'Library', 'LaunchAgents', `${serviceName(d).label}.plist`)
  : join(d.home, '.config', 'systemd', 'user', serviceName(d).unit));

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
const unxml = (s: string) => s.replace(/&(lt|gt|quot|apos|amp);/g, (_, name: string) => ENTITIES[name]!);

/** One systemd word. `%` starts a specifier everywhere, and `$` a variable in a command. */
function unitWord(s: string, inCommand = false): string {
  if (/^[\w@+=:,./-]+$/.test(s)) return s;
  const escaped = s.replace(/["\\]/g, '\\$&').replace(/%/g, '%%');
  return `"${inCommand ? escaped.replace(/\$/g, '$$$$') : escaped}"`;
}

/** The file Yardmaster writes. Every release so far wrote this text; only the values differ. */
export function renderService(d: Pick<ServiceAccount, 'platform' | 'role'>, args: string[], env: [string, string][], log: string): string {
  const { label, description } = serviceName(d);
  if (d.platform === 'darwin') {
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env.map(([k, v]) => `    <key>${k}</key><string>${xml(v)}</string>`).join('\n')}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
  }
  return `[Unit]
Description=${description}
After=network-online.target

[Service]
ExecStart=${args.map((a) => unitWord(a, true)).join(' ')}
${env.map(([k, v]) => `Environment=${unitWord(`${k}=${v}`)}`).join('\n')}
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`;
}

/** `envFiles`: files that systemd reads more variables from. */
export type Contents = Pick<ServiceFile, 'args' | 'env' | 'log'> & { envFiles: string[] };

function readPlist(text: string): Contents {
  const plain = text.replace(/<!--[\s\S]*?-->/g, '');
  const block = (key: string, tag: string) => new RegExp(`<key>${key}</key>\\s*<${tag}>([\\s\\S]*?)</${tag}>`).exec(plain)?.[1] ?? '';
  const log = block('StandardErrorPath', 'string') || block('StandardOutPath', 'string');
  return {
    args: [...block('ProgramArguments', 'array').matchAll(/<string>([^<]*)<\/string>/g)].map((m) => unxml(m[1]!)),
    env: [...block('EnvironmentVariables', 'dict').matchAll(/<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g)].map((m) => [unxml(m[1]!), unxml(m[2]!)]),
    log: log ? unxml(log) : null,
    envFiles: [],
  };
}

/** systemd's specifiers that do not depend on how the unit was started. Any other stays as written. */
function specifiers(d: ServiceAccount): Record<string, string> {
  const { unit } = serviceName(d);
  return {
    '%': '%', h: d.home, u: d.user, U: String(d.uid), t: `/run/user/${d.uid}`, E: join(d.home, '.config'), C: join(d.home, '.cache'),
    S: join(d.home, '.local', 'state'), n: unit, N: unit.replace('.service', ''), p: unit.replace('.service', ''),
  };
}

const ESCAPES: Record<string, string> = { s: ' ', t: '\t', n: '\n' };

/** Splits a systemd value into words: quotes may open anywhere in one, and a backslash escapes. */
function unitWords(value: string): string[] {
  const words: string[] = [];
  let word: string | null = null;
  let quote = '';
  for (let i = 0; i < value.length; i++) {
    const c = value[i]!;
    if (c === '\\' && i + 1 < value.length) { const next = value[++i]!; word = (word ?? '') + (ESCAPES[next] ?? next); }
    else if (quote ? c === quote : c === '"' || c === "'") { quote = quote ? '' : c; word ??= ''; }
    else if (!quote && /\s/.test(c)) { if (word !== null) words.push(word); word = null; }
    else word = (word ?? '') + c;
  }
  return word === null ? words : [...words, word];
}

function readUnit(text: string, d: ServiceAccount): Contents {
  const known = specifiers(d);
  const expand = (s: string) => s.replace(/%(.)/g, (all, name: string) => known[name] ?? all);
  const out: Contents = { args: [], env: [], log: null, envFiles: [] };
  let section = '';
  // A comment inside a continued line does not end it.
  for (const raw of text.replace(/^[ \t]*[#;].*(?:\n|$)/gm, '').replace(/\\\r?\n/g, ' ').split('\n')) {
    const line = raw.trim();
    section = /^\[(.*)\]$/.exec(line)?.[1] ?? section;
    const [, key, value = ''] = /^(\w+)\s*=\s*(.*)$/.exec(line) ?? [];
    if (section !== 'Service' || !key) continue;
    if (key === 'ExecStart') out.args = unitWords(value.replace(/^[@:+!-]+/, '')).map((w) => expand(w).replace(/\$\$/g, '$'));
    if (key === 'Environment') {
      const pairs = unitWords(value).map(expand).filter((w) => w.includes('=')).map((w): [string, string] => [w.slice(0, w.indexOf('=')), w.slice(w.indexOf('=') + 1)]);
      out.env = value ? [...out.env, ...pairs] : [];
    }
    if (key === 'EnvironmentFile') out.envFiles = value ? [...out.envFiles, ...unitWords(value).map((w) => expand(w).replace(/^-/, ''))] : [];
    if (key === 'StandardOutput' || key === 'StandardError') out.log = /^(?:append|file|truncate):(.+)$/.exec(expand(value))?.[1] ?? out.log;
  }
  return out;
}

export const readContents = (text: string, d: ServiceAccount): Contents => (d.platform === 'darwin' ? readPlist(text) : readUnit(text, d));

/** The program a service's command runs, with what stands before `hub` or `worker`. */
export const programOf = (args: string[], d: Pick<ServiceAccount, 'role'>) => args.slice(0, args.indexOf(serviceName(d).command[0]!));

/** Whether Yardmaster could have written this program: its binary, under any name it is released or installed as, or its script run by Node. */
export function isOurProgram([program = '', script, ...more]: string[]): boolean {
  if (more.length) return false;
  return script === undefined ? /^(?:ym|yardmaster(?:-(?:darwin|linux)-(?:arm64|x64))?)$/.test(basename(program))
    : /^node(?:js)?[\d.-]*$/.test(basename(program)) && /^cli\.[jt]s$/.test(basename(script));
}

/** The value of an option, as `--port 1` or `--port=1`. */
function option(words: string[], name: string): string | undefined {
  const at = words.findLastIndex((w) => w === `--${name}` || w.startsWith(`--${name}=`));
  return at < 0 ? undefined : words[at] === `--${name}` ? words[at + 1] : words[at]!.slice(name.length + 3);
}

/** Whether every line Yardmaster always writes is still there, in order. A plist has no name that says who wrote it. */
function keepsOurLines(text: string, d: ServiceAccount): boolean {
  const lines = text.split(/\r?\n/).map((l) => l.trimEnd());
  let from = 0;
  return renderService(d, [], [], '').split('\n').filter((l) => l && !l.includes('Path</key>')).every((l) => {
    const at = lines.indexOf(l, from);
    from = at + 1;
    return at >= 0;
  });
}

function originOf(text: string, read: Contents, yardHome: string, d: ServiceAccount): ServiceFile['origin'] {
  const { command, options, description, log } = serviceName(d);
  const program = programOf(read.args, d);
  const rest = read.args.slice(program.length).join(' '), ours = command.join(' ');
  const plainArgs = isOurProgram(program) && rest.startsWith(ours) && options.test(rest.slice(ours.length));
  const names = read.env.map(([name]) => name).join(' ');
  const plainEnv = /^PATH HOME(?: YARDMASTER_HOME)?$/.test(names) && read.env[1]![1] === d.home;
  if (plainArgs && plainEnv && renderService(d, read.args, read.env, join(yardHome, log)) === text) return 'yardmaster';
  const kept = d.platform === 'darwin' ? keepsOurLines(text, d) : text.split(/\r?\n/).includes(`Description=${description}`);
  return kept ? 'edited' : 'own';
}

/** The variables systemd reads from a file. One that cannot be read says nothing. */
function readEnvFile(path: string): [string, string][] {
  let text = '';
  try { text = readFileSync(path, 'utf8'); } catch { return []; }
  return text.split(/\r?\n/).flatMap((line) => {
    const [, name, value = ''] = /^\s*(\w+)\s*=(.*)$/.exec(line) ?? [];
    return name ? [[name, unitWords(value).join(' ')] as [string, string]] : [];
  });
}

/** The names of a worker's own options only, because one of them can hold its token. */
function otherWork(words: string[], hub: string | undefined): string | undefined {
  if (hub) return `takes tasks for ${hub}`;
  const at = words.lastIndexOf('worker');
  const options = at < 0 ? [] : words.slice(at + 1).filter((w) => w.startsWith('--')).map((w) => w.split('=')[0]!);
  return options.length ? `has options of its own (${options.join(', ')})` : undefined;
}

/** The installed service file, or null when there is none. */
export function readServiceFile(d: ServiceAccount): ServiceFile | null {
  const path = servicePath(d);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  // A link leads to a file kept elsewhere (dotfiles, or systemd's mask), and may lead nowhere.
  const linked = stat.isSymbolicLink();
  let text = '';
  try { text = readFileSync(path, 'utf8'); } catch (err) { if (!linked) throw err; }
  const read = readContents(text, d);
  // A command can also be one string given to a shell, or set its variables through env.
  const command = new RegExp(`\\s${serviceName(d).command.join('\\s+')}\\b`);
  const words = read.args.flatMap((a) => (command.test(a) ? a.split(/\s+/) : [a]));
  const env = new Map([...read.env, ...read.envFiles.flatMap(readEnvFile)]);
  const inCommand = (name: string) => words.find((w) => w.startsWith(`${name}=`))?.slice(name.length + 1);
  // Files of earlier releases name the home only when it is not the default one.
  const yardHome = resolve(d.home, inCommand('YARDMASTER_HOME') || env.get('YARDMASTER_HOME') || join(env.get('HOME') || d.home, '.yardmaster'));
  const host = option(words, 'host'), port = option(words, 'port');
  const other = d.role === 'worker' ? otherWork(words, option(words, 'hub') ?? (inCommand('YARDMASTER_HUB') || env.get('YARDMASTER_HUB'))) : undefined;
  const { args, env: ownEnv, log } = read;
  return { path, text, args, env: ownEnv, log, origin: linked ? 'own' : originOf(text, read, yardHome, d), yardHome, ...(host ? { host } : {}), ...(port ? { port } : {}), ...(other ? { otherWork: other } : {}) };
}

/** Whether two paths lead to the same place. */
export function samePath(a: string, b: string): boolean {
  const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
  return real(a) === real(b);
}
