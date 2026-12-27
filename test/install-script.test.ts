import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from './helpers.ts';

const script = join(import.meta.dirname, '../install.sh');

/** A program that answers like ym does, as far as the installer asks. `log` records every other command it is given. */
const program = (version: string, o: { running?: boolean; start?: boolean; broken?: boolean; joined?: boolean } = {}) => `#!/bin/sh
${o.broken ? 'echo "no such file or directory: ld-musl" >&2; exit 127' : ''}
case "$1" in
  --version) echo ${version} ;;
  hub) ${o.running ? 'echo "● Hub running at http://127.0.0.1:7777"' : 'echo "○ Hub not running"; exit 1'} ;;
  worker) ${o.joined ? 'echo "● Taking tasks"' : 'echo "STARTED A WORKER" >> "$HOME/log"; exit 1'} ;;
  help) echo "Yardmaster ${version}"; ${o.start === false ? ':' : 'echo "  ym start  set up"'}; ${o.joined ? 'echo "  ym start --join LINK  join"; echo "  ym leave  leave"' : ':'} ;;
  prompt) echo "THE PROMPT" ;;
  *) echo "$0 $*" >> "$HOME/log"; echo "ran $*"; [ "$1" != fail ] ;;
esac
`;

function computer(o: { release?: string; body?: string; sum?: string; system?: string } = {}) {
  const home = tempDir('ym-install-'), bin = join(home, 'bin'), dir = join(home, '.local/bin');
  mkdirSync(bin);
  const release = o.release ?? '0.14.0', body = o.body ?? program(release);
  writeFileSync(join(home, 'body'), body);
  const [os, cpu] = (o.system ?? 'Linux x86_64').split(' ');
  writeFileSync(join(bin, 'uname'), `#!/bin/sh\n[ "$1" = -s ] && echo ${os} || echo ${cpu}\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'curl'), `#!/bin/sh
out=; url=
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; -w) shift ;; http*) url="$1" ;; esac; shift; done
echo "$url" >> "$HOME/urls"
case "$url" in
  */releases/latest) printf %s "https://github.com/g4m35/yardmaster/releases/tag/v${release}" ;;
  *.sha256) echo "${o.sum ?? createHash('sha256').update(body).digest('hex')}  name" > "$out" ;;
  *) cp "$HOME/body" "$out" ;;
