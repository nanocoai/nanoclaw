import type {
  ContainerRecord,
  DestinationRecord,
  DirectOutboundWrite,
  InboundWrite,
  OutboundDelivery,
  ProcessingAckRecord,
  SessionRoutingRecord,
  TaskRecord as CanonicalTaskRecord,
  TaskWrite,
} from './model.js';

export type {
  ContainerRecord,
  DeliveryRecord,
  DestinationRecord,
  DirectOutboundWrite,
  InboundRecord,
  InboundStatus,
  InboundWrite,
  IsoTimestamp,
  OutboundDelivery,
  OutboundRecord,
  OutboundWrite,
  ProcessingAckRecord,
  ProcessingStatus,
  SessionRoutingRecord,
  StateRecord,
  TaskStatus,
  TaskWrite,
} from './model.js';

export interface MailboxSessionKey {
  agentGroupId: string;
  sessionId: string;
}

export type ProcessingAck = ProcessingAckRecord;
export type Destination = DestinationRecord;
export type SessionRouting = SessionRoutingRecord;
export type InboundMessage = InboundWrite;
export type DirectOutboundMessage = DirectOutboundWrite;

export interface MessageRetry {
  id: string;
  tries: number;
  processAfter: string | null;
}

export interface InboundRoute {
  channelType: string | null;
  platformId: string | null;
  threadId: string | null;
}

/** A due trigger message, with the later of when the host received it and process_after. */
export interface DueMessage {
  messageId: string;
  dueSince: string;
}

export interface ProcessingClaim {
  messageId: string;
  statusChanged: string;
}

export type ContainerState = Omit<ContainerRecord, 'updatedAt'>;
export type OutboundMessage = OutboundDelivery;
export type Task = TaskWrite;

export interface TaskUpdate {
  prompt?: string;
  script?: string | null;
  scheduleTimezone?: string;
  recurrence?: string | null;
  processAfter?: string;
}

export type TaskRecord = CanonicalTaskRecord;

export interface TaskStats {
  runs: number;
  lastRun: string | null;
  failedRuns: number;
}

export interface RecurringMessage {
  id: string;
  content: string;
  recurrence: string;
  seriesId: string;
}

export interface MailboxHistoryMessage {
  timestamp: string;
  kind: string;
  content: string;
  /** Outbound only: the platform's id for the delivered message, when known. */
  platformMessageId?: string;
}

export interface MailboxTimelineMessage {
  timestamp: string;
  content: string;
  /** The platform's id for the message, when known. Lets a read of the platform's history skip it. */
  platformMessageId?: string;
}

/** Host-visible inbound mailbox behavior. Storage layout and lifecycle are implementation-private. */
export type WakeEvidence = 'woken' | 'chatter' | 'none';

export interface InboundMailbox {
  setRouting(routing: SessionRouting): void;
  replaceDestinations(entries: Destination[]): void;
  insertMessage(message: InboundMessage): Promise<void>;
  countDueMessages(): number;
  /** The pending trigger messages a container would pick up now (system rows excluded). */
  getDueInboundMessages(): DueMessage[];
  markMessageFailed(messageId: string): void;
  retryWithBackoff(messageId: string, backoffSec: number): void;
  getMessageForRetry(messageId: string, status: 'pending' | 'processing'): MessageRetry | undefined;
  /**
   * Where an inbound chat row came from; undefined for any other kind of row.
   * Optional: a mailbox without it derives nothing from its rows.
   */
  getInboundRoute?(messageId: string): InboundRoute | undefined;
  applyProcessingAcks(acks: ProcessingAck[]): void;
  /**
   * Ids of inbound rows not yet completed/failed — the only rows a processing
   * ack can still change. Lets the sweep skip re-reading a session's whole ack
   * history every minute.
   */
  getUnsettledMessageIds(): string[];
  getDeliveredIds(): Set<string>;
  markDelivered(messageOutId: string, platformMessageId: string | null): void;
  markDeliveryFailed(messageOutId: string): void;
  getInboundSourceSessionId(messageId: string): string | null;
  getMostRecentPeerSourceSessionId(peerAgentGroupId: string): string | null;
  /** True once another agent has messaged this session, answered or not. */
  hasMessagesFromOtherAgents(selfAgentGroupId: string): boolean;
  /** Whether anything woke this session, or it holds only silent chat (echoes ignored). */
  wakeEvidence(): WakeEvidence;
  insertTask(task: Task): Promise<void>;
  cancelTask(taskId?: string): number;
  pauseTask(taskId: string): number;
  resumeTask(taskId: string): number;
  deleteTask(taskId: string): number;
  updateTask(taskId: string, update: TaskUpdate): number;
  listLiveTasks(status?: 'pending' | 'paused'): TaskRecord[];
  getTask(taskId: string): TaskRecord | undefined;
  getTaskStats(seriesId: string): TaskStats;
  getCompletedRecurring(): RecurringMessage[];
  trailingFailedRuns(seriesId: string): number;
  clearRecurrence(messageId: string): void;
  /**
   * Atomically insert a series' next occurrence and clear the recurrence on
   * the completed original — one durable step. Split writes tear on a crash:
   * an inserted next occurrence with the original's recurrence intact
   * re-clones the series on the following tick (duplicate runs), while the
   * reverse order silently kills the series. The same step drops the content
   * of the series' older finished occurrences, so a series keeps one copy of
   * its payload instead of one per run. Durable when the promise resolves,
   * like insertTask.
   */
  armNextTask(originalId: string, task: Task): Promise<void>;
  countLiveTasks(): number;
  prunePendingMessages(channelType: string, before: string, keep: number): number;
  getInboundHistory(limit: number): MailboxHistoryMessage[];
  getConversationRoot(): MailboxTimelineMessage | undefined;
  findTaskBySeriesSlug(slug: string): TaskRecord | undefined;
}

