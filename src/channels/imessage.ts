/**
 * iMessage channel adapter — one channel, two pluggable backends
 * (skill-installed via /add-imessage). The factory picks a backend from
 * config; only one is ever active per install. Both run through the same
 * native Spectrum adapter below; they differ only in the provider package and
 * in what that provider supports.
 *
 *   - local   — `@spectrum-ts/imessage-local`, reading THIS Mac's signed-in
 *               iMessage account (chat.db via `@photon-ai/imessage-kit`;
 *               macOS + Full Disk Access). Selected when IMESSAGE_ENABLED is
 *               truthy. No credentials, no network.
 *   - hosted  — `spectrum-ts`, connecting to iMessage through Photon's
 *               managed Spectrum platform. Selected when PHOTON_PROJECT_ID /
 *               PHOTON_PROJECT_SECRET are set.
 *
 * Set IMESSAGE_BACKEND=local|hosted to force one when both are configured.
 *
 * Unlike Hermes (whose gateway is Python and therefore needs a Node sidecar
 * to run the SDK), NanoClaw's host is already Node, so the SDK runs
 * in-process — no sidecar, no loopback HTTP, no extra supervised subprocess.
 * Like Discord/Slack it is a persistent-connection channel — no webhook, no
 * public URL, no signing secret:
 *   - Inbound:  the SDK's `app.messages` async iterator yields
 *               `[space, message]` pairs (hosted: a gRPC stream to Photon;
 *               local: a chat.db watcher). We normalize each to an
 *               InboundMessage and hand it to the router. The consumer loop
 *               re-subscribes with capped backoff if the stream ends/errors.
 *   - Outbound: `deliver()` resolves the target space (a DM by its address,
 *               or a group by its space id) and calls `space.send(...)`.
 *
 * The local provider is narrower than the hosted one: no markdown, read
 * receipts, typing indicators or outbound tapbacks. The adapter checks the
 * backend before using those, so local replies go out as plain text and
 * reactions are dropped with a warning instead of failing delivery.
 *
 * Hosted credentials come from `.env` (host-side; never enters a container):
 *   PHOTON_PROJECT_ID       — the Spectrum project id (SDK `projectId`)
 *   PHOTON_PROJECT_SECRET   — the project secret
 * Both are provisioned frictionlessly by `scripts/photon-setup.ts`
 * (`/add-imessage`), which runs Photon's device-login flow and creates the
 * project, secret, user, and iMessage line for you.
 *
 * Neither backend's packages are imported at module load: the SDK loads via a
 * runtime dynamic import in setup(), so the channel barrel evaluates (and this
 * module registers) even when neither is installed. The factory returns an
 * adapter only when a backend is configured, and setup() throws a clear
 * "run /add-imessage" error if the selected backend's SDK is missing.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { isSafeAttachmentName } from '../attachment-safety.js';
import { readEnvFile } from '../env.js';
import { log } from '../log.js';
import { normalizeOptions, type NormalizedOption } from './ask-question.js';
import { registerChannelAdapter } from './channel-registry.js';
import type { ChannelAdapter, ChannelDefaults, ChannelSetup, InboundMessage, OutboundMessage } from './adapter.js';

// ---------------------------------------------------------------------------
// Minimal structural typings for the slice of `spectrum-ts` we consume.
//
// We intentionally do not `import` from 'spectrum-ts' at type level: the
// package is installed on demand by /add-imessage, and the barrel must typecheck and
// the barrel must evaluate without it. These interfaces mirror the shapes the
// SDK returns (see the Hermes sidecar for the reference usage against v11).
// ---------------------------------------------------------------------------

/** A content node on an inbound message (text / media / group / reaction). */
export interface SpectrumContent {
  type: string;
  text?: string;
  id?: string | null;
  name?: string | null;
  mimeType?: string | null;
  size?: number | null;
  duration?: number;
  items?: Array<{ id?: string | null; content?: SpectrumContent }>;
  /** Inner content of a `reply` (an inline thread reply). */
  content?: SpectrumContent;
  emoji?: string;
  target?: { id?: string | null; direction?: string; content?: SpectrumContent } | null;
  read?: () => Promise<Uint8Array>;
}

/** Handle returned by `target.react(emoji)` — retractable via unsend(). */
export interface SpectrumReactionHandle {
  id?: string | null;
  unsend?: () => Promise<void>;
}

/** A resolved inbound message target, used for reactions. */
export interface SpectrumTargetMessage {
  id?: string | null;
  direction?: string;
  sender?: { id?: string | null } | null;
  content?: SpectrumContent;
  react?: (emoji: string) => Promise<SpectrumReactionHandle | undefined>;
}

/** A conversation surface (a DM or a group). */
export interface SpectrumSpace {
  id?: string;
  type?: string; // "dm" | "group"
  phone?: string | null;
  send: (builder: unknown) => Promise<{ id?: string | null } | undefined>;
  getMessage?: (id: string) => Promise<SpectrumTargetMessage | undefined>;
}

/** An inbound message off the `app.messages` stream. */
export interface SpectrumMessage {
  id?: string | null;
  direction?: string; // "inbound" | "outbound"
  platform?: string;
  sender?: { id?: string | null } | null;
  space?: SpectrumSpace;
  content?: SpectrumContent;
  timestamp?: Date | string | null;
}

