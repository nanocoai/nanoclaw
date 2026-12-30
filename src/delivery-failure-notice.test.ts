import { describe, expect, it } from 'vitest';

import { MissingChannelAdapterError } from './channels/channel-registry.js';
import { DeliveryTargetError, DeliveryUnconfirmedError } from './delivery-error.js';
import {
  classifyDeliveryFailure,
  deliveryFailureText,
  shouldNoticeDeliveryFailure,
  type DeliveryFailureCategory,
} from './delivery-failure-notice.js';
import { GuardDenyError } from './guard/index.js';

const out = (content: unknown) => ({ id: 'out-1', content: JSON.stringify(content) });

describe('deliveryFailureText', () => {
  it('names the files, the text, the destination and the reason category, and points to the log', () => {
    const text = deliveryFailureText(
      out({ text: 'here is the icon', files: ['desk-avatar.svg'] }),
      'rejected',
      '"design" (slack)',
    );
    expect(text).toContain('to "design" (slack)');
    expect(text).toContain('file desk-avatar.svg with text "here is the icon"');
    expect(text).toContain('Reason: the channel refused it or could not be reached');
    expect(text).toContain('host log has the details (message out-1)');
    expect(text).toContain('NOT delivered');
  });

  it('truncates long text', () => {
    const text = deliveryFailureText(out({ text: 'x'.repeat(500) }), 'other', 'telegram');
    expect(text).toContain(`"${'x'.repeat(120)}…"`);
    expect(text).not.toContain('x'.repeat(121));
  });

  it('describes operations and unparseable content', () => {
    expect(deliveryFailureText(out({ operation: 'edit' }), 'rejected', 'slack')).toContain('(edit operation)');
    expect(deliveryFailureText({ id: 'out-1', content: 'not json' }, 'other', null)).toContain(
      'your message (a message)',
    );
  });

  it('says "do not resend" only where a resend cannot work', () => {
    const forbids = (category: DeliveryFailureCategory) =>
      deliveryFailureText(out({ text: 'hi' }), category, 'slack').includes('do not resend');
    expect(forbids('not_connected')).toBe(true);
    expect(forbids('not_authorised')).toBe(true);
    expect(forbids('rejected')).toBe(false);
    expect(forbids('unconfirmed')).toBe(false);
    expect(forbids('other')).toBe(false);
  });

  it('does not claim an unconfirmed send was lost', () => {
    const text = deliveryFailureText(out({ text: 'hi' }), 'unconfirmed', 'slack');
    expect(text).toContain('NOT confirmed as delivered');
    expect(text).toContain('may still have arrived');
    expect(text).not.toContain('NOT delivered');
  });
});

describe('classifyDeliveryFailure', () => {
  it('maps host-side and adapter errors to fixed categories', () => {
    const tg = { channelType: 'telegram' };
    expect(classifyDeliveryFailure(tg, new DeliveryTargetError('not_connected', 'detached'))).toBe('not_connected');
    expect(classifyDeliveryFailure(tg, new DeliveryTargetError('not_authorised', 'no destination'))).toBe(
      'not_authorised',
    );
    expect(classifyDeliveryFailure(tg, new MissingChannelAdapterError('telegram'))).toBe('not_connected');
    expect(classifyDeliveryFailure({ channelType: 'agent' }, new GuardDenyError('no'))).toBe('not_authorised');
    expect(classifyDeliveryFailure(tg, new DeliveryUnconfirmedError())).toBe('unconfirmed');
    expect(classifyDeliveryFailure(tg, new Error('Bad Request: chat not found'))).toBe('rejected');
    expect(classifyDeliveryFailure({ channelType: 'agent' }, new Error('no route'))).toBe('other');
    expect(classifyDeliveryFailure(tg, 'thrown string')).toBe('other');
  });
});

describe('shouldNoticeDeliveryFailure', () => {
  it('skips host-handled rows, question cards, reactions and failure notices', () => {
    const notices = (kind: string, content: unknown) =>
      shouldNoticeDeliveryFailure({ kind, content: JSON.stringify(content) });
    expect(notices('chat', { text: 'hi' })).toBe(true);
    expect(notices('chat', { operation: 'edit', text: 'hi' })).toBe(true);
    expect(notices('system', { action: 'x' })).toBe(false);
    expect(notices('task_log', { text: 'hi' })).toBe(false);
    expect(notices('chat', { type: 'ask_question', questionId: 'q1' })).toBe(false);
    expect(notices('chat', { operation: 'reaction', emoji: 'eyes' })).toBe(false);
    expect(notices('chat', { text: 'Incorrect API key', failureNotice: true })).toBe(false);
  });
});
