import { connectionAccent } from '../models/connectionAccent';
import type { ConnectorPlugin } from '../models/sql';
import type { WorkspaceTab } from '../models/workspace';
import type { ModelTab } from '../modeling/modelingReducer';
import { dialectFor } from '../sql/dialects';
import type { SqlWorkspaceSession } from '../workspaces/SqlWorkspaceSession';
import { modelTarget } from './modelTarget';
import type { AgentTarget } from './targets';
import type { TargetKind } from './tools';
import { consoleTarget, sqlEditorTarget } from './workspaceTargets';

/** An open workspace the Agents panel can hold conversations about: an SQL Editor or Endless Console tab, or a model. */
export interface AgentWorkspace {
  /** Never reused, so a workspace opened again starts without conversations. */
  key: string;
  kind: TargetKind;
  /** The connection's or the model's name, shown wherever the user decides something. */
  name: string;
  /** The workspace tab's label, which tells two tabs of one connection apart. */
  label: string;
  /** The engine's name, or that this is an offline model. */
  engine: string;
  /** The engine logo's key. */
  logo: string;
  /** The connection's accent colour; null for a model, which has no connection. */
  accent: number | null;
  subscribe(listener: () => void): () => void;
  /** The current default database or schema in words; empty for a model. */
  database(): string;
  /** What a message sent now is about; null while an SQL Editor shows no query. */
  subject(): string | null;
  /** A new target for one conversation. */
  resolve(): AgentTarget | null;
  /** Shows this workspace. */
  activate(): void;
}

export function sqlAgentWorkspace(tab: WorkspaceTab, session: SqlWorkspaceSession, label: string, plugin: ConnectorPlugin | undefined,
  activate: () => void): AgentWorkspace {
  const { connection } = tab;
  const console = tab.tool === 'console';
  const facts = { workspace: tab.id, engine: connection.type, dialect: dialectFor(plugin) };
  return {
    key: tab.id, kind: console ? 'console' : 'sql', name: connection.name, label, engine: plugin?.name ?? connection.type,
    logo: plugin?.watermark ?? connection.type, accent: connectionAccent(connection.id), subscribe: session.subscribe,
    database: () => {
      const { defaultSchema, schemaUnknown } = session.getState();
      return schemaUnknown ? 'Unknown default database' : defaultSchema ?? 'No default database';
    },
    subject: () => console ? label : session.shownQuery()?.title ?? null,
    resolve: () => console ? consoleTarget(session, facts) : sqlEditorTarget(session, facts),
    activate,
  };
}

const unchanging = () => () => undefined;

export function modelAgentWorkspace(actions: Parameters<typeof modelTarget>[0], tab: ModelTab, activate: () => void): AgentWorkspace {
  const { name, engine } = tab.document.model;
  return {
    key: `model:${tab.key}`, kind: 'model', name, label: name, engine: 'Offline model', logo: engine.plugin, accent: null,
    subscribe: unchanging, database: () => '', subject: () => name, resolve: () => modelTarget(actions, tab.key), activate,
  };
}
