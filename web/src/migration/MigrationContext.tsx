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

import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react';
import { createActor } from 'xstate';
import { migrationsApi } from '../api/migrationsApi';
import { sqlApi } from '../api/sqlApi';
import { migrationMachine, type MigrationActor } from './migrationMachine';
import { readProject } from './project';

/** Open project tabs; each tab's state lives in its own actor, kept outside React so switching areas loses nothing. */
interface TabsState { ids: string[]; activeId: string | null }
type TabsAction = { type: 'opened'; id: string } | { type: 'closed'; id: string } | { type: 'activated'; id: string | null };

export function tabsReducer(state: TabsState, action: TabsAction): TabsState {
  switch (action.type) {
    case 'opened': return { ids: state.ids.includes(action.id) ? state.ids : [...state.ids, action.id], activeId: action.id };
    case 'closed': {
      const index = state.ids.indexOf(action.id);
      if (index < 0) return state;
      const ids = state.ids.filter((id) => id !== action.id);
      return { ids, activeId: state.activeId === action.id ? ids[Math.min(index, ids.length - 1)] ?? null : state.activeId };
    }
    case 'activated': return { ...state, activeId: action.id };
    default: { const unreachable: never = action; return unreachable; }
  }
}

interface MigrationValue {
  tabs: TabsState;
  actor: (id: string) => MigrationActor | undefined;
  /** Bumped when the project list may have changed (a project was created, saved, renamed or deleted). */
  listVersion: number;
  refreshList: () => void;
  open: (id: string) => Promise<string | null>;
  create: (name: string) => Promise<string | null>;
  activate: (id: string | null) => void;
  /** Stops watching jobs and ends the project's sessions. Backend jobs are not cancelled by closing a tab. */
  close: (id: string) => void;
  renamed: (id: string, name: string, revision: number) => void;
}

const MigrationContext = createContext<MigrationValue | null>(null);
const failure = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback;

export function MigrationProvider({ children }: { children: ReactNode }) {
  const [tabs, dispatch] = useReducer(tabsReducer, { ids: [], activeId: null });
  const [listVersion, setListVersion] = useState(0);
  const actors = useRef(new Map<string, MigrationActor>());
  const refreshList = useCallback(() => setListVersion((value) => value + 1), []);

  const start = useCallback((data: unknown) => {
    const document = readProject(data);
    const id = document.project.id;
    if (!actors.current.has(id)) {
      const actor = createActor(migrationMachine, { input: { document } });
      let saved = document.project.revision;
      actor.subscribe((snapshot) => {
        if (snapshot.context.document.project.revision !== saved) { saved = snapshot.context.document.project.revision; refreshList(); }
      });
      actors.current.set(id, actor.start());
    }
    dispatch({ type: 'opened', id });
    return id;
  }, [refreshList]);

  const open = useCallback(async (id: string) => {
    if (actors.current.has(id)) { dispatch({ type: 'opened', id }); return null; }
    try { start(await migrationsApi.open(id)); refreshList(); return null; }
    catch (error) { return failure(error, 'The project could not be opened.'); }
  }, [start, refreshList]);

  const create = useCallback(async (name: string) => {
    try { start(await migrationsApi.create(name)); refreshList(); return null; }
    catch (error) { return failure(error, 'The project could not be created.'); }
  }, [start, refreshList]);

  const close = useCallback((id: string) => {
    const actor = actors.current.get(id);
    if (actor) {
      const { sessions, document } = actor.getSnapshot().context;
      // A running execution uses the target session in the backend: closing the tab must not cut it off.
      const executing = document.execution !== null && document.execution.status === null;
      const transferring = document.transfer !== null && document.transfer.status === null;
      actor.stop();
      actors.current.delete(id);
      for (const [role, session] of Object.entries(sessions)) {
        // A running transfer checks both servers through their sessions; they stay open while it runs.
        if (session && !((executing && role === 'target') || transferring)) void sqlApi.closeSession(session.sessionId).catch(() => undefined);
      }
    }
    dispatch({ type: 'closed', id });
  }, []);

  const renamed = useCallback((id: string, name: string, revision: number) => {
    actors.current.get(id)?.send({ type: 'RENAMED', name, revision });
  }, []);

  // Sessions end with the window; the backend jobs they run report their outcome to whichever window asks next.
  useEffect(() => {
    const all = actors.current;
    return () => { for (const id of [...all.keys()]) { const actor = all.get(id); actor?.stop(); } };
  }, []);

  const value = useMemo<MigrationValue>(() => ({
    tabs, actor: (id) => actors.current.get(id), listVersion, refreshList, open, create, close, renamed,
    activate: (id) => dispatch({ type: 'activated', id }),
  }), [tabs, listVersion, refreshList, open, create, close, renamed]);
  return <MigrationContext.Provider value={value}>{children}</MigrationContext.Provider>;
}

export function useMigration(): MigrationValue {
  const value = useContext(MigrationContext);
  if (!value) throw new Error('useMigration must be used inside MigrationProvider.');
  return value;
}
