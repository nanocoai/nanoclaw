import { createProviderCredentialConnection } from './provider-credentials.js';
import {
  hasProviderCredential,
  recordProviderCredentials,
} from '../payload/src/gateway-providers/onecli-provider-credentials.js';
import fs from 'node:fs';
import path from 'node:path';
import { apiError, onecliConnection, serviceRows } from './onecli-api.js';

import type { ProviderCredentialStore } from '../../../../setup/gateways/credential-store.js';

export function createCredentialStore(root = process.cwd()): ProviderCredentialStore {
  const check = (provider: string) => {
    if (provider !== 'codex') throw new Error(`OneCLI credential adapter does not support ${provider}`);
  };
  return {
    connection: (target) => createProviderCredentialConnection(target, root),
    connectionPaths: true,
    // Connected means Codex groups will be granted a recorded credential.
    async has(provider) {
      check(provider);
      let secrets: Array<{ id?: string; name?: string; type?: string }>;
      try {
        secrets = await serviceRows(onecliConnection(root));
      } catch {
        throw new Error('Cannot read the selected OneCLI vault; check that OneCLI is running.');
      }
      return hasProviderCredential(path.join(root, 'data'), provider, secrets);
    },
    async save(provider, credential) {
      check(provider);
      // A ChatGPT sign-in is saved as the login file Codex wrote: OneCLI refreshes it.
      const value = credential.kind === 'oauth' ? fs.readFileSync(credential.file, 'utf8') : credential.value;
      const { client, vaultId } = onecliConnection(root);
      const create = (name?: string) =>
        client.services.create(vaultId, { kind: 'llm_key', provider: 'openai', ...(name ? { name } : {}), value });
      let id: string;
      try {
        // A name another key already holds is left to OneCLI to pick.
        id = (await create('Codex').catch((err) => (apiError(err)?.status === 409 ? create() : Promise.reject(err))))
          .id;
      } catch (err) {
        throw new Error(
          apiError(err)?.status === 422
            ? 'OpenAI refused this key. Check it and try again.'
            : 'Cannot save Codex credentials in the selected OneCLI vault.',
        );
      }
      // New groups get only the recorded model credential.
      await recordProviderCredentials(path.join(root, 'data'), provider, [id]);
    },
  };
}
