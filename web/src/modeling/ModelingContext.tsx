/*
 * Copyright (c) 2026 dev4fun. All rights reserved.
 *
 * This program is free software; you can redistribute it and/or modify
 * it under the terms of the GNU General Public License, version 2.0,
 * as published by the Free Software Foundation.
 *
 * This program is designed to work with certain software (including
 * but not limited to OpenSSL) that is licensed under separate terms, as
 * designated in a particular file or component or in included license
 * documentation.  The authors of MySQL hereby grant you an additional
 * permission to link the program and your derivative works with the
 * separately licensed software that they have either included with
 * the program or referenced in the documentation.
 * This program is distributed in the hope that it will be useful,  but
 * WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See
 * the GNU General Public License, version 2.0, for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program; if not, write to the Free Software Foundation, Inc.,
 * 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA
 */

import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import type { TargetBinding } from '../assistant/contract';
import { modelsApi } from '../api/modelsApi';
import type { ModelDocument, NewModelRequest, OpenedModel } from '../models/modeling';
import { initialModelingState, modelingReducer, type ModelingState, type ModelTab } from './modelingReducer';
import { ModelRecovery } from './modelRecovery';
import { withViewports } from './viewports';

/** How long edits rest before their unsaved state is autosaved for recovery. */
export const RECOVERY_DELAY_MS = 2000;
const WORKSPACE_KEY = 'endless.modeling.workspace';

export interface ModelingActions {
  assistantTarget: (key: string) => TargetBinding | null;
  /** The model shown in a tab as it is now, outside React rendering; null once closed. */
  tab: (key: string) => ModelTab | null;
  /** A model view reports its active diagram and selected placements, which agent reads share; null when it closes. */
  shareView: (key: string, view: AssistantView | null) => void;
  assistantView: (key: string) => AssistantView | null;
  /** Opens a model file (or shows it when already open); resolves with an error message, or null. */
  open: (path: string) => Promise<string | null>;
  create: (request: NewModelRequest) => Promise<string | null>;
  /** Shows a file the home just created or imported. */
  show: (opened: OpenedModel) => void;
  activate: (key: string | null) => void;
  /** Closes a tab; `discard` drops its unsaved changes and their recovery copy. */
  close: (key: string, discard: boolean) => void;
  /** Applies an edit; edits with the same `group` in a row form one undo step. */
  edit: (key: string, document: ModelDocument, group?: string) => void;
  undo: (key: string) => void;
  redo: (key: string) => void;
  save: (key: string) => Promise<string | null>;
  saveAs: (key: string, path: string, overwrite: boolean) => Promise<string | null>;
  resolveRecovery: (key: string, restore: boolean) => void;
  fileMoved: (from: string, to: string) => void;
}

export interface AssistantView { diagramId: string; selected: string[] }

interface ModelingContextValue { state: ModelingState; actions: ModelingActions; notices: string[]; dismissNotices: () => void }

const ModelingContext = createContext<ModelingContextValue | null>(null);

const message = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

function readWorkspace(): { open: string[]; active: string | null } {
  try {
    const value = JSON.parse(localStorage.getItem(WORKSPACE_KEY) ?? 'null') as { version?: number; open?: unknown; active?: unknown } | null;
    if (value?.version !== 1 || !Array.isArray(value.open)) return { open: [], active: null };
    return { open: value.open.filter((path): path is string => typeof path === 'string').slice(0, 20), active: typeof value.active === 'string' ? value.active : null };
  } catch { return { open: [], active: null }; }
}

/**
 * The Modeling workspace's models, independent of connections and of the Connections workspace's tabs. Open models and
 * the shown one are remembered (paths only) and reopened at start; reopening never runs SQL. Unsaved changes are
 * autosaved as recovery copies, offered when the model opens again.
 */
