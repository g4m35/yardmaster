import { BUILTIN_ADAPTERS, commandAdapter } from './builtin.ts';
import type { Adapter } from './types.ts';
import { agentSettings, type Config } from '../config.ts';
import { which } from '../proc.ts';
import { hasLocalConfiguration } from '../local-models.ts';

const registry = new Map<string, Adapter>(BUILTIN_ADAPTERS.map((a) => [a.name, a]));

export function registerAdapter(adapter: Adapter): void {
  registry.set(adapter.name, adapter);
}

export function getAdapter(name: string, config?: Config): Adapter | null {
  const builtin = registry.get(name);
  if (builtin) return builtin;
  const cmd = config?.agents[name]?.command;
  return cmd ? commandAdapter(name, cmd) : null;
}

export function allAdapterNames(config?: Config): string[] {
  return [...new Set([...registry.keys(), ...Object.keys(config?.agents ?? {})])];
}

// Built-ins pass the command literally to spawn. Custom commands are parsed by commandAdapter.
export function agentExecutable(name: string, config: Config): string | undefined {
  const adapter = getAdapter(name, config);
  if (!adapter || !registry.has(name)) return adapter?.binary;
  const override = agentSettings(config, name).command;
  if (BUILTIN_ADAPTERS.includes(adapter)) return override ?? adapter.binary;
  // Registered plugins own their argument parsing. Preserve their existing discovery rule.
  return override?.split(/\s+/)[0] ?? adapter.binary;
}

/** Agents usable on this machine: installed, enabled, and not the test mock (unless asked for). */
export function detectAgents(config: Config, includeMock = false): string[] {
  return allAdapterNames(config).filter((name) => {
    if (name === 'mock' && !includeMock) return false;
    const a = getAdapter(name, config);
    const settings = agentSettings(config, name);
    if (!a || !settings.enabled) return false;
    if (name === 'local') return hasLocalConfiguration(settings);
    const bin = agentExecutable(name, config);
    return !!bin && which(bin) !== null;
  });
}

export type { Adapter } from './types.ts';
