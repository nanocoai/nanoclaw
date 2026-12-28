/**
 * `create_agent` delivery-action bodies.
 *
 * SECURITY: `create_agent` writes to the CENTRAL DB (agent_groups,
 * container_configs, agent_destinations) and scaffolds host filesystem state —
 * a privileged operation a confined container is otherwise architecturally
 * barred from. The container's MCP tool gate is inside the (untrusted)
 * container and is trivially bypassed by writing the outbound system row
 * directly, so authorization MUST be enforced host-side: the delivery
 * registry wraps this action with the guard, whose `agents.create` decision
 * (./guard.ts) is the old cli_scope branch verbatim — trusted global-scope
 * groups allow, everything else (including unknown config, fail-closed)
 * holds for admin approval. On approve the continuation re-enters the
 * wrapped action with the approval row as its grant and `createAgent` runs.
 * `performCreateAgent` is the module-private body for a plain create; a
 * request with a `template` ref is stamped from that template instead, under
 * the same authorization (the grant is bound to the ref, ./guard.ts).
 */
import { quoteForCard } from '../../card-text.js';
import { createAgentGroup, getAgentGroup } from '../../db/agent-groups.js';
import { getContainerConfig } from '../../db/container-configs.js';
import { getSession } from '../../db/sessions.js';
import { requestWake } from '../../request-wake.js';
import { assertValidGroupFolder, newGroupFolder } from '../../group-folder.js';
import { initGroupFilesystem } from '../../group-init.js';
import { log } from '../../log.js';
import { writeSessionMessage } from '../../session-manager.js';
import { createAgentFromTemplate, templateFolder } from '../../templates/create-agent.js';
import { isValidTemplateRef } from '../../templates/local-dir.js';
import { ensureTemplateLocal, hasLocalTemplate } from '../../templates/library.js';
import type { AgentGroup, Session } from '../../types.js';
import { requestApproval } from '../approvals/index.js';
import { createDestination, getDestinationByName, normalizeName } from './db/agent-destinations.js';
import { writeDestinations } from './write-destinations.js';

async function notifyAgent(session: Session, text: string): Promise<void> {
  await writeSessionMessage(session.agent_group_id, session.id, {
    id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind: 'chat',
    timestamp: new Date().toISOString(),
    platformId: session.agent_group_id,
    channelType: 'agent',
    threadId: null,
    content: JSON.stringify({ text, sender: 'system', senderId: 'system' }),
  });
  const fresh = await getSession(session.id);
  if (fresh) await requestWake(fresh, 'agent-created');
}

function templateRef(content: Record<string, unknown>): string | undefined {
  return typeof content.template === 'string' && content.template ? content.template : undefined;
}

/** Guard precheck: malformed requests are answered without ever creating a hold. */
export async function validateCreateAgent(content: Record<string, unknown>, session: Session): Promise<boolean> {
  const name = typeof content.name === 'string' ? content.name : '';
  if (!name) {
    await notifyAgent(session, 'create_agent failed: name is required.');
    return false;
  }
  if (
    content.template !== undefined &&
    !(typeof content.template === 'string' && isValidTemplateRef(content.template))
  ) {
    await notifyAgent(
      session,
      `create_agent failed: "${String(content.template)}" is not a template ref. Refs look like "sales/sdr"; list them with \`ncl templates list\`.`,
    );
    return false;
  }
  if (!(await getAgentGroup(session.agent_group_id))) {
    await notifyAgent(session, 'create_agent failed: source agent group not found.');
    log.warn('create_agent failed: missing source group', { sessionAgentGroup: session.agent_group_id, name });
    return false;
  }
  const base = normalizeName(name);
  // A name the requester already has makes no folder: createAgent answers it as a collision, or a
  // wrapper resumes that agent (slack-agent-flow's parked app), so only a new name's folder is checked.
  if (await getDestinationByName(session.agent_group_id, base)) return true;
  // Only what the name alone decides, so no admin is carded for it. Whether another group holds the
  // folder is not a confined agent's to learn before approval; the create refuses a taken one.
  const notify = (text: string): Promise<void> => notifyAgent(session, text);
  return (
    (await folderFor(name, notify, () => {
      assertValidGroupFolder(base);
      return base;
    })) !== null
  );
}

