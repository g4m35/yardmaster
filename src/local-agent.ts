import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, opendirSync, openSync, readSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import * as z from 'zod/v4';
import { arr, obj, type AgentEvent } from './adapters/types.ts';
import { LocalProviderSchema } from './config.ts';
import { localTarget, probeLocalProvider } from './local-models.ts';
import { cleanEnv, runShell } from './proc.ts';

const Settings = z.object({
  provider: LocalProviderSchema.optional(),
  endpoint: z.string().optional(),
  model: z.string().min(1).nullable(),
  readOnly: z.boolean(),
  maxTurns: z.number().int().min(1).max(200).default(25),
  temperature: z.number().min(0).max(2).optional(),
  requestTimeoutMs: z.number().int().min(1000).max(600_000).default(120_000),
  allowRemoteEndpoint: z.boolean().default(false),
  apiKeyEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
});

const pathArg = 'Path relative to the worktree.';
const tools = {
  read_file: { description: 'Read a UTF-8 text file.', args: { path: pathArg } },
  list_files: { description: 'List files recursively under a directory. Use "." to list the worktree.', args: { path: pathArg } },
  search_files: { description: 'Find a literal text string in files under a directory. Use "." to search the worktree.', args: { path: pathArg, query: 'Literal text to find.' } },
  write_file: { description: 'Create or overwrite a text file.', args: { path: pathArg, content: 'The full file contents.' } },
  edit_file: { description: 'Replace one exact, unique string in a text file.', args: { path: pathArg, old_text: 'The exact text to replace.', new_text: 'The replacement text.' } },
  run_command: { description: 'Run a shell command with the working directory set to the worktree. Commands must respect task scope.', args: { command: 'The shell command to run.' } },
};
const readTools = new Set(['read_file', 'list_files', 'search_files']);
const FILE_LIMIT = 64 * 1024;

function toolSpecs(readOnly: boolean) {
  return Object.entries(tools).filter(([name]) => !readOnly || readTools.has(name)).map(([name, tool]) => ({
    type: 'function',
    function: {
      name, description: tool.description,
      parameters: {
        type: 'object', additionalProperties: false, required: Object.keys(tool.args),
        properties: Object.fromEntries(Object.entries(tool.args).map(([key, description]) => [key, { type: 'string', description }])),
      },
    },
  }));
}

function checkPath(root: string, path: string): void {
  const rel = relative(root, path);
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw new Error('Path escapes the worktree.');
  if (rel.split(sep).some(part => part.toLowerCase() === '.git')) throw new Error('Git metadata is outside tool scope.');
}

/** Resolve every existing component before walking further, including a symlink in a parent directory. */
function confinedPath(root: string, path: string): string {
  const requested = resolve(root, path);
  checkPath(root, requested);
  let current = root;
  for (const part of relative(root, requested).split(sep).filter(Boolean)) {
    current = join(current, part);
    try { lstatSync(current); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw err;
    }
    current = realpathSync(current);
    checkPath(root, current);
  }
  return current;
}

function readText(path: string, truncate = false): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink > 1) throw new Error('Expected a regular file with a single link.');
    if (!truncate && stat.size > FILE_LIMIT) throw new Error('File is too large to edit with this tool.');
    const buffer = Buffer.alloc(Math.min(stat.size, FILE_LIMIT));
    const size = readSync(fd, buffer);
    const data = buffer.subarray(0, size);
    if (data.includes(0)) throw new Error('Expected a text file.');
    const decoder = new StringDecoder('utf8');
    return stat.size > FILE_LIMIT ? decoder.write(data) + '\n[truncated]' : decoder.end(data);
  } finally { closeSync(fd); }
}