/** The running Spectrum app. */
export interface SpectrumApp {
  messages: AsyncIterable<[SpectrumSpace, SpectrumMessage]>;
  stop: () => Promise<void>;
}

/** The `spectrum-ts` module surface we use. */
export interface SpectrumModule {
  Spectrum: (opts: {
    /** Hosted only; the local provider runs without a Photon project. */
    projectId?: string;
    projectSecret?: string;
    /** spectrum-ts 10–11 (hosted) take `platforms`… */
    platforms?: unknown[];
    /** …and @spectrum-ts/core 12 (local) takes `providers`. */
    providers?: unknown[];
    options?: Record<string, unknown>;
    telemetry?: boolean;
  }) => Promise<SpectrumApp>;
  text: (s: string) => unknown;
  markdown: (s: string) => unknown;
  typing: (state: 'start' | 'stop') => unknown;
  read: (message: SpectrumMessage) => unknown;
  attachment: (filePath: string, opts?: { name?: string; mimeType?: string }) => unknown;
  voice: (filePath: string, opts?: { name?: string; mimeType?: string }) => unknown;
}

/** The iMessage provider surface we use (`spectrum-ts/providers/imessage` or `@spectrum-ts/imessage-local`). */
export interface ImessageProvider {
  config: () => unknown;
  (app: SpectrumApp): {
    space: {
      create: (target: string) => Promise<SpectrumSpace>;
      get: (id: string) => Promise<SpectrumSpace | undefined>;
    };
  };
}

/** Loaded SDK bundle. */
export interface PhotonSdk {
  spectrum: SpectrumModule;
  imessage: ImessageProvider;
}

/** Injection seam — tests supply a fake SDK; production dynamically imports. */
export type SpectrumLoader = () => Promise<PhotonSdk>;

const defaultLoader: SpectrumLoader = async () => {
  // Non-literal specifiers keep tsc from resolving (and failing on) a module
  // that may not be installed. Node resolves the bare specifier + subpath
  // export at runtime once /add-imessage has installed spectrum-ts.
  const spectrumSpec: string = 'spectrum-ts';
  const imessageSpec: string = 'spectrum-ts/providers/imessage';
  const spectrum = (await import(spectrumSpec)) as unknown as SpectrumModule;
  const providerMod = (await import(imessageSpec)) as unknown as { imessage: ImessageProvider };
  return { spectrum, imessage: providerMod.imessage };
};

const localLoader: SpectrumLoader = async () => {
  // Same non-literal specifiers as above; /add-imessage (Local) installs both.
  const coreSpec: string = '@spectrum-ts/core';
  const providerSpec: string = '@spectrum-ts/imessage-local';
  const spectrum = (await import(coreSpec)) as unknown as SpectrumModule;
  const providerMod = (await import(providerSpec)) as unknown as { localIMessage: ImessageProvider };
  return { spectrum, imessage: providerMod.localIMessage };
};

// ---------------------------------------------------------------------------
// Config + constants
// ---------------------------------------------------------------------------

interface PhotonCommonConfig {
  /** Send agent replies as markdown (iMessage renders it natively). Default true. Ignored by local. */
  markdown: boolean;
  /** Spectrum SDK telemetry. Default false. */
  telemetry: boolean;
  /** Cap on inbound attachment bytes we read + inline for inbox staging. Default 20 MB. */
  maxInlineAttachmentBytes: number;
}

/** Hosted (Photon) when `backend` is omitted; local needs no credentials. */
export type PhotonConfig = PhotonCommonConfig &
  ({ backend?: 'hosted'; projectId: string; projectSecret: string } | { backend: 'local' });

const DEFAULT_MAX_INLINE_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const RECONNECT_BACKOFF_START_MS = 1000;
const RECONNECT_BACKOFF_MAX_MS = 30_000;
const SPACE_CACHE_MAX = 2048;
const PENDING_QUESTIONS_MAX = 64;
const OUTBOUND_TEXT_CHUNK = 4000;

const REACTION_EMOJI_ALIASES: Record<string, string> = {
  thumbs_up: '👍',
  '+1': '👍',
  thumbs_down: '👎',
  '-1': '👎',
  heart: '❤️',
  laugh: '😂',
  joy: '😂',
  exclamation: '‼️',
  question: '❓',
  eyes: '👀',
  white_check_mark: '✅',
  check: '✅',
};

// Photon represents a DM chat id either as a bare E.164 number or as the
// iMessage chat GUID `any;-;+15551234567`. Both address the same DM and
// `space.create` accepts the bare number, so we normalize to the number.
const E164_RE = /^\+\d{6,15}$/;
const DM_CHAT_GUID_RE = /^any;-;(\+\d{6,15})$/;

// Local chat.db DM guids carry the chat's service (`iMessage;-;+1555…`,
// `SMS;-;…`, `any;-;…` on macOS 26) and may address an email as well as a
// phone. The address alone identifies the DM: the provider's `space.create`
// rebuilds the guid and imessage-kit picks the service on send. So local DMs
// are keyed on the bare address, the same id ensureUserDm derives from a
// user's handle.
const LOCAL_DM_CHAT_GUID_RE = /^(?:any|iMessage|SMS|RCS);-;(.+)$/;

const MIME_EXT: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/ogg': '.ogg',
  'audio/x-caf': '.caf',
  'application/pdf': '.pdf',
};

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit testing)
// ---------------------------------------------------------------------------