/** The folder `pick` returns, or null once the requester is told why `name` can't have one. */
async function folderFor(
  name: string,
  notify: (text: string) => Promise<void>,
  pick: () => string | Promise<string>,
): Promise<string | null> {
  try {
    return await pick();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await notify(`Cannot create agent "${name}": ${msg}. Nothing was created.`);
    log.warn('create_agent refused: invalid folder', { name, err: msg });
    return null;
  }
}

/**
 * The payload every create_agent hold stores. The approved replay runs with it
 * as its content, so it must carry the template; a templated hold stores no
 * instructions because the template replaces them. Wrappers (slack-agent-flow)
 * add their own fields on top.
 */
export function createAgentHoldPayload(content: Record<string, unknown>): Record<string, unknown> {
  const name = typeof content.name === 'string' ? content.name : '';
  const template = templateRef(content);
  if (template) return { name, instructions: null, template };
  return { name, instructions: typeof content.instructions === 'string' ? content.instructions : null };
}

/** The approval card's template sentence: which template, and whether approving downloads it. */
export function templateApprovalNote(content: Record<string, unknown>): string {
  const template = templateRef(content);
  if (!template) return '';
  const source = hasLocalTemplate(template) ? 'already on this machine' : 'downloaded from the public template library';
  return ` It will be built from the template "${template}" (${source}).`;
}

/** Guard hold: card the requesting group's admin chain. */
export async function requestCreateAgentHold(content: Record<string, unknown>, session: Session): Promise<void> {
  const name = typeof content.name === 'string' ? content.name : '';
  const sourceGroup = await getAgentGroup(session.agent_group_id);
  if (!sourceGroup) return;

  await requestApproval({
    session,
    agentName: sourceGroup.name,
    action: 'create_agent',
    payload: createAgentHoldPayload(content),
    title: `Create agent: ${quoteForCard(name)}`,
    question: `Agent ${quoteForCard(sourceGroup.name)} wants to create a new sub-agent ${quoteForCard(name)} (a new agent group with its own workspace and container).${templateApprovalNote(content)} Approve?`,
  });
}

export interface CreateAgentOptions {
  /**
   * Suppress the terminal `Agent "<name>" created…` success notify. Error
   * notifies (collision, invalid folder) still fire. For wrappers whose own
   * completion text is the requester's only "done" signal — e.g.
   * slack-agent-flow, where Slack provisioning runs AFTER this returns and
   * relaying the upstream text would report "done" ~a minute early.
   */
  suppressCreatedNotify?: boolean;
}

/** Guard allow body: performs the creation (fresh global-scope call or approved replay). */
export async function createAgent(
  content: Record<string, unknown>,
  session: Session,
  options?: CreateAgentOptions,
): Promise<void> {
  const name = typeof content.name === 'string' ? content.name : '';
  const instructions = typeof content.instructions === 'string' ? content.instructions : null;
  const template = templateRef(content);
  const sourceGroup = await getAgentGroup(session.agent_group_id);
  if (!name || !sourceGroup) return; // precheck already answered the requester

  const notify = (text: string): Promise<void> => notifyAgent(session, text);
  const localName = normalizeName(name);
  // Collision in the creator's destination namespace
  if (await getDestinationByName(sourceGroup.id, localName)) {
    await notify(`Cannot create agent "${name}": you already have a destination named "${localName}".`);
    return;
  }

  // Subagent path: a child inherits its creator's EFFECTIVE provider, NOT the
  // instance-wide default — so a child is never spawned on a runtime the parent
  // can't reach (e.g. a codex-only install where claude isn't authenticated).
  // A NULL parent resolves to claude. The operator can still flip a child
  // later with `ncl groups config update --provider`.
  const parentProvider = (await getContainerConfig(sourceGroup.id))?.provider ?? 'claude';

  if (template) {
    await createFromTemplate(template, name, localName, parentProvider, session, sourceGroup, notify, options);
  } else {
    await performCreateAgent(name, localName, instructions, parentProvider, session, sourceGroup, notify, options);
  }
}

/**
 * Template branch: check the folder, fetch, then stamp. The fetch comes before
 * any DB write, so a failed download leaves nothing behind. Same authorization
 * caveat as performCreateAgent.
 */
