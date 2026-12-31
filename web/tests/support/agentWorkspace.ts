import { modelAgentWorkspace, sqlAgentWorkspace, type AgentWorkspace } from '../../src/assistant/agentWorkspaces';
import type { AgentTarget } from '../../src/assistant/targets';
import type { ConnectionProfile } from '../../src/models/sql';
import type { WorkspaceId } from '../../src/models/workspace';
import type { SqlWorkspaceSession } from '../../src/workspaces/SqlWorkspaceSession';

export { modelAgentWorkspace };

/** The workspace App describes for an SQL Editor or console tab; `activate` is a spy the caller may pass. */
export function agentWorkspace(session: SqlWorkspaceSession, connection: ConnectionProfile, { id = 'w', label, activate = () => undefined }: {
  id?: string; label?: string; activate?: () => void;
} = {}): AgentWorkspace {
  const console = session.getState().kind === 'notebook';
  return sqlAgentWorkspace({ id: id as WorkspaceId, tool: console ? 'console' : 'sql-editor', connectionId: connection.id, connection, profileRemoved: false },
    session, label ?? `${console ? 'Console' : 'SQL'}: ${connection.name}`, undefined, activate);
}

/** A workspace that always hands out `target`, for tests that prepare or replace parts of it. */
export const fixedWorkspace = (target: AgentTarget, key = 'x:1'): AgentWorkspace => ({
  key, kind: target.binding.target.kind, name: 'Prod', label: 'Prod', engine: 'mysql', logo: 'mysql', accent: null,
  subscribe: target.binding.subscribe, database: () => 'shop', subject: () => 'Prod', resolve: () => target, activate: () => undefined,
});
