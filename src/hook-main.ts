// Lightweight entry for agent hooks: loads only what a hook needs, not the whole CLI. Hooks run on every prompt
// and file edit, so startup time here is time added to the agent.
import { runHook } from './hook.ts';
import { hookClient } from './hookclient.ts';

const event = process.argv[2] ?? '';
let stdin = '';
for await (const chunk of process.stdin) stdin += chunk;

const result = await runHook(event, stdin, async (projectId) => hookClient(projectId));
const written = (out: NodeJS.WriteStream, text: string | undefined) => new Promise<void>((done) => { if (text) out.write(text + '\n', () => done()); else done(); });
await Promise.all([written(process.stdout, result.stdout), written(process.stderr, result.stderr)]);
// The agent waits for this process. A connection to a hub on another computer would keep it for a moment longer.
process.exit(result.code);