/** Extract the bare E.164 phone a space id addresses, or null. */
export function phoneTargetFromSpaceId(spaceId: string | null | undefined): string | null {
  if (typeof spaceId !== 'string') return null;
  if (E164_RE.test(spaceId)) return spaceId;
  const m = spaceId.match(DM_CHAT_GUID_RE);
  return m ? m[1] : null;
}

/**
 * The bare address (phone or email) a local DM guid or platform id addresses,
 * or null for a group guid.
 */
export function localDmAddress(id: string | null | undefined): string | null {
  if (typeof id !== 'string' || !id) return null;
  const m = id.match(LOCAL_DM_CHAT_GUID_RE);
  if (m) return m[1];
  return id.includes(';') ? null : id;
}

/**
 * Local counterpart of resolveSpaceIdentity: DMs use the bare address, groups
 * the chat guid (which the provider's `space.get` accepts as-is).
 */
export function resolveLocalSpaceIdentity(
  space: SpectrumSpace | undefined,
  message: SpectrumMessage,
): { platformId: string; isGroup: boolean } | null {
  const id = space?.id ?? message.space?.id ?? null;
  const isGroup = (space?.type ?? message.space?.type) === 'group';
  if (isGroup) return id ? { platformId: id, isGroup: true } : null;
  const platformId = localDmAddress(id) ?? message.sender?.id ?? null;
  return platformId ? { platformId, isGroup: false } : null;
}

/**
 * Resolve the stable NanoClaw platform id + group flag for a message.
 * DMs use the counterpart's E.164 number (addressable via space.create);
 * groups use the opaque Spectrum space id.
 */
export function resolveSpaceIdentity(
  space: SpectrumSpace | undefined,
  message: SpectrumMessage,
): { platformId: string; isGroup: boolean } | null {
  const id = space?.id ?? message.space?.id ?? null;
  const type = space?.type ?? message.space?.type ?? 'dm';
  const phone = space?.phone ?? message.space?.phone ?? null;
  const isGroup = type === 'group';
  if (isGroup) {
    if (!id) return null;
    return { platformId: id, isGroup: true };
  }
  const dmPhone = (phone && E164_RE.test(phone) ? phone : null) ?? phoneTargetFromSpaceId(id);
  const platformId = dmPhone ?? id;
  if (!platformId) return null;
  return { platformId, isGroup: false };
}

/** Normalize an option label to a slash command: "Approve" → "/approve". */
export function optionToCommand(option: string): string {
  return '/' + option.toLowerCase().replace(/\s+/g, '-');
}

/** Convert NanoClaw's cross-channel emoji shortcodes to values iMessage accepts. */
export function photonReactionEmoji(emoji: string): string {
  return REACTION_EMOJI_ALIASES[emoji] ?? emoji;
}

/** Remove the router's per-agent namespace before resolving a Photon message. */
export function photonReactionTargetId(messageId: string): string {
  return messageId.replace(/:ag-[A-Za-z0-9-]+$/, '');
}

/** Outbound types spectrum-ts cannot infer from the extension (mime-types has no entry). */
const OUTBOUND_MIME: Record<string, string> = {
  '.mobileconfig': 'application/x-apple-aspen-config',
};

/**
 * Build an outbound attachment. spectrum-ts infers the MIME type from the
 * file name and throws when it has none, so known gaps get an explicit type
 * and anything else still unresolvable is sent as a generic file.
 */
export function attachmentBuilder(sdk: PhotonSdk, filePath: string, name: string): unknown {
  const mimeType = OUTBOUND_MIME[path.extname(name).toLowerCase()];
  try {
    return sdk.spectrum.attachment(filePath, mimeType ? { name, mimeType } : { name });
  } catch (err) {
    if (!(err instanceof Error) || !/resolve MIME type/i.test(err.message)) throw err;
    return sdk.spectrum.attachment(filePath, { name, mimeType: 'application/octet-stream' });
  }
}

/** Pick a safe on-disk filename for an inbound attachment. */
export function attachmentFilename(content: SpectrumContent): string {
  const raw = content.name ?? undefined;
  if (raw && isSafeAttachmentName(raw)) return raw;
  const ext = (content.mimeType && MIME_EXT[content.mimeType]) || (content.type === 'voice' ? '.caf' : '');
  const stem = content.type === 'voice' ? 'voice' : content.type === 'attachment' ? 'attachment' : 'media';
  const id = (content.id ?? '').replace(/[^A-Za-z0-9._-]/g, '') || String(Date.now());
  return `${stem}-${id}${ext}`;
}

/** Split long outbound text on line boundaries so a huge reply isn't truncated. */
export function chunkText(text: string, limit = OUTBOUND_TEXT_CHUNK): string[] {
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf('\n', limit);
    if (cut <= 0) cut = remaining.lastIndexOf(' ', limit);
    if (cut <= 0) cut = limit;
    chunks.push(remaining.slice(0, cut).trimEnd());
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining.length > 0) chunks.push(remaining);
  return chunks;
}

/**
 * A downloaded inbound attachment, carried as base64 `data`. The host stages
 * the bytes into the session's inbox and rewrites the entry to a `localPath`
 * — the adapter itself never touches disk.
 */
export interface PhotonAttachment {
  type: string;
  name: string;
  mimeType?: string;
  size: number;
  data: string;
}

