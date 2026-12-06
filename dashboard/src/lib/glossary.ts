/** One plain sentence for each technical word left on the page, shown when the owner taps the word. */
export const GLOSSARY = {
  checks: 'Checks are the tests and build steps your project already has, run on each change to catch mistakes.',
  review: 'A review is a second coding agent reading the change and either passing it or asking for fixes.',
  'pull request': 'A pull request is a proposed change on GitHub that people and tools can look at before it is added.',
  merge: 'To merge is to add a finished change to your project, so it becomes part of the real code.',
  branch: 'A branch is a separate copy of your code where a change is made without touching the main version.',
  commit: 'A commit is one saved snapshot of changes, with a short note about what changed.',
  attempt: 'An attempt is one try by a coding agent; when a try fails, Yardmaster can start another.',
  budget: 'The budget is the most you allow to be spent on AI use, per task or per day.',
  queue: 'The queue is the list of work waiting for a free coding agent to start it.',
  agent: 'A coding agent is the AI tool, such as Claude Code or Codex, that writes the code.',
  hub: 'The hub is the Yardmaster program on your computer that hands out work and keeps track of it.',
  worktree: 'A worktree is a private folder where one task changes the code without disturbing other work.',
  build: 'A build is GitHub running your project\'s automatic tests and steps after code changes; it passes or fails.',
  deployment: 'A deployment is a version of your site put online by its host, such as Vercel or Cloudflare; the live one is what visitors see.',
  issue: 'An issue is a note on GitHub about a bug to fix or an idea to do, kept open until it is dealt with.',
  renewal: 'A renewal is a subscription or bill that charges you again on a set date.',
  repository: 'A repository is your project\'s code and its history, kept on GitHub.',
  stack: 'The stack is the set of tools and services a project is built with, such as Next.js for the site or Stripe for payments.',
} as const;

export type GlossaryWord = keyof typeof GLOSSARY;