function writeText(path: string, content: string): void {
  const previous = lstatSync(path, { throwIfNoEntry: false });
  if (previous && !previous.isFile()) throw new Error('Expected a regular file.');
  mkdirSync(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.ym-edit-${randomUUID()}`);
  try {
    writeFileSync(temporary, content, { flag: 'wx', mode: previous?.mode });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}

function scan(root: string, start: string, query?: string): string {
  const hits: string[] = [];
  let visited = 0;
  let truncated = false;
  const walk = (path: string, depth: number) => {
    const dir = opendirSync(path);
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (++visited > 5000 || hits.length >= 200) { truncated = true; return; }
        if (entry.name.toLowerCase() === '.git' || entry.isSymbolicLink()) continue;
        const child = confinedPath(root, join(path, entry.name));
        if (entry.isDirectory()) {
          if (depth < 20) walk(child, depth + 1);
          else truncated = true;
        } else if (entry.isFile()) {
          const file = relative(root, child);
          if (query === undefined) hits.push(file);
          else {
            let text: string;
            try { text = readText(child, true); }
            catch { continue; }
            for (const [index, line] of text.split('\n').entries()) {
              const match = line.indexOf(query);
              if (match !== -1) hits.push(`${file}:${index + 1}: ${line.slice(Math.max(0, match - 100), match + 300)}`);
              if (hits.length >= 200) { truncated = true; return; }
            }
          }
        }
        if (visited > 5000 || hits.length >= 200) return;
      }
    } finally { dir.closeSync(); }
  };
  walk(start, 0);
  const output = hits.join('\n');
  return output.slice(0, FILE_LIMIT) + (truncated || output.length > FILE_LIMIT ? '\n[truncated]' : '');
}

type ToolResult = { ok: boolean; text: string };
async function callTool(name: string, input: unknown, root: string, readOnly: boolean, signal: AbortSignal, apiKeyEnv?: string): Promise<ToolResult> {
  if (!Object.hasOwn(tools, name) || (readOnly && !readTools.has(name))) throw new Error('Tool is unavailable in this mode.');
  const args = obj(input);
  const arg = (key: string): string => {
    const value = args[key];
    if (typeof value !== 'string') throw new Error(`Expected string argument "${key}".`);
    return value;
  };
  signal.throwIfAborted();
  if (name === 'run_command') {
    const env = cleanEnv();
    if (apiKeyEnv) delete env[apiKeyEnv];
    delete env.YM_LOCAL_CONFIG;
    const result = await runShell(arg('command'), { cwd: root, env, timeoutMs: 60_000, signal, termGraceMs: 500, exitGraceMs: 1500 });
    const outcome = result.timedOut ? 'Command timed out.' : `Exit code ${result.code}.`;
    if (!result.reaped) return { ok: false, text: 'Command cleanup could not be confirmed.' };
    return { ok: result.code === 0, text: outcome + '\n' + (result.stdout.length > 16_000 ? '[truncated]\n' + result.stdout.slice(-16_000) : result.stdout) };
  }
  const path = confinedPath(root, arg('path'));
  let text: string;
  switch (name) {
    case 'read_file': text = readText(path, true); break;
    case 'list_files': text = scan(root, path); break;
    case 'search_files': {
      const query = arg('query');
      if (!query) throw new Error('Search query must not be empty.');
      text = scan(root, path, query); break;
    }
    case 'write_file': writeText(path, arg('content')); text = 'File written.'; break;
    case 'edit_file': {
      const old = arg('old_text');
      const body = readText(path);
      const index = body.indexOf(old);
      if (!old || index === -1 || body.indexOf(old, index + 1) !== -1) throw new Error('old_text must match exactly once.');
      writeText(path, body.slice(0, index) + arg('new_text') + body.slice(index + old.length));
      text = 'File edited.'; break;
    }
    default: throw new Error('Unknown tool.');
  }
  return { ok: true, text };
}

const emit = (event: AgentEvent) => process.stdout.write(JSON.stringify(event) + '\n');
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
function recordUsage(raw: unknown) {
  const usage = obj(raw);
  const prompt = count(usage.prompt_tokens);
  const cached = obj(usage.prompt_tokens_details).cached_tokens;
  const cachedIn = Math.min(prompt, count(cached));
  emit({ type: 'usage', tokensIn: prompt - cachedIn, tokensOut: count(usage.completion_tokens),
    ...(typeof cached === 'number' ? { cachedIn } : {}), costUsd: 0, local: true, cumulative: false });
}

function parseCalls(raw: unknown, content: string) {
  let calls = arr(raw);
  if (!calls.length) {
    // Some local chat templates emit structured calls as text. Parse only explicitly marked calls.
    const marked = [...content.matchAll(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g)];
    try {
      if (marked.length) calls = marked.map(match => JSON.parse(match[1]!));
      else calls = arr(obj(JSON.parse(content.replace(/^\s*```json\s*([\s\S]*?)\s*```\s*$/, '$1'))).tool_calls);
    } catch { /* Ordinary assistant prose or JSON is a final response. */ }
  }
  return calls.map((rawCall, i) => {
    const call = obj(rawCall);
    const fn = obj(call.function ?? call);
    return {
      id: typeof call.id === 'string' && call.id ? call.id : `call_${i}_${randomUUID()}`,
      type: 'function', function: {
        name: typeof fn.name === 'string' ? fn.name : 'unknown',
        arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? fn.parameters ?? {}),
      },
    };
  });
}

export async function runLocalAgent(): Promise<void> {
  const controller = new AbortController();
  const stop = () => {
    controller.abort(new Error('Local model run interrupted.'));
    process.stdin.destroy();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const settings = Settings.parse(JSON.parse(process.env.YM_LOCAL_CONFIG ?? '{}'));
    const target = localTarget(settings);
    const apiKey = settings.apiKeyEnv ? process.env[settings.apiKeyEnv] : undefined;
    if (settings.apiKeyEnv && !apiKey) throw new Error(`Set ${settings.apiKeyEnv} to authenticate the local endpoint.`);
    process.stdin.setEncoding('utf8');
    let prompt = '';
    for await (const chunk of process.stdin) prompt += chunk;
    controller.signal.throwIfAborted();
    const model = settings.model ?? (await probeLocalProvider({
      ...target, apiKey, allowRemoteEndpoint: settings.allowRemoteEndpoint,
      timeoutMs: Math.min(settings.requestTimeoutMs, 1500), signal: controller.signal,
    })).models[0];
    if (!model) throw new Error('No local model selected. Configure a model or load one on the server.');
    const root = realpathSync(process.cwd());
    const available = toolSpecs(settings.readOnly);
    const messages: Record<string, unknown>[] = [
      { role: 'system', content: settings.readOnly
        ? 'You are a read-only planning or review agent. Use the supplied tools to inspect the worktree and follow the requested response format.'
        : 'You are a coding agent working in a Git worktree. Use the supplied tools, stay within task scope, and return a concise final result.' },
      { role: 'user', content: prompt },
    ];
    for (let turn = 0; turn < settings.maxTurns; turn++) {
      const timeout = AbortSignal.timeout(settings.requestTimeoutMs);
      const signal = AbortSignal.any([timeout, controller.signal]);
      let data: Record<string, unknown>;
      try {
        const response = await fetch(target.endpoint + '/v1/chat/completions', {
          method: 'POST', redirect: 'error', signal,
          headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
          body: JSON.stringify({ model, messages, tools: available, temperature: settings.temperature, stream: false }),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`Local model server returned HTTP ${response.status}.`);
        }
        data = obj(await response.json());
      } catch (err) {
        controller.signal.throwIfAborted();
        if (timeout.aborted) throw new Error('Local model request timed out.');
        if (err instanceof TypeError) throw new Error('Local model request failed. Check the endpoint; redirects are refused.');
        throw err;
      }
      recordUsage(data.usage);
      const choice = obj(arr(data.choices)[0]);
      const message = obj(choice.message);
      if (!Object.keys(message).length) throw new Error('Local model server returned no assistant message.');
      const content = typeof message.content === 'string' ? message.content : '';
      const calls = parseCalls(message.tool_calls, content);
      if (!calls.length) {
        if (content) emit({ type: 'text', text: content });
        if (choice.finish_reason === 'length' || choice.finish_reason === 'tool_calls') throw new Error('Local model stopped before completing its response.');
        emit({ type: 'result', ok: true, text: content });
        return;
      }
      if (turn + 1 === settings.maxTurns) break;
      if (content && arr(message.tool_calls).length) emit({ type: 'text', text: content });
      messages.push({ role: 'assistant', content: arr(message.tool_calls).length ? content || null : null, tool_calls: calls });
      for (const call of calls) {
        controller.signal.throwIfAborted();
        const name = call.function.name;
        let result: ToolResult;
        try {
          const input: unknown = JSON.parse(call.function.arguments);
          emit({ type: 'tool', name, input, write: !readTools.has(name) });
          result = await callTool(name, input, root, settings.readOnly, controller.signal, settings.apiKeyEnv);
        } catch (err) {
          result = { ok: false, text: (err as Error).message };
        }
        emit({ type: 'tool_result', ok: result.ok, text: result.text.slice(0, 2000) });
        messages.push({ role: 'tool', tool_call_id: call.id, content: result.text });
      }
    }
    throw new Error(`Local model reached its ${settings.maxTurns}-turn limit before returning a final response.`);
  } catch (err) {
    const text = controller.signal.aborted ? 'Local model run interrupted.' : (err as Error).message;
    emit({ type: 'error', text });
    emit({ type: 'result', ok: false, text });
    process.exitCode = controller.signal.aborted ? 130 : 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