const MEDIA_READ_ATTEMPTS = 3;
const MEDIA_READ_RETRY_BASE_MS = 500;

/**
 * Read a media node's bytes, retrying transient stream failures. Large reads
 * (live photos especially) can die mid-transfer with ECONNRESET / gRPC
 * RST_STREAM; a fresh read usually succeeds. Exported for unit testing.
 */
export async function readMediaWithRetry(
  content: SpectrumContent,
  opts: { attempts?: number; baseDelayMs?: number } = {},
): Promise<Uint8Array> {
  const attempts = opts.attempts ?? MEDIA_READ_ATTEMPTS;
  const baseDelayMs = opts.baseDelayMs ?? MEDIA_READ_RETRY_BASE_MS;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await content.read!();
    } catch (err) {
      lastErr = err;
      if (attempt < attempts) {
        log.warn('Photon: attachment read failed — retrying', { type: content.type, attempt, err });
        await new Promise((r) => setTimeout(r, baseDelayMs * attempt));
      }
    }
  }
  throw lastErr;
}

/** Extracted, normalized inbound payload built from a Spectrum message. */
export interface NormalizedInbound {
  text: string;
  attachments: PhotonAttachment[];
  failures: string[];
  isReaction: boolean;
  /** Set when the message is an inline reply: the quoted message's id, and its text when the provider included it. */
  replyTo?: { id: string; text?: string; direction?: string };
}

/**
 * Walk a Spectrum content node into agent-visible text + downloaded
 * attachments. `readMedia` is injected (the adapter reads bytes into base64;
 * tests stub it) and returns the payload the host stages into the inbox.
 */
export async function normalizeContent(
  content: SpectrumContent | undefined,
  readMedia: (content: SpectrumContent) => Promise<PhotonAttachment | null>,
  out: NormalizedInbound,
): Promise<void> {
  if (!content || typeof content !== 'object') return;
  if (content.type === 'text') {
    if (content.text) out.text = out.text ? `${out.text}\n${content.text}` : content.text;
    return;
  }
  if (content.type === 'attachment' || content.type === 'voice') {
    const saved = await readMedia(content);
    if (saved) out.attachments.push(saved);
    else out.failures.push(content.type === 'voice' ? 'voice message' : 'attachment');
    return;
  }
  if (content.type === 'group') {
    for (const item of content.items ?? []) {
      await normalizeContent(item?.content, readMedia, out);
    }
    return;
  }
  if (content.type === 'reply') {
    // Inline thread replies wrap the real content; unwrap it and keep the
    // quoted message's id (plus its text, when the provider resolved it).
    const id = content.target?.id;
    if (id) {
      const text = quotedText(content.target?.content);
      const direction = content.target?.direction;
      out.replyTo = { id, ...(text && { text }), ...(direction && { direction }) };
    }
    await normalizeContent(content.content, readMedia, out);
    return;
  }
  if (content.type === 'reaction') {
    const emoji = content.emoji || '';
    if (emoji) {
      out.isReaction = true;
      const marker = `reaction:added:${emoji}`;
      out.text = out.text ? `${out.text}\n${marker}` : marker;
    }
    return;
  }
}

/** Text of a quoted message, without downloading its media. */
export function quotedText(content: SpectrumContent | undefined): string {
  if (!content || typeof content !== 'object') return '';
  if (content.type === 'text') return content.text ?? '';
  if (content.type === 'attachment' || content.type === 'voice')
    return `[${content.type === 'voice' ? 'voice message' : 'attachment'}]`;
  if (content.type === 'group') {
    return (content.items ?? [])
      .map((i) => quotedText(i?.content))
      .filter(Boolean)
      .join('\n');
  }
  if (content.type === 'reply') return quotedText(content.content);
  return '';
}

