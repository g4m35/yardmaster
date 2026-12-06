import * as z from 'zod/v4';
import { ProjectNameSchema, VercelLinkSchema } from './registry.ts';
import { RenewalInputSchema } from './renewals.ts';
import { folderProblem, isSystemError } from './roots.ts';
import type { Portfolio } from './service.ts';

/**
 * Same shape as the methods in src/api.ts, so dispatch validates and calls these like any other. A failed system call
 * that was not turned into a sentence on the way up becomes one here: its own text names absolute paths.
 */
function method<S extends z.ZodType, R>(schema: S, fn: (p: z.infer<S>) => R | Promise<R>) {
  return {
    schema,
    fn: async (p: z.infer<S>): Promise<Awaited<R>> => {
      try {
        return await fn(p);
      } catch (err) {
        throw isSystemError(err) ? folderProblem(err) : err;
      }
    },
  };
}

const ProjectId = z.string().regex(/^pp-[a-f0-9]{12}$/, 'Unknown project.');
const RenewalId = z.string().regex(/^rn-[a-f0-9]{12}$/, 'Unknown renewal.');

/**
 * The Projects view API. Owner-only: paired workers are refused by the deny-by-default worker policy
 * (src/pairing.ts), and the hub answers them 403 before reading the request.
 */
export function portfolioMethods(portfolio: Portfolio) {
  return {
    'portfolio.projects': method(z.strictObject({}), () => portfolio.projects()),
    'portfolio.addProject': method(z.strictObject({
      path: z.string().min(1).max(4096).optional(),
      repo: z.string().min(1).max(300).optional(),
      name: ProjectNameSchema.optional(),
    }).refine((p) => (p.path === undefined) !== (p.repo === undefined), 'Give either a folder or a GitHub repository.'),
    (p) => portfolio.addProject(p)),
    'portfolio.updateProject': method(z.strictObject({
      id: ProjectId,
      name: ProjectNameSchema.optional(),
      repo: z.string().min(1).max(300).nullable().optional(),
      vercel: VercelLinkSchema.nullable().optional(),
    }), ({ id, ...patch }) => portfolio.updateProject(id, patch)),
    'portfolio.removeProject': method(z.strictObject({ id: ProjectId }), (p) => portfolio.removeProject(p.id)),
    'portfolio.rescan': method(z.strictObject({ id: ProjectId }), (p) => portfolio.rescan(p.id)),
    'portfolio.discover': method(z.strictObject({}), () => portfolio.discover()),
    'portfolio.vercelProjects': method(z.strictObject({}), () => portfolio.vercelProjects()),
    'portfolio.chats': method(z.strictObject({ projectId: ProjectId.optional() }), (p) => portfolio.chatsFor(p.projectId)),
    'portfolio.renewals': method(z.strictObject({ projectId: ProjectId.optional() }), (p) => portfolio.renewals(p.projectId)),
    'portfolio.saveRenewal': method(RenewalInputSchema, (p) => portfolio.saveRenewal(p)),
    'portfolio.removeRenewal': method(z.strictObject({ id: RenewalId }), (p) => portfolio.removeRenewal(p.id)),
    'portfolio.overview': method(z.strictObject({ refresh: z.boolean().optional() }), (p) => portfolio.overview(p.refresh ?? false)),
    'portfolio.project': method(z.strictObject({ id: ProjectId, refresh: z.boolean().optional() }), (p) => portfolio.project(p.id, p.refresh ?? false)),
    'portfolio.connections': method(z.strictObject({}), () => portfolio.connections()),
  };
}