esac
`, { mode: 0o755 });
  const install = (args: string[] = [], env: NodeJS.ProcessEnv = {}) => {
    const r = spawnSync('/bin/sh', ['-s', '--', ...args], { cwd: home, input: readFileSync(script), env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, ...env }, encoding: 'utf8', timeout: 20_000 });
    return { code: r.status, out: r.stdout, err: r.stderr, text: r.stdout + r.stderr };
  };
  const have = (version: string, opts?: Parameters<typeof program>[1], at = dir) => { mkdirSync(at, { recursive: true }); writeFileSync(join(at, 'ym'), program(version, opts), { mode: 0o755 }); };
  const read = (name: string) => existsSync(join(home, name)) ? readFileSync(join(home, name), 'utf8') : '';
  return { home, bin, dir, install, have, installed: () => readFileSync(join(dir, 'ym'), 'utf8'), log: () => read('log'), urls: () => read('urls') };
}

test('a fresh install runs the program once, then ends with the prompt to paste', () => {
  const c = computer();
  const r = c.install();
  assert.equal(r.code, 0, r.text);
  assert.match(r.out, /Installed Yardmaster 0\.14\.0 in/);
  assert.match(r.out, /Paste this into your coding agent[\s\S]*THE PROMPT\n$/);
  assert.doesNotMatch(r.text, /ym demo/);
  assert.deepEqual(readdirSync(c.dir).sort(), ['yardmaster', 'ym']);
});

test('arguments go to the installed program by path, and its exit code comes back', () => {
  const c = computer();
  const r = c.install(['start', '--agent', 'claude codex']);
  assert.equal(r.code, 0, r.text);
  assert.equal(c.log(), `${join(c.dir, 'ym')} start --agent claude codex\n`);
  assert.doesNotMatch(r.out, /THE PROMPT/);
  assert.equal(c.install(['fail']).code, 1);
});

test('a program that cannot run here is not installed, and the message says what to do', () => {
  const c = computer({ body: program('0.14.0', { broken: true }) });
  const r = c.install(['start']);
  assert.equal(r.code, 1);
  assert.doesNotMatch(r.text, /Installed/);
  assert.match(r.err, /cannot run on this computer/);
  assert.match(r.err, /npm install -g https:\/\/github\.com\/g4m35\/yardmaster\/releases\/latest\/download\/yardmaster\.tgz/);
  assert.deepEqual(readdirSync(c.dir), [], 'nothing left behind');
});

test('a failed download check or an unsupported computer installs nothing', () => {
  const bad = computer({ sum: 'wrong' });
  assert.match(bad.install().err, /Checksum mismatch/);
  assert.deepEqual(readdirSync(bad.dir), []);
  for (const system of ['Darwin x86_64', 'Linux riscv64', 'MINGW64_NT x86_64']) {
    const c = computer({ system });
    const r = c.install(['start']);
    assert.equal(r.code, 1);
    assert.match(r.err, /yardmaster\.tgz && ym start/);
    assert.equal(c.urls(), '');
  }
});

test('an install that is current or newer is kept without a download', () => {
  for (const version of ['0.14.0', '0.15.2', '0.14.10']) {
    const c = computer({ release: version === '0.14.10' ? '0.14.9' : '0.14.0' });
    c.have(version);
    const r = c.install(['start']);
    assert.equal(r.code, 0, r.text);
    assert.match(r.out, new RegExp(`Yardmaster ${version.replaceAll('.', '\\.')} is already installed`));
    assert.match(c.log(), /ym start/);
    assert.doesNotMatch(c.urls(), /download/);
  }
});

test('an older install is updated when nothing runs, and kept while its hub runs', () => {
  const idle = computer();
  idle.have('0.13.0');
  assert.match(idle.install().out, /Updating Yardmaster 0\.13\.0 to 0\.14\.0/);
  assert.match(idle.installed(), /0\.14\.0/);

  const busy = computer({ body: program('0.14.0', { running: true }) });
  busy.have('0.13.0', { running: true });
  const kept = busy.install(['start']);
  assert.equal(kept.code, 0, kept.text);
  assert.match(busy.installed(), /0\.13\.0/);
  assert.match(kept.out, /0\.13\.0 is installed and its hub is running.*YARDMASTER_UPDATE=1/s);
  assert.match(busy.log(), /ym start/, 'the kept version still does what was asked');
  const updated = busy.install([], { YARDMASTER_UPDATE: '1' });
  assert.match(busy.installed(), /0\.14\.0/);
  assert.match(updated.out, /ym hub restart/);
});

test('a joined computer that takes tasks is kept until asked, then told how to restart', () => {
  const c = computer({ body: program('0.14.0', { joined: true }) });
  c.have('0.13.0', { joined: true });
  assert.match(c.install(['start']).out, /takes tasks for your hub.*YARDMASTER_UPDATE=1 sh && \S+ym worker restart/s);
  assert.match(c.installed(), /0\.13\.0/);
  assert.match(c.install([], { YARDMASTER_UPDATE: '1' }).out, /ym worker restart/);
  assert.match(c.installed(), /0\.14\.0/);
});

test('a version that cannot join says so, keeps the link quoted, and is never asked to run a worker', () => {
  const c = computer();
  c.have('0.12.0', { running: true });
  const r = c.install(['start', '--join', 'https://relay.example/h/hub-1#code.key']);
  assert.equal(r.code, 1);
  assert.match(r.err, /cannot do that yet.*YARDMASTER_UPDATE=1 sh -s -- 'start' '--join' 'https:\/\/relay\.example\/h\/hub-1#code\.key'/);
  assert.equal(c.log(), '');
});

test('a kept version that does not know the command says to update instead of failing on it', () => {
  const c = computer();
  c.have('0.12.0', { running: true, start: false });
  const r = c.install(['start']);
  assert.equal(r.code, 1);
  assert.match(r.text, /YARDMASTER_UPDATE=1/);
  assert.equal(c.log(), '');
});

test('an npm install that does not know the command is told to update with npm, the only thing that works', () => {
  const c = computer();
  const npm = join(c.home, 'npm/bin');
  c.have('0.12.0', { start: false }, npm);
  const r = c.install(['start', '--agent', 'codex'], { PATH: `${c.bin}:${npm}:/usr/bin:/bin` });
  assert.equal(r.code, 1);
  assert.match(r.err, /Update it first: npm install -g \S+yardmaster\.tgz && ym start --agent codex\n$/);
  assert.doesNotMatch(r.text, /YARDMASTER_UPDATE/);
});

test('the PATH line is printed whenever typing ym would not run the installed program', () => {
  const c = computer();
  const theirs = join(c.home, 'theirs');
  mkdirSync(theirs);
  writeFileSync(join(theirs, 'ym'), '#!/bin/sh\necho "yaml manager"\n', { mode: 0o755 });
  assert.match(c.install([], { PATH: `${c.bin}:${theirs}:${c.dir}:/usr/bin:/bin` }).out, /add this to your shell profile/);
  assert.doesNotMatch(c.install([], { PATH: `${c.dir}:${c.bin}:${theirs}:/usr/bin:/bin` }).out, /shell profile/);
  assert.match(c.install().out, /shell profile/);
});

test('an install from npm is used, not doubled', () => {
  const c = computer();
  const npm = join(c.home, 'npm/bin');
  c.have('0.13.0', {}, npm);
  const r = c.install(['start'], { PATH: `${c.bin}:${npm}:/usr/bin:/bin` });
  assert.equal(r.code, 0, r.text);
  assert.match(r.out, /npm install -g .*yardmaster\.tgz/);
  assert.equal(c.log(), `${join(npm, 'ym')} start\n`);
  assert.ok(!existsSync(join(c.dir, 'ym')));
  // Some other program that happens to be called ym is left alone, and Yardmaster is installed beside it.
  const other = computer();
  const theirs = join(other.home, 'theirs');
  mkdirSync(theirs);
  writeFileSync(join(theirs, 'real'), '#!/bin/sh\necho "yaml manager"\n', { mode: 0o755 });
  symlinkSync(join(theirs, 'real'), join(theirs, 'ym'));
  assert.match(other.install([], { PATH: `${other.bin}:${theirs}:/usr/bin:/bin` }).out, /Installed Yardmaster/);
});

test('a chosen version is installed even over a newer one', () => {
  const c = computer({ release: '0.12.0' });
  c.have('0.13.0');
  assert.equal(c.install([], { YARDMASTER_VERSION: 'v0.12.0' }).code, 0);
  assert.match(c.installed(), /0\.12\.0/);
  assert.match(c.urls(), /releases\/download\/v0\.12\.0\/yardmaster-linux-x64/);
});
