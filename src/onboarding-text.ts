// The words that set Yardmaster up, in one place: the CLI, install.sh (through `ym prompt`), the README and the
// dashboard all show these. No imports, so the dashboard can bundle it.

const INSTALL_SCRIPT = 'curl -fsSL https://raw.githubusercontent.com/g4m35/yardmaster/main/install.sh';

export const INSTALL_CLI = `${INSTALL_SCRIPT} | sh`;
export const QUICK_CLI = 'ym start';

/** The prompt a person pastes into any coding agent. */
export function agentPrompt(): string {
  return [
    'Set up Yardmaster for me, so you can split big jobs across several coding agents.',
    `1. In my project folder, run: ${INSTALL_SCRIPT} | sh -s -- start`,
    '2. Follow the "Next" lines it prints. Ask me before anything that needs a password or costs money.',
    '3. Tell me in plain words what is ready and what I still need to do. Never show me or save any token.',
    '4. From now on, use Yardmaster whenever a job has two or more parts that can be done separately.',
  ].join('\n');
}

/** Brings a joined computer to its hub's version. */
export const UPDATE_JOINED = `${INSTALL_SCRIPT} | YARDMASTER_UPDATE=1 sh && ym worker restart`;

/** The one command that joins another computer. Quoted, because some shells give # a meaning. */
export const joinCommand = (link: string): string => `${INSTALL_SCRIPT} | sh -s -- start --join '${link}'`;

/** The prompt to paste into a coding agent on the other computer. */
export function joinPrompt(link: string): string {
  return [
    'Join this computer to my Yardmaster hub, so it can run tasks for me. The link in step 1 is private and works once: use it only in that command, and never show or save it.',
    `1. Go to this computer's copy of my project and run: ${joinCommand(link)}`,
    '   If there is no copy here, add this to the end of the command: --clone ~/code',
    '2. Follow the lines under "You still need to". Ask me before anything that needs a password or costs money.',
    '3. Tell me in plain words what is ready and what I still need to do.',
  ].join('\n');
}

export const AGENTS_MD = [
  '## Yardmaster',
  '- A job with two or more separate parts? Call `yard_add_tasks` once with all of them. List the `files` each part changes. Keep one part yourself.',
  '- Then call `yard_wait` with the task ids. If some are still working, call it again with those ids.',
  '- When work is finished, tell the user what changed and ask before you run `ym land`. Until then it is not in their branch.',
  '- Save what the next agent should know with `yard_learn`.',
  '- If the `yard_` tools are missing, use the same ones from the shell: `ym call yard_status`.',
].join('\n');