/** Append a visible note for media that failed to download. */
export function appendMediaFailureNote(text: string, failures: string[]): string {
  if (failures.length === 0) return text;
  const note = failures.map((t) => `[${t} could not be downloaded]`).join(' ');
  return text ? `${text}\n${note}` : note;
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export function createPhotonAdapter(
  config: PhotonConfig,
  deps: { loadSpectrum?: SpectrumLoader } = {},
): ChannelAdapter {
  const local = config.backend === 'local';
  const loadSpectrum = deps.loadSpectrum ?? (local ? localLoader : defaultLoader);
  // The local provider sends text, attachments and contacts only (no markdown,
  // read receipts, typing or tapbacks); it throws UnsupportedError for the rest.
  const useMarkdown = config.markdown && !local;

  let app: SpectrumApp | null = null;
  let sdk: PhotonSdk | null = null;
  let im: ReturnType<ImessageProvider> | null = null;
  let setupConfig: ChannelSetup;
  let connected = false;
  let shuttingDown = false;

  // Space cache keyed by platform id (phone or group id) — avoids a
  // create/get round trip on every outbound to a recently-seen conversation.
  const spaceCache = new Map<string, SpectrumSpace>();

  // Pending ask_user_question by platformId → { questionId, options }.
  // The user answers by replying with a slash command (iMessage has no buttons).
  const pendingQuestions = new Map<string, { questionId: string; options: NormalizedOption[] }>();

  // Answers the host is still deciding, by platformId: the tail of that chat's queue.
  const answersInFlight = new Map<string, Promise<void>>();

  function cacheSpace(key: string, space: SpectrumSpace): void {
    if (!key || !space) return;
    if (spaceCache.has(key)) spaceCache.delete(key);
    spaceCache.set(key, space);
    if (spaceCache.size > SPACE_CACHE_MAX) {
      const oldest = spaceCache.keys().next().value;
      if (oldest !== undefined) spaceCache.delete(oldest);
    }
  }

  function rememberInboundSpace(space: SpectrumSpace | undefined, platformId: string): void {
    if (!space) return;
    cacheSpace(platformId, space);
    if (space.id) cacheSpace(space.id, space);
  }

  async function resolveSpace(platformId: string): Promise<SpectrumSpace> {
    const cached = spaceCache.get(platformId);
    if (cached) return cached;
    if (!im) throw new Error('Photon adapter not connected');

    const dmTarget = local ? localDmAddress(platformId) : phoneTargetFromSpaceId(platformId);
    let space: SpectrumSpace | undefined;
    if (dmTarget) {
      try {
        space = await im.space.create(dmTarget);
      } catch (err) {
        log.debug('Photon: phone → DM space.create failed', { platformId, err });
      }
    }
    if (!space) {
      try {
        space = await im.space.get(platformId);
      } catch (err) {
        log.debug('Photon: space.get failed', { platformId, err });
      }
    }
    if (!space) throw new Error(`Photon: unable to resolve space for ${platformId}`);
    cacheSpace(platformId, space);
    if (space.id) cacheSpace(space.id, space);
    return space;
  }

  /**
   * Read an inbound media node into a base64 payload. The adapter never
   * writes to disk itself — the host stages `data` into the session's inbox
   * (session-manager `extractAttachmentFiles`) and rewrites it to a
   * `localPath` the container can read.
   */
  async function readMedia(content: SpectrumContent): Promise<PhotonAttachment | null> {
    if (typeof content.read !== 'function') return null;
    if (typeof content.size === 'number' && content.size > config.maxInlineAttachmentBytes) {
      log.warn('Photon: inbound attachment over inline cap, skipping', {
        size: content.size,
        cap: config.maxInlineAttachmentBytes,
      });
      return null;
    }
    let bytes: Uint8Array;
    try {
      bytes = await readMediaWithRetry(content);
    } catch (err) {
      log.warn('Photon: failed to read inbound attachment bytes', { type: content.type, err });
      return null;
    }
    if (bytes.length > config.maxInlineAttachmentBytes) {
      log.warn('Photon: inbound attachment over inline cap after read, skipping', { size: bytes.length });
      return null;
    }
    const filename = attachmentFilename(content);
    log.info('Photon: media received', { type: content.type, filename, size: bytes.length });
    return {
      type: content.type === 'voice' ? 'voice' : 'attachment',
      name: filename,
      ...(content.mimeType ? { mimeType: content.mimeType } : {}),
      size: bytes.length,
      data: Buffer.from(bytes).toString('base64'),
    };
  }

  /**
   * Hands an answer to the host and finishes it (close, confirm) off the inbound
   * loop: the host may take its time, and one slow answer must not hold every
   * chat. Answers in one chat still reach the host one at a time, in order.
   */
  function answerQuestion(
    platformId: string,
    pending: { questionId: string; options: NormalizedOption[] },
    matched: NormalizedOption,
    sender: string,
  ): void {
    const run = async (): Promise<void> => {
      // An answer queued behind one that closed or replaced its question was
      // typed for options no longer shown, and the host would act on it again.
      if (pendingQuestions.get(platformId) !== pending) return;
      // Confirmed only once the host accepts it. A refused answer, or one that
      // decided nothing, keeps the question open (no private reply here, so nothing is sent).
      const result: unknown = await setupConfig.onAction(pending.questionId, matched.value, sender);
      // A core from before click outcomes returns nothing: answered as before.
      const outcome = result === undefined ? 'accepted' : result;
      const closes = outcome === 'accepted' || outcome === 'closed';
      if (closes && pendingQuestions.get(platformId) === pending) pendingQuestions.delete(platformId);
      if (outcome === 'accepted') {
        await deliverText(platformId, `${matched.selectedLabel}`).catch((err) =>
          log.debug('Photon: failed to confirm question answer', { err }),
        );
      }
    };
    const earlier = answersInFlight.get(platformId);
    // With nothing ahead of it, the host hears the answer before any later message.
    // One still waiting its turn when the adapter stops is dropped: the host stops too.
    const turn = earlier ? earlier.then(() => (shuttingDown ? undefined : run())) : run();
    const settled = turn.catch((err) =>
      log.error('Photon: error answering a question', { platformId, questionId: pending.questionId, err }),
    );
    answersInFlight.set(platformId, settled);
    void settled.then(() => {
      if (answersInFlight.get(platformId) === settled) answersInFlight.delete(platformId);
    });
  }

  async function handleInbound(space: SpectrumSpace, message: SpectrumMessage): Promise<void> {
    // Ignore our own outbound echoes. `direction` is only set on messages the
    // provider has classified; when absent we treat it as inbound.
    if (message.direction && message.direction !== 'inbound') return;

    const identity = local ? resolveLocalSpaceIdentity(space, message) : resolveSpaceIdentity(space, message);
    if (!identity) {
      log.debug('Photon: could not resolve space identity, dropping message');
      return;
    }
    const { platformId, isGroup } = identity;
    rememberInboundSpace(space, platformId);

    // Remote iMessage marks the whole chat read. Keep this best-effort so a
    // transient receipt failure never prevents the message from reaching the agent.
    if (sdk && !local) {
      try {
        await space.send(sdk.spectrum.read(message));
      } catch (err) {
        log.debug('Photon: failed to mark inbound message read', { platformId, messageId: message.id, err });
      }
    }

    const out: NormalizedInbound = { text: '', attachments: [], failures: [], isReaction: false };
    await normalizeContent(message.content, readMedia, out);
    const text = appendMediaFailureNote(out.text, out.failures);

    // Nothing usable (empty protocol frame, unsupported content) — drop.
    if (!text && out.attachments.length === 0) return;

    const sender = message.sender?.id ?? platformId;
    const senderName = sender;
    const replyTo = out.replyTo ? await resolveReplyTo(space, out.replyTo, isGroup ? undefined : sender) : undefined;
    const ts = message.timestamp;
    const timestamp = ts instanceof Date ? ts.toISOString() : ts ? String(ts) : new Date().toISOString();

    setupConfig.onMetadata(platformId, undefined, isGroup);

    // A pending ask_user_question answered by a slash-command reply routes to
    // onAction instead of waking the agent with the raw "/approve" text.
    const pending = pendingQuestions.get(platformId);
    if (pending && text.trim().startsWith('/')) {
      const cmd = text.trim().toLowerCase();
      const matched = pending.options.find((o) => optionToCommand(o.label) === cmd);
      if (matched) {
        answerQuestion(platformId, pending, matched, sender);
        return;
      }
    }

    const inbound: InboundMessage = {
      id: message.id || `photon-${Date.now()}`,
      kind: 'chat',
      // DMs are addressed to the bot by definition → platform-confirmed mention
      // so the router auto-engages / creates an approval-gated messaging group.
      // In groups we leave it undefined and let the router fall back to
      // agent-name text matching (iMessage groups carry no structured mention).
      isMention: isGroup ? undefined : true,
      isGroup,
      content: {
        text,
        sender,
        senderId: `imessage:${sender}`,
        senderName,
        isGroup,
        ...(out.attachments.length > 0 && { attachments: out.attachments }),
        ...(replyTo && { replyTo }),
      },
      timestamp,
    };
    await setupConfig.onInbound(platformId, null, inbound);
    log.info('Photon message received', { platformId, isGroup });
  }

  /**
   * Shape an inline reply for the agent-runner formatter, which renders a
   * <quoted_message> only when both sender and text are set. When the
   * provider gave only the target id, look the message up in its space.
   */
  async function resolveReplyTo(
    space: SpectrumSpace,
    quoted: { id: string; text?: string; direction?: string },
    dmPeer: string | undefined,
  ): Promise<{ id: string; sender?: string; text?: string }> {
    let target: SpectrumTargetMessage | undefined;
    if (!quoted.text || !quoted.direction) {
      try {
        target = await space.getMessage?.(quoted.id);
      } catch (err) {
        // Not every provider can look messages up; the reply still goes through.
        log.debug('Photon: could not look up quoted message', { messageId: quoted.id, err });
      }
    }
    const text = quoted.text || quotedText(target?.content);
    const direction = target?.direction ?? quoted.direction;
    // Our own sends carry no useful sender id; "you" reads as the agent's own
    // message. An inbound message in a DM can only be from the other person.
    const sender =
      direction === 'outbound' ? 'you' : (target?.sender?.id ?? (direction === 'inbound' ? dmPeer : undefined));
    return { id: quoted.id, ...(text && { text }), ...(sender && { sender }) };
  }

  /** The re-subscribing inbound consumer loop. */
  async function consumeInbound(): Promise<void> {
    let backoff = RECONNECT_BACKOFF_START_MS;
    while (!shuttingDown) {
      try {
        if (!app) return;
        for await (const [space, message] of app.messages) {
          backoff = RECONNECT_BACKOFF_START_MS;
          try {
            await handleInbound(space, message);
          } catch (err) {
            log.error('Photon: error handling inbound message', { err });
          }
        }
        if (shuttingDown) return;
        log.warn('Photon: inbound stream ended — re-subscribing');
      } catch (err) {
        if (shuttingDown) return;
        log.error('Photon: inbound stream errored — restarting', { err });
      }
      await new Promise((r) => setTimeout(r, backoff + Math.random() * backoff * 0.2));
      backoff = Math.min(backoff * 2, RECONNECT_BACKOFF_MAX_MS);
    }
  }

  /** Send plain-or-markdown text (chunked) to a resolved space. */
  async function deliverText(platformId: string, text: string): Promise<string | undefined> {
    if (!sdk) return undefined;
    const space = await resolveSpace(platformId);
    const chunks = chunkText(text);
    let firstId: string | undefined;
    for (let i = 0; i < chunks.length; i++) {
      const builder = useMarkdown ? sdk.spectrum.markdown(chunks[i]) : sdk.spectrum.text(chunks[i]);
      const result = await space.send(builder);
      if (i === 0) firstId = result?.id ?? undefined;
    }
    return firstId;
  }

  const adapter: ChannelAdapter = {
    name: 'imessage',
    channelType: 'imessage',
    supportsThreads: false,

    async setup(hostConfig: ChannelSetup): Promise<void> {
      setupConfig = hostConfig;

      try {
        sdk = await loadSpectrum();
      } catch (err) {
        const install = local
          ? '`pnpm install @spectrum-ts/core@12.16.0 @spectrum-ts/imessage-local@12.16.0`'
          : '`pnpm install spectrum-ts@11.0.0`';
        throw new Error(
          `iMessage (${local ? 'local' : 'hosted'}): the Spectrum SDK is not installed. Run /add-imessage ` +
            `(or ${install}) to enable the channel.`,
          { cause: err },
        );
      }

      const options = { flattenGroups: true };
      app =
        config.backend === 'local'
          ? await sdk.spectrum.Spectrum({ providers: [sdk.imessage.config()], options, telemetry: config.telemetry })
          : await sdk.spectrum.Spectrum({
              projectId: config.projectId,
              projectSecret: config.projectSecret,
              platforms: [sdk.imessage.config()],
              options,
              telemetry: config.telemetry,
            });
      im = sdk.imessage(app);
      connected = true;

      // Fire-and-forget: the consumer loop owns its own reconnect lifecycle.
      void consumeInbound();

      if (config.backend === 'local') log.info('iMessage (local) channel connected');
      else log.info('Photon channel connected', { projectId: config.projectId });
    },

    async teardown(): Promise<void> {
      shuttingDown = true;
      connected = false;
      const current = app;
      app = null;
      im = null;
      if (current) {
        try {
          await Promise.race([current.stop(), new Promise((resolve) => setTimeout(resolve, 3000))]);
        } catch (err) {
          log.debug('Photon: app.stop() failed', { err });
        }
      }
      log.info(local ? 'iMessage (local) channel disconnected' : 'Photon channel disconnected');
    },

    isConnected(): boolean {
      return connected;
    },

    async deliver(platformId: string, _threadId: string | null, message: OutboundMessage): Promise<string | undefined> {
      if (!sdk) return undefined;
      // Delivery normally passes an object; tolerate a bare string too.
      if (typeof message.content === 'string') {
        return message.content ? deliverText(platformId, message.content) : undefined;
      }
      const content = (message.content ?? {}) as Record<string, unknown>;

      // ask_user_question → text + slash-command replies (no iMessage buttons).
      if (content.type === 'ask_question' && content.questionId && content.options) {
        const questionId = content.questionId as string;
        const title = content.title as string;
        const question = content.question as string;
        if (!title) {
          log.error('Photon: ask_question missing required title — skipping', { questionId });
          return undefined;
        }
        const options: NormalizedOption[] = normalizeOptions(content.options as never);
        const lines = options.map((o) => `  ${optionToCommand(o.label)} — ${o.label}`).join('\n');
        const body = `${useMarkdown ? `**${title}**` : title}\n\n${question}\n\nReply with:\n${lines}`;
        const msgId = await deliverText(platformId, body);
        pendingQuestions.set(platformId, { questionId, options });
        if (pendingQuestions.size > PENDING_QUESTIONS_MAX) {
          const oldest = pendingQuestions.keys().next().value;
          if (oldest !== undefined) pendingQuestions.delete(oldest);
        }
        return msgId;
      }

      // Reaction (tapback) on a prior message.
      if (content.operation === 'reaction' && content.messageId && content.emoji) {
        const messageId = photonReactionTargetId(content.messageId as string);
        const emoji = photonReactionEmoji(content.emoji as string);
        if (local) {
          // Permanent, not transient: throwing would only burn delivery retries.
          log.warn('iMessage (local): tapbacks are not supported by the local provider — dropping reaction', {
            platformId,
            messageId,
            emoji,
          });
          return undefined;
        }
        try {
          const space = await resolveSpace(platformId);
          const target = await space.getMessage?.(messageId);
          if (!target?.react) {
            throw new Error(`Photon message not found or cannot be reacted to: ${messageId}`);
          }
          await target.react(emoji);
        } catch (err) {
          log.error('Photon: failed to send reaction', { platformId, messageId, emoji, err });
          throw err;
        }
        return undefined;
      }

      const rawText = (content.markdown as string) || (content.text as string) || '';
      const files = message.files ?? [];

      // Files first so a caption lands beneath the media in the chat. iMessage
      // runs on a dedicated line here, so replies are not name-prefixed.
      if (files.length > 0) {
        await deliverFiles(platformId, files);
      }
      if (rawText) {
        return deliverText(platformId, rawText);
      }
      return undefined;
    },

    async setTyping(platformId: string): Promise<void> {
      // The local provider has no typing indicator (it ignores the content).
      if (!sdk || !connected || local) return;
      try {
        const space = await resolveSpace(platformId);
        await space.send(sdk.spectrum.typing('start'));
      } catch (err) {
        log.debug('Photon: typing indicator failed', { platformId, err });
      }
    },
  };

  /** Send outbound file attachments via temp files spectrum-ts can read. */
  async function deliverFiles(platformId: string, files: NonNullable<OutboundMessage['files']>): Promise<void> {
    if (!sdk) return;
    const space = await resolveSpace(platformId);
    const failed: string[] = [];
    for (const file of files) {
      const safeName = file.filename.replace(/[/\\\0]/g, '_');
      const tempPath = path.join(
        os.tmpdir(),
        `photon-out-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeName}`,
      );
      try {
        fs.writeFileSync(tempPath, file.data);
        await space.send(attachmentBuilder(sdk, tempPath, file.filename));
      } catch (err) {
        log.error('Photon: failed to send attachment', { platformId, filename: file.filename, err });
        failed.push(file.filename);
      } finally {
        try {
          fs.unlinkSync(tempPath);
        } catch {
          /* best-effort temp cleanup */
        }
      }
    }
    // Throw so delivery counts the attempt and retries, instead of recording
    // a message whose attachment never left as delivered.
    if (failed.length > 0) {
      throw new Error(`Photon: ${failed.length} of ${files.length} attachment(s) failed to send: ${failed.join(', ')}`);
    }
  }

  return adapter;
}

// ---------------------------------------------------------------------------
// Self-registration — one `imessage` channel; the factory picks the backend
// ---------------------------------------------------------------------------

/**
 * iMessage exposes no group-mention metadata, so mentions are DM-only (a DM is
 * addressed to the bot by definition) and group wirings default to a
 * name-pattern trigger ({name} = agent group name). Local runs on the
 * operator's personal Apple ID — a shared identity where strangers DMing it
 * reach the human, not the bot — so auto-create stays 'strict'; hosted keeps
 * the same posture for unknown senders on the managed line.
 */
const IMESSAGE_DEFAULTS: ChannelDefaults = {
  dm: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'strict' },
  group: { engageMode: 'pattern', engagePattern: '\\b{name}\\b', threads: false, unknownSenderPolicy: 'strict' },
  mentions: 'dm-only',
};

