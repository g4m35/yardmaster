// Entry for the chat reader process when Yardmaster runs from npm or a checkout. The standalone binary runs the same
// code through its hidden "__portfolio-chats" command instead (src/cli.ts).
import { runChatChild } from './chat-child.ts';

await runChatChild();
