import {
  codexExecutionPolicySection,
  codexInferenceSection,
  codexMcpServersSection,
  codexMemorySection,
  codexRuntimeOwnership,
  codexTone,
  type CodexMemorySessionHook,
  writeCodexConfigToml,
} from '../providers/codex-app-server.js';
import { registerProviderContract } from '../providers/provider-registry.js';

import { archiveProviderExchange } from './exchange-archive.js';
import {
  type ProviderRuntimeContract,
  type RuntimeAfterExchangeInput,
  type RuntimeCallbackEffects,
  type RuntimeConfigurationInputs,
} from './registry.js';

const provider = 'codex';
// Pinned literal, not the core's constant: a core seam bump must fail this
// payload's version check until the payload is refreshed to match.
const RUNTIME_SEAM_VERSION = 1;

// This module loading means core runs the contract's beforeQuery before every
// query, so the provider's own direct write must stand down — otherwise the
// files would be written twice per query.
codexRuntimeOwnership.contractOwnsRuntimeFiles = true;

// Keep the payload compatible with cores that predate the optional tone and memory budget fields.
export const codexRuntimeContract: ProviderRuntimeContract & {
  memoryBudgetChars: number;
  configuration: { tone: typeof codexTone };
} = {
  seamVersion: RUNTIME_SEAM_VERSION,
  configuration: {
    executionPolicy: { constant: codexExecutionPolicySection() },
    inference: codexInferenceSection,
    tone: codexTone,
    // Codex's native memory stays off whatever hook core registers, so the
    // section is a declared constant, not a function of the hook.
    memory: { constant: codexMemorySection() },
    mcpServers: codexMcpServersSection,
  },
  lifecycle: { beforeQuery: writeCodexRuntimeFiles },
  history: { afterExchange: archiveCodexExchange },
  textDelivery: 'result',
  // reconcileCodexHooksJson lifts Codex's own hook output cap.
  memoryBudgetChars: 32_000,
  commands: { formatting: 'xml' },
};

// Two-step registration: providers/codex.ts registered the factory; this
// attaches the contract. Order-independent, and neither file imports the other.
registerProviderContract(provider, codexRuntimeContract);

function writeCodexRuntimeFiles(inputs: Partial<RuntimeConfigurationInputs>): void {
  const hook = inputs.memory as CodexMemorySessionHook | undefined;
  if (!hook) throw new Error('Codex provider requires a registered memory hook before query');
  writeCodexConfigToml(inputs.mcpServers ?? {}, hook, codexInferenceSection(inputs.inference ?? {}));
}

function archiveCodexExchange({ exchange }: RuntimeAfterExchangeInput, fx: RuntimeCallbackEffects): string | null {
  return archiveProviderExchange({
    provider,
    prompt: exchange.prompt,
    result: exchange.result,
    continuation: exchange.continuation,
    status: exchange.status,
    timestamp: new Date(fx.now()),
  });
}
