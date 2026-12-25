/**
 * Guarded handler bodies for self-modification actions.
 *
 * The delivery registry's guard wrapper runs these only on `allow` — which,
 * for self-mod, means an approved replay carrying a valid grant (the
 * decision holds unconditionally from the container path; see ./guard.ts).
 * Each body mutates the container config in the DB, rebuilds/kills the
 * container as needed, and writes an on_wake message so the fresh container
 * picks up where the old one left off.
 *
 * install_packages: update DB + rebuild image + kill container + on_wake.
 * add_mcp_server: update DB + kill container + on_wake.
 */
import {
  mcpServerPluginOwner,
  parseMcpServerConfig,
  validateAptPackageName,
  validateMcpServerName,
  validateNpmPackageName,
  type McpServerConfig,
} from '../../container-config.js';
import { buildAgentGroupImage, killContainer } from '../../container-runner.js';
import { requestWake } from '../../request-wake.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { setStopIntent, shadowWrite } from '../../db/coordination.js';
import { getContainerConfig, updateContainerConfigJson } from '../../db/container-configs.js';
import { getSession } from '../../db/sessions.js';
import { log } from '../../log.js';
import { writeSessionMessage } from '../../session-manager.js';
import type { Session } from '../../types.js';
import { notifyAgent } from '../approvals/index.js';

async function wakeSessionById(sessionId: string): Promise<void> {
  const session = await getSession(sessionId);
  if (session) await requestWake(session, 'self-mod-apply');
  await shadowWrite('stop-intent-clear', () => setStopIntent(sessionId, null, new Date().toISOString()));
}

/** Shadow the respawn plan durably before a kill-with-respawn; on_wake stays authoritative. */
async function shadowRespawnIntent(sessionId: string): Promise<void> {
  await shadowWrite('stop-intent', () => setStopIntent(sessionId, 'respawn_after_stop', new Date().toISOString()));
}

export async function applyInstallPackages(payload: Record<string, unknown>, session: Session): Promise<void> {
  const agentGroup = await getAgentGroup(session.agent_group_id);
  if (!agentGroup) {
    await notifyAgent(session, 'install_packages approved but agent group missing.');
    return;
  }

  const configRow = await getContainerConfig(agentGroup.id);
  if (!configRow) {
    await notifyAgent(session, 'install_packages approved but container config missing.');
    return;
  }

  const rawApt = payload.apt ?? [];
  const rawNpm = payload.npm ?? [];
  if (!Array.isArray(rawApt) || !Array.isArray(rawNpm)) {
    await notifyAgent(session, 'install_packages approved but package lists are invalid.');
    return;
  }
  const aptToAdd: string[] = [];
  const npmToAdd: string[] = [];
  try {
    for (const pkg of rawApt) {
      validateAptPackageName(pkg);
      aptToAdd.push(pkg);
    }
    for (const pkg of rawNpm) {
      validateNpmPackageName(pkg);
      npmToAdd.push(pkg);
    }
    // eslint-disable-next-line no-catch-all/no-catch-all -- approval payload validation must fail closed
  } catch (err) {
    await notifyAgent(
      session,
      `install_packages approved but package list is invalid: ${err instanceof Error ? err.message : String(err)}.`,
    );
    return;
  }

  // Append new packages to existing lists in the DB (deduplicated)
  if (aptToAdd.length > 0) {
    const existing = JSON.parse(configRow.packages_apt) as string[];
    for (const pkg of aptToAdd) {
      if (!existing.includes(pkg)) existing.push(pkg);
    }
    await updateContainerConfigJson(agentGroup.id, 'packages_apt', existing);
  }
  if (npmToAdd.length > 0) {
    const existing = JSON.parse(configRow.packages_npm) as string[];
    for (const pkg of npmToAdd) {
      if (!existing.includes(pkg)) existing.push(pkg);
    }
    await updateContainerConfigJson(agentGroup.id, 'packages_npm', existing);
  }

  const pkgs = [...aptToAdd, ...npmToAdd].join(', ');
  log.info('Package install approved', { agentGroupId: session.agent_group_id });
  try {
    await buildAgentGroupImage(session.agent_group_id);
    await writeSessionMessage(session.agent_group_id, session.id, {
      id: `appr-note-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      kind: 'chat',
      timestamp: new Date().toISOString(),
      platformId: session.agent_group_id,
      channelType: 'agent',
      threadId: null,
      content: JSON.stringify({
        text: `Packages installed (${pkgs}) and container rebuilt. Verify the new packages are available (e.g. run them or check versions) and report the result to the user.`,
        sender: 'system',
        senderId: 'system',
      }),
      onWake: true,
    });
    await shadowRespawnIntent(session.id);
    killContainer(session.id, 'rebuild applied', () => {
      void wakeSessionById(session.id);
    });
    log.info('Container rebuild completed (bundled with install)', { agentGroupId: session.agent_group_id });
  } catch (e) {
    await notifyAgent(
      session,
      `Packages added to config (${pkgs}) but rebuild failed: ${e instanceof Error ? e.message : String(e)}. Tell the user — an admin will need to retry the install_packages request or inspect the build logs.`,
    );
    log.error('Bundled rebuild failed after install approval', { agentGroupId: session.agent_group_id, err: e });
  }
}

export async function applyAddMcpServer(payload: Record<string, unknown>, session: Session): Promise<void> {
  const agentGroup = await getAgentGroup(session.agent_group_id);
  if (!agentGroup) {
    await notifyAgent(session, 'add_mcp_server approved but agent group missing.');
    return;
  }

  const configRow = await getContainerConfig(agentGroup.id);
  if (!configRow) {
    await notifyAgent(session, 'add_mcp_server approved but container config missing.');
    return;
  }

  // Add the new MCP server to the existing map in the DB
  const name = typeof payload.name === 'string' ? payload.name : '';
  if (!name) {
    await notifyAgent(session, 'add_mcp_server approved but server name is missing.');
    return;
  }
  let serverConfig: McpServerConfig;
  try {
    validateMcpServerName(name);
    serverConfig = parseMcpServerConfig(payload);
    // eslint-disable-next-line no-catch-all/no-catch-all -- approval payload validation must fail closed
  } catch (err) {
    await notifyAgent(
      session,
      `add_mcp_server approved but config is invalid: ${err instanceof Error ? err.message : String(err)}.`,
    );
    return;
  }
  const servers = JSON.parse(configRow.mcp_servers) as Record<string, McpServerConfig>;
  // Re-checked here (not only at request time): an approval can race a restamp
  // that stamped a plugin server under this name after the card went out.
  const owner = mcpServerPluginOwner(servers[name]);
  if (owner) {
    await notifyAgent(
      session,
      `add_mcp_server approved but server "${name}" is owned by plugin "${owner}" — ` +
        'plugin servers can only be changed by updating the plugin and re-stamping.',
    );
    return;
  }
  servers[name] = serverConfig;
  await updateContainerConfigJson(agentGroup.id, 'mcp_servers', servers);

  await writeSessionMessage(session.agent_group_id, session.id, {
    id: `appr-note-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind: 'chat',
    timestamp: new Date().toISOString(),
    platformId: session.agent_group_id,
    channelType: 'agent',
    threadId: null,
    content: JSON.stringify({
      text: `MCP server "${name}" added. Verify it's available (e.g. list your tools) and report the result to the user.`,
      sender: 'system',
      senderId: 'system',
    }),
    onWake: true,
  });
  await shadowRespawnIntent(session.id);
  killContainer(session.id, 'mcp server added', () => {
    void wakeSessionById(session.id);
  });
  log.info('MCP server add approved', { agentGroupId: session.agent_group_id });
}