function truthy(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test((value ?? '').trim());
}

type Backend = 'local' | 'hosted';

/**
 * Decide which backend (if any) is configured. An explicit IMESSAGE_BACKEND
 * wins; otherwise Photon credentials imply hosted and IMESSAGE_ENABLED implies
 * local. Returns null when neither is set (the channel stays dormant).
 */
function pickBackend(env: Record<string, string | undefined>): Backend | null {
  const explicit = (process.env.IMESSAGE_BACKEND ?? env.IMESSAGE_BACKEND ?? '').trim().toLowerCase();
  if (explicit === 'local' || explicit === 'hosted') return explicit;

  const hasPhoton =
    Boolean(process.env.PHOTON_PROJECT_ID ?? env.PHOTON_PROJECT_ID) &&
    Boolean(process.env.PHOTON_PROJECT_SECRET ?? env.PHOTON_PROJECT_SECRET);
  const localEnabled = truthy(process.env.IMESSAGE_ENABLED ?? env.IMESSAGE_ENABLED);

  if (hasPhoton && localEnabled) {
    log.warn(
      'iMessage: both Photon credentials and IMESSAGE_ENABLED are set — defaulting to the hosted ' +
        'backend. Set IMESSAGE_BACKEND=local|hosted to choose explicitly.',
    );
    return 'hosted';
  }
  if (hasPhoton) return 'hosted';
  if (localEnabled) return 'local';
  return null;
}

