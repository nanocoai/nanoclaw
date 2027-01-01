import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/** One wizard process, aborted when it asks for a template source again. */
const fixture = vi.hoisted(() => ({
  brightSelect: vi.fn(),
  cloneRegistry: vi.fn(),
  spinner: { start: vi.fn(), stop: vi.fn(), error: vi.fn() },
}));
vi.mock('./providers/index.js', () => ({}));
vi.mock('../src/community-portal/slack-job.js', async (original) => ({
  ...(await original<typeof import('../src/community-portal/slack-job.js')>()),
  withSetupLock: (run: () => Promise<unknown>) => run(),
  launchSlackJob: vi.fn(),
}));
vi.mock('./portal.js', () => ({ portalEnabled: () => false, runImagePortal: vi.fn(), offerPortalReminder: vi.fn() }));
vi.mock('./uninstall/scan.js', () => ({ detectExistingInstall: () => false }));
vi.mock('./lib/bright-select.js', () => ({ brightSelect: fixture.brightSelect }));
vi.mock('./lib/sudo-preflight.js', () => ({ sudoUpFront: vi.fn(), dockerSudoReason: () => undefined }));
vi.mock('./lib/setup-config-parse.js', () => ({
  parseFlags: () => ({ help: false, errors: [], values: {} }),
  readFromEnv: () => ({}),
  applyToEnv: vi.fn(),
}));
vi.mock('./environment.js', () => ({
  readEnvKey: () => undefined,
  detectRegisteredGroups: async () => false,
  detectExistingDisplayName: async () => undefined,
}));
vi.mock('./logs.js', () => ({ userInput: vi.fn(), step: vi.fn(), completedStepNames: () => [] }));
vi.mock('./lib/diagnostics.js', () => ({ emit: vi.fn() }));
vi.mock('./lib/runner.js', async (original) => ({
  ...(await original<typeof import('./lib/runner.js')>()),
  runQuietStep: vi.fn(async () => ({ ok: true })),
}));
vi.mock('./set-env.js', () => ({ upsertEnvVar: vi.fn() }));
vi.mock('../src/templates/library.js', async (original) => ({
  ...(await original<typeof import('../src/templates/library.js')>()),
  cloneRegistry: fixture.cloneRegistry,
}));
vi.mock('@clack/prompts', () => ({
  intro: vi.fn(),
  cancel: vi.fn(),
  isCancel: () => false,
  spinner: () => fixture.spinner,
  log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), message: vi.fn(), success: vi.fn(), step: vi.fn() },
}));

beforeEach(() => {
  vi.stubEnv('PATH', process.env.PATH);
  vi.stubEnv('NANOCLAW_BOOTSTRAPPED', '1');
  vi.stubEnv('NANOCLAW_REEXEC_SG', '');
  vi.stubEnv('NANOCLAW_SKIP', '');
  vi.stubEnv('NANOCLAW_TEMPLATE_PATH', '');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('draws a template library that cannot be loaded as an error', async () => {
  fixture.cloneRegistry.mockRejectedValue(new Error('clone failed'));
  let asked = 0;
  fixture.brightSelect.mockImplementation(async ({ message }: { message: string }) => {
    if (message !== 'How should we create your first agent?') return 'default';
    if (++asked === 2) throw new Error('test finished');
    return 'library';
  });
  const exited = new Promise<void>((resolve) => {
    vi.spyOn(process, 'exit').mockImplementation((() => resolve()) as typeof process.exit);
  });
  await import('./auto.js');
  await exited;
  expect(asked).toBe(2);
  expect(fixture.spinner.error).toHaveBeenCalledExactlyOnceWith('Could not load the template library.');
  expect(fixture.spinner.stop).not.toHaveBeenCalled();
});