export function ModelingProvider({ children }: { children: ReactNode }) {
  const [state, dispatch] = useReducer(modelingReducer, initialModelingState);
  const [notices, setNotices] = useState<string[]>([]);
  const latest = useRef(state);
  const observers = useRef(new Set<() => void>());
  const views = useRef(new Map<string, AssistantView>());
  useLayoutEffect(() => {
    latest.current = state;
    for (const listener of observers.current) listener();
  }, [state]);
  useLayoutEffect(() => () => {
    latest.current = initialModelingState;
    for (const listener of observers.current) listener();
  }, []);

  // Reopen the models that were open last time, once (Strict Mode runs effects twice).
  const restored = useRef(false);
  const [workspaceReady, setWorkspaceReady] = useState(false);
  useEffect(() => {
    if (restored.current) return;
    restored.current = true;
    const { open, active } = readWorkspace();
    void (async () => {
      const failed: string[] = [];
      let shown: string | null = null;
      for (const path of open) {
        const key = crypto.randomUUID();
        try {
          dispatch({ type: 'MODEL_OPENED', key, opened: await modelsApi.open(path) });
          if (path === active) shown = key;
        } catch (error) { failed.push(`${path} could not be reopened: ${message(error, 'unknown error')}`); }
      }
      dispatch({ type: 'MODEL_ACTIVATED', key: shown });
      setWorkspaceReady(true);
      if (failed.length) setNotices(failed);
    })();
  }, []);

  // Remember open models by path, never their contents.
  useEffect(() => {
    if (!workspaceReady) return;
    try {
      const active = state.tabs.find((tab) => tab.key === state.activeKey)?.path ?? null;
      localStorage.setItem(WORKSPACE_KEY, JSON.stringify({ version: 1, open: state.tabs.map((tab) => tab.path), active }));
    } catch { /* storage unavailable: the workspace simply starts empty next time */ }
  }, [state.tabs, state.activeKey, workspaceReady]);

  // Autosave unsaved changes for recovery, a moment after the last edit of each model.
  const [recovery] = useState(() => new ModelRecovery(RECOVERY_DELAY_MS, warning => setNotices(items => [...items, warning])));
  useEffect(() => { recovery.observe(state.tabs); }, [recovery, state.tabs]);
  useEffect(() => () => recovery.stop(), [recovery]);

  const actions = useMemo<ModelingActions>(() => {
    const tab = (key: string) => latest.current.tabs.find((item) => item.key === key);
    const assistantTarget = (key: string): TargetBinding | null => {
      const current = tab(key);
      if (!current) return null;
      return {
        target: { kind: 'model', workspace: key, document: current.document.model.id },
        revision: () => tab(key)?.editRevision ?? null,
        subscribe: callback => { observers.current.add(callback); return () => { observers.current.delete(callback); }; },
      };
    };
    return {
      assistantTarget,
      tab: key => tab(key) ?? null,
      shareView: (key, view) => { if (view) views.current.set(key, view); else views.current.delete(key); },
      assistantView: key => views.current.get(key) ?? null,
      open: async (path) => {
        try { dispatch({ type: 'MODEL_OPENED', key: crypto.randomUUID(), opened: await modelsApi.open(path) }); return null; }
        catch (error) { return message(error, 'The model could not be opened.'); }
      },
      create: async (request) => {
        try { dispatch({ type: 'MODEL_OPENED', key: crypto.randomUUID(), opened: await modelsApi.create(request) }); return null; }
        catch (error) { return message(error, 'The model could not be created.'); }
      },
      show: (opened) => dispatch({ type: 'MODEL_OPENED', key: crypto.randomUUID(), opened }),
      activate: (key) => dispatch({ type: 'MODEL_ACTIVATED', key }),
      close: (key, discard) => {
        const closing = tab(key);
        recovery.cancel(key);
        if (closing && discard) recovery.discard(closing.document.model.id);
        dispatch({ type: 'MODEL_CLOSED', key });
      },
      edit: (key, document, group) => dispatch({ type: 'MODEL_EDITED', key, document, group }),
      undo: (key) => dispatch({ type: 'MODEL_UNDONE', key }),
      redo: (key) => dispatch({ type: 'MODEL_REDONE', key }),
      save: async (key) => {
        const current = tab(key);
        if (!current) return null;
        try {
          const saved = await recovery.save(current, () => modelsApi.save(current.path, withViewports(current.document), current.saved.model.revision));
          dispatch({ type: 'MODEL_SAVED', key, path: saved.path, document: saved.document, submitted: current.document });
          return null;
        } catch (error) { return message(error, 'The model could not be saved.'); }
      },
      saveAs: async (key, path, overwrite) => {
        const current = tab(key);
        if (!current) return null;
        try {
          const saved = await recovery.save(current, () => modelsApi.saveAs(path, withViewports(current.document), overwrite));
          dispatch({ type: 'MODEL_SAVED', key, path: saved.path, document: saved.document, submitted: current.document });
          return null;
        } catch (error) { return message(error, 'The model could not be saved.'); }
      },
      resolveRecovery: (key, restore) => {
        const current = tab(key);
        if (current?.recovery && !restore) recovery.discard(current.document.model.id);
        dispatch({ type: 'RECOVERY_RESOLVED', key, restore });
      },
      fileMoved: (from, to) => dispatch({ type: 'MODEL_FILE_MOVED', from, to }),
    };
  }, [recovery]);

  const value = useMemo(() => ({ state, actions, notices, dismissNotices: () => setNotices([]) }), [state, actions, notices]);
  return <ModelingContext.Provider value={value}>{children}</ModelingContext.Provider>;
}

export function useModeling(): ModelingContextValue {
  const context = useContext(ModelingContext);
  if (!context) throw new Error('useModeling must be used inside ModelingProvider.');
  return context;
}
