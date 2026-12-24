import { PENDING_APPROVAL_STATUSES } from '../../types.js';
import { registerResource } from '../crud.js';

registerResource({
  name: 'approval',
  plural: 'approvals',
  table: 'pending_approvals',
  description:
    'Pending approval — in-flight approval cards waiting for an admin response. Created by registered modules or the selected gateway. Rows are deleted after the admin approves/rejects or the request expires.',
  idColumn: 'approval_id',
  columns: [
    {
      name: 'approval_id',
      type: 'string',
      description: 'Unique approval identifier (also used as the card questionId).',
    },
    {
      name: 'session_id',
      type: 'string',
      description: 'Session that requested the approval. May be null for gateway-owned approvals.',
    },
    {
      name: 'request_id',
      type: 'string',
      description: 'Original provider request identifier or the same value as approval_id.',
    },
    {
      name: 'action',
      type: 'string',
      description: 'Action type — matches a registered module or gateway response handler.',
    },
    { name: 'payload', type: 'json', description: 'JSON payload carried through to the approval handler.' },
    { name: 'created_at', type: 'string', description: 'Auto-set.' },
    { name: 'agent_group_id', type: 'string', description: 'Originating agent group.' },
    { name: 'channel_type', type: 'string', description: 'Channel the approval card was delivered on.' },
    { name: 'platform_id', type: 'string', description: 'Platform chat ID the card was delivered to.' },
    {
      name: 'platform_message_id',
      type: 'string',
      description: 'Platform message ID of the delivered card (for editing on expiry).',
    },
    { name: 'expires_at', type: 'string', description: 'When this approval expires, if provider-gated.' },
    {
      name: 'status',
      type: 'string',
      description:
        'Current status. awaiting_reason means the admin chose "Reject with reason…" and the reply is still pending.',
      enum: [...PENDING_APPROVAL_STATUSES],
    },
    { name: 'title', type: 'string', description: 'Card title shown to the admin.' },
    { name: 'options_json', type: 'json', description: 'Card button options as JSON array.' },
  ],
  operations: { list: 'open', get: 'open' },
  // Pending approval IDs and payloads are host-only secrets; even global-scope
  // agents must not inspect them (GHSA-965h-gvg9-2r8f).
  hostOnlyOperations: { list: true, get: true },
});
