import { registerProviderContract } from '../providers/provider-registry.js';
import { resolveOpenCodeExecutionPolicy, resolveOpenCodeInference } from '../providers/opencode-config.js';
import { mcpServersToOpenCodeConfig } from '../providers/mcp-to-opencode.js';
import type { ProviderRuntimeContract } from './registry.js';

export const opencodeRuntimeContract: ProviderRuntimeContract = {
  // This installed payload implements v1; a core upgrade must not opt it into a new seam.
  seamVersion: 1,
  configuration: {
    executionPolicy: { constant: resolveOpenCodeExecutionPolicy() },
    inference: resolveOpenCodeInference,
    memory: (hook) => ({ ...hook }),
    mcpServers: (servers) => mcpServersToOpenCodeConfig(servers),
  },
  textDelivery: 'result',
  // Memory goes into the instructions file, which OpenCode does not cap.
  memoryBudgetChars: 32_000,
  commands: { formatting: 'xml' },
};
registerProviderContract('opencode', opencodeRuntimeContract);
