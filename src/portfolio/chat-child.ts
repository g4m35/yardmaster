import * as z from 'zod/v4';
import { loadConfig } from '../config.ts';
import { CHAT_LIMIT, readChats, type ReaderResult } from './chat-readers.ts';

export const ChatRequestSchema = z.strictObject({
  app: z.enum(['codex', 't3']),
  file: z.string().min(1),
  now: z.number().int().positive(),
  limit: z.number().int().min(1).max(CHAT_LIMIT),
});
export type ChatRequest = z.infer<typeof ChatRequestSchema>;

export const READER_REFUSED = 'Chat reading is off in the Yardmaster config, so the chat reader read nothing.';

/**
 * The chat reader process: one request on stdin, one JSON answer on stdout, then exit. Anyone can start the hidden
 * command, so it checks the owner's config itself rather than trusting whoever started it: with chat reading off it
 * reads nothing.
 */
export async function runChatChild(): Promise<void> {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk as string;
  const request = ChatRequestSchema.parse(JSON.parse(input));
  const result: ReaderResult = loadConfig().portfolio.chats.enabled
    ? readChats(request.app, request.file, request.now, request.limit)
    : { state: 'error', message: READER_REFUSED };
  process.stdout.write(JSON.stringify({ pid: process.pid, result }));
}
