import * as z from 'zod/v4';

/** The `portfolio` section of ~/.yardmaster/config.json. Only the global config is read for it, never a repo's. */
export const PortfolioConfigSchema = z
  .object({
    /** Extra folders projects may be added from, besides ~/dev, ~/Developer, ~/Desktop, ~/Documents and managed projects. */
    roots: z.array(z.string().min(1)).max(50).default([]),
    /** A Vercel access token. The YARDMASTER_VERCEL_TOKEN environment variable takes precedence. */
    vercelToken: z.string().min(1).optional(),
    chats: z
      .object({
        /** Read chat titles and activity from Codex and T3 Code for listed projects. Off by default. */
        enabled: z.boolean().default(false),
        /** Also show chats that match no listed project. Off by default, and only applies when enabled. */
        includeUnmatched: z.boolean().default(false),
      })
      .default({ enabled: false, includeUnmatched: false }),
  })
  .default({ roots: [], chats: { enabled: false, includeUnmatched: false } });

export type PortfolioConfig = z.infer<typeof PortfolioConfigSchema>;