registerChannelAdapter('imessage', {
  factory: () => {
    const env = readEnvFile([
      'IMESSAGE_BACKEND',
      'IMESSAGE_ENABLED',
      'PHOTON_PROJECT_ID',
      'PHOTON_PROJECT_SECRET',
      'PHOTON_MARKDOWN',
      'PHOTON_TELEMETRY',
      'PHOTON_MAX_INLINE_ATTACHMENT_BYTES',
    ]);

    const backend = pickBackend(env);
    if (!backend) {
      log.debug(
        'iMessage: no backend configured — set PHOTON_PROJECT_ID/PHOTON_PROJECT_SECRET for hosted ' +
          'or IMESSAGE_ENABLED=true for local. Skipping channel.',
      );
      return null;
    }

    const maxInline =
      Number(process.env.PHOTON_MAX_INLINE_ATTACHMENT_BYTES || env.PHOTON_MAX_INLINE_ATTACHMENT_BYTES) ||
      DEFAULT_MAX_INLINE_ATTACHMENT_BYTES;

    if (backend === 'local') {
      if (os.platform() !== 'darwin') {
        log.warn("iMessage: the local backend reads this Mac's chat.db and requires macOS — skipping channel");
        return null;
      }
      return createPhotonAdapter({
        backend: 'local',
        markdown: false,
        telemetry: false,
        maxInlineAttachmentBytes: maxInline,
      });
    }

    // hosted (Photon)
    const projectId = process.env.PHOTON_PROJECT_ID || env.PHOTON_PROJECT_ID;
    const projectSecret = process.env.PHOTON_PROJECT_SECRET || env.PHOTON_PROJECT_SECRET;
    if (!projectId || !projectSecret) {
      log.debug('iMessage (hosted): PHOTON_PROJECT_ID / PHOTON_PROJECT_SECRET not set, skipping channel');
      return null;
    }
    const markdownRaw = process.env.PHOTON_MARKDOWN ?? env.PHOTON_MARKDOWN;
    return createPhotonAdapter({
      projectId,
      projectSecret,
      // Default on — iMessage renders markdown natively.
      markdown: markdownRaw === undefined ? true : markdownRaw !== 'false',
      telemetry: truthy(process.env.PHOTON_TELEMETRY ?? env.PHOTON_TELEMETRY),
      maxInlineAttachmentBytes: maxInline,
    });
  },
  defaults: IMESSAGE_DEFAULTS,
});
