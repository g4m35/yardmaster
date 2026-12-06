import * as z from 'zod/v4';
import { CHAT_LIMIT, readChats } from './chat-readers.ts';

export const ChatRequestSchema = z.strictObject({
  app: z.enum(['codex', 't3']),
  file: z.string().min(1),
  now: z.number().int().positive(),
  limit: z.number().int().min(1).max(CHAT_LIMIT),
});
export type ChatRequest = z.infer<typeof ChatRequestSchema>;

/** The chat reader process: one request on stdin, one JSON answer on stdout, then exit. */
export async function runChatChild(): Promise<void> {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk as string;
  const request = ChatRequestSchema.parse(JSON.parse(input));
  const result = readChats(request.app, request.file, request.now, request.limit);
  process.stdout.write(JSON.stringify({ pid: process.pid, result }));
}
