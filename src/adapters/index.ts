import { AGENT_TYPES, type AgentType } from '../shared/types.ts';
import { acpAdapter } from './acp.ts';
import { antigravityAdapter } from './antigravity.ts';
import { claudeAdapter } from './claude.ts';
import { codexAdapter } from './codex.ts';
import { cursorAdapter } from './cursor.ts';
import type { AgentAdapter } from './interface.ts';
import { opencodeAdapter } from './opencode.ts';
import { piAdapter } from './pi.ts';

export class AdapterRegistry {
  private readonly adapters = new Map<AgentType, AgentAdapter>();
  private readonly overrides = new Map<AgentType, AgentAdapter | null>();

  register(adapter: AgentAdapter): void {
    this.adapters.set(adapter.agent, adapter);
  }

  registerOverride(agent: AgentType, adapter: AgentAdapter | null): void {
    this.overrides.set(agent, adapter);
  }

  clearOverrides(): void {
    this.overrides.clear();
  }

  get(agent: AgentType): AgentAdapter | undefined {
    if (this.overrides.has(agent)) {
      return this.overrides.get(agent) ?? undefined;
    }
    return this.adapters.get(agent);
  }

  list(): AgentType[] {
    return AGENT_TYPES.filter((agent) => this.get(agent) !== undefined);
  }
}

export function createDefaultAdapterRegistry(): AdapterRegistry {
  const registry = new AdapterRegistry();
  registry.register(piAdapter);
  registry.register(codexAdapter);
  registry.register(cursorAdapter);
  registry.register(opencodeAdapter);
  registry.register(antigravityAdapter);
  registry.register(claudeAdapter);
  registry.register(acpAdapter);
  return registry;
}

export const BUILTIN_AGENT_ADAPTERS: ReadonlySet<AgentAdapter> = new Set([
  piAdapter,
  codexAdapter,
  cursorAdapter,
  opencodeAdapter,
  antigravityAdapter,
  claudeAdapter,
  acpAdapter,
]);

export { piAdapter, codexAdapter, cursorAdapter, opencodeAdapter, antigravityAdapter, claudeAdapter, acpAdapter };