/** Host-visible outbound mailbox behavior. Storage layout and lifecycle are implementation-private. */
export interface OutboundMailbox {
  /** Terminal acks, optionally limited to `messageIds` (see InboundMailbox.getUnsettledMessageIds). */
  getTerminalProcessingAcks(messageIds?: readonly string[]): ProcessingAck[];
  getProcessingClaims(): ProcessingClaim[];
  deleteOrphanProcessingClaims(): number;
  /**
   * Clear crash residue a runtime killed mid-write left behind (see
   * AgentMailbox.isRecoverableResidue). Call only while no runtime can be
   * writing the session (container-runner's mayHaveUnregisteredContainer);
   * isContainerRunning alone is not enough.
   */
  recoverResidue?(): void;
  getContainerState(): ContainerState | null;
  getDueMessages(excludeIds?: ReadonlySet<string>): OutboundMessage[];
  writeDirect(message: DirectOutboundMessage): Promise<void>;
  getOutboundHistory(limit: number): MailboxHistoryMessage[];
  getTopLevelOutbound(limit: number): MailboxTimelineMessage[];
  /** True once this session has messaged another agent, which routes its replies back here. */
  hasMessagesToOtherAgents(selfAgentGroupId: string): boolean;
}

export interface MailboxSession extends InboundMailbox, OutboundMailbox {}

export interface AgentMailbox {
  /** True only when this implementation already owns storage for the key. Must not provision it. */
  exists(key: MailboxSessionKey): Promise<boolean>;
  /** Authorize/provision this implementation's storage for a later session(). */
  prepare(key: MailboxSessionKey): void;
  destroy(key: MailboxSessionKey): Promise<void>;
  /**
   * True when `err` means crash residue blocks the host's reads of a session
   * (for SQLite, a hot journal left by a container killed mid-write, which the
   * read-only outbound handle cannot roll back), so OutboundMailbox.recoverResidue
   * would clear it. Optional: implementations without crash residue omit it.
   */
  isRecoverableResidue?(err: unknown): boolean;
  runnerContext(key: MailboxSessionKey): Promise<unknown>;
  /** Non-secret runner configuration only; never credentials, authorization material, or identity. */
  runnerEnvironment(key: MailboxSessionKey): Promise<Record<string, string>>;
  /**
   * Run one logical operation against a session's mailbox.
   *
   * Contract, both directions:
   * - session() never provisions storage by itself. Callers that intend to
   *   create/write call prepare() first; read-only callers check exists().
   * - Implementations may serialize session() per key while loading and
   *   committing their session state. Callers must therefore NEVER open a
   *   nested session() for the same key from inside an action —
   *   withMailboxSession enforces this. Sessions for other keys, or
   *   sequential sessions, are fine.
   * - The sync MailboxSession methods operate on implementation-managed
   *   session state; their effects need only be durable once session()
   *   resolves. The async writes (insertMessage, insertTask, writeDirect)
   *   must be durable when their own promise resolves — callers wake
   *   containers on the strength of them.
   */
  session<T>(key: MailboxSessionKey, action: (mailbox: MailboxSession) => T | Promise<T>): Promise<T>;
}

export type AgentMailboxFactory = () => AgentMailbox;