async function createFromTemplate(
  template: string,
  name: string,
  localName: string,
  parentProvider: string,
  session: Session,
  sourceGroup: AgentGroup,
  notify: (text: string) => Promise<void>,
  options?: CreateAgentOptions,
): Promise<void> {
  // Occupancy is checked here, after authorization, and before the fetch; the stamp checks again.
  if (!(await folderFor(name, notify, () => templateFolder(name)))) return;

  let fetched: boolean;
  let commit: string | undefined;
  try {
    ({ fetched, commit } = await ensureTemplateLocal(template));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await notify(`Cannot create agent "${name}" from template "${template}": ${msg}. Nothing was created.`);
    log.warn('create_agent template fetch failed', { template, err });
    return;
  }

  let stamped: Awaited<ReturnType<typeof createAgentFromTemplate>>;
  try {
    stamped = await createAgentFromTemplate(template, { name, provider: parentProvider });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await notify(`Cannot create agent "${name}": template "${template}" could not be applied: ${msg}.`);
    log.error('create_agent template stamp failed', { template, err });
    return;
  }

  await wireNewAgent(sourceGroup.id, localName, stamped.group.id, session);

  if (!options?.suppressCreatedNotify) {
    const hooks = stamped.hooks.map((hook) => `Its plugin has a hook on ${hook}`);
    const notices = [...hooks, ...stamped.report].map((line) => `\n${line}`).join('');
    await notify(
      `Agent "${localName}" created from template "${template}". You can now message it with send_message({ to: "${localName}", ... }).${notices}`,
    );
  }
  log.info('Agent group created from template', {
    agentGroupId: stamped.group.id,
    name,
    localName,
    template,
    fetched,
    commit,
    parent: sourceGroup.id,
  });
}

/**
 * Core creation: writes the new agent group + bidirectional destinations and
 * scaffolds its filesystem, then reports via `notify`. Authorization is the
 * CALLER's responsibility (the guard's agents.create decision) — never call
 * this from an unauthorized path, as it performs privileged central-DB
 * writes a confined container is
 * otherwise barred from.
 */
async function performCreateAgent(
  name: string,
  localName: string,
  instructions: string | null,
  parentProvider: string,
  session: Session,
  sourceGroup: AgentGroup,
  notify: (text: string) => Promise<void>,
  options?: CreateAgentOptions,
): Promise<void> {
  // Occupancy is checked here, after authorization: the precheck only judged the name.
  const folder = await folderFor(name, notify, () => newGroupFolder(localName));
  if (!folder) return;

  const agentGroupId = `ag-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const now = new Date().toISOString();

  const newGroup: AgentGroup = {
    id: agentGroupId,
    name,
    folder,
    agent_provider: null,
    created_at: now,
  };
  await createAgentGroup(newGroup);
  // Passing the provider pins the child's scaffold and stamps its config row in one step.
  await initGroupFilesystem(newGroup, { instructions: instructions ?? undefined, provider: parentProvider });
  await wireNewAgent(sourceGroup.id, localName, agentGroupId, session);

  if (!options?.suppressCreatedNotify) {
    await notify(
      `Agent "${localName}" created. You can now message it with send_message({ to: "${localName}", ... }).`,
    );
  }
  log.info('Agent group created', { agentGroupId, name, localName, folder, parent: sourceGroup.id });
}

/** Wire a new child into its creator's messaging, for both kinds of create. */
async function wireNewAgent(
  sourceGroupId: string,
  localName: string,
  agentGroupId: string,
  session: Session,
): Promise<void> {
  const now = new Date().toISOString();
  // Insert bidirectional destination rows (= ACL grants).
  // Creator refers to child by the name it chose; child refers to creator as "parent".
  await createDestination({
    agent_group_id: sourceGroupId,
    local_name: localName,
    target_type: 'agent',
    target_id: agentGroupId,
    created_at: now,
  });
  // Handle the unlikely case where the child already has a "parent" destination
  // (shouldn't happen for a brand-new agent, but be safe).
  let parentName = 'parent';
  let parentSuffix = 2;
  while (await getDestinationByName(agentGroupId, parentName)) {
    parentName = `parent-${parentSuffix}`;
    parentSuffix++;
  }
  await createDestination({
    agent_group_id: agentGroupId,
    local_name: parentName,
    target_type: 'agent',
    target_id: sourceGroupId,
    created_at: now,
  });

  // REQUIRED: project the new destination into the running container's
  // inbound.db. See the top-of-file invariant in db/agent-destinations.ts
  // — forgetting this causes "dropped: unknown destination" when the parent
  // tries to send to the newly-created child.
  await writeDestinations(session.agent_group_id, session.id);
}
