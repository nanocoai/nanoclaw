import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

const { withEnvVar } = await import(pathToFileURL(path.resolve('.claude/skills/add-onecli/scripts/setup.ts')).href);

describe('OneCLI compose setup', () => {
  it('persists the exact gateway image pin and bind host', () => {
    const pinned = withEnvVar('ONECLI_VERSION=latest\nKEEP=yes\n', 'ONECLI_VERSION', '1.41.0');
    expect(withEnvVar(pinned, 'ONECLI_BIND_HOST', '172.17.0.1')).toBe(
      'ONECLI_VERSION=1.41.0\nKEEP=yes\nONECLI_BIND_HOST=172.17.0.1\n',
    );
  });
});
