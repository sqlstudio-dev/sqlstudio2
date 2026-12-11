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


import { useEffect, useState } from 'react';
import type { ChangeWarning, DesignerFailure, DesignIssue, PlanResponse, TableDesignerCapabilities, TableDraft } from '../models/tableDesigner';

/** Validates a draft and writes its SQL: the session's plugin when connected, the model's target plugin offline. */
export type Planner = (draft: TableDraft, original: TableDraft | null, signal: AbortSignal) => Promise<PlanResponse>;
import { modelsApi } from '../api/modelsApi';
import type { TableDesignerCatalog } from './catalog';

export type CapabilitiesState =
  | { status: 'loading' }
  | { status: 'ready'; capabilities: TableDesignerCapabilities }
  | { status: 'error'; reason: DesignerFailure; message: string };

/** The session's designer capabilities; `retry` discovers the server again. */
export function useDesignerCapabilities(catalog: TableDesignerCatalog | null, sessionId: string | null): [CapabilitiesState, () => void] {
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; state: CapabilitiesState } | null>(null);
  const key = `${sessionId}:${attempt}`;
  useEffect(() => {
    if (!catalog || !sessionId) return;
    let active = true;
    void catalog.load(attempt > 0).then((response) => {
      if (!active) return;
      setLoaded({ key, state: response.type === 'capabilities'
        ? { status: 'ready', capabilities: response.capabilities }
        : { status: 'error', reason: response.error.reason, message: response.error.message } });
    });
    return () => { active = false; };
  }, [catalog, sessionId, attempt, key]);
  const state: CapabilitiesState = !sessionId
    ? { status: 'error', reason: 'disconnected', message: 'Connect to design tables.' }
    : loaded?.key === key ? loaded.state : { status: 'loading' };
  return [state, () => setAttempt((value) => value + 1)];
}

export type PlanState =
  | { status: 'idle' | 'checking' }
  | { status: 'ready'; issues: DesignIssue[]; statements: string[]; warnings: ChangeWarning[]; script: string }
  | { status: 'error'; message: string };

/** How long the draft must stay unchanged before it is validated: typing does not send a request per keystroke. */
export const PLAN_DELAY_MS = 250;

/**
 * Validates the draft with the plugin and gets its statements, shortly after each change. `current` is true only when
 * the answer is for exactly this draft, so Apply never runs statements of an older draft. Issues of the previous answer
 * stay visible while the next check runs.
 */
export function usePlan(planner: Planner | null, draft: TableDraft, enabled: boolean, original: TableDraft | null = null): { plan: PlanState; current: boolean } {
  const [result, setResult] = useState<{ draft: TableDraft; original: TableDraft | null; plan: PlanState } | null>(null);
  useEffect(() => {
    if (!enabled || !planner) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      planner(draft, original, controller.signal).then(
        // A planner that cannot be aborted may still answer: an answer for a superseded draft is dropped.
        (response) => !controller.signal.aborted && setResult({ draft, original, plan: response.type === 'plan'
          ? { status: 'ready', issues: response.issues, statements: response.statements, warnings: response.warnings ?? [],
            script: response.script ?? response.statements.join('\n\n') }
          : { status: 'error', message: response.error.message } }),
        (error: unknown) => {
          if (!controller.signal.aborted) {
            setResult({ draft, original, plan: { status: 'error', message: error instanceof Error ? error.message : 'The draft could not be checked.' } });
          }
        });
    }, PLAN_DELAY_MS);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [planner, draft, enabled, original]);
  if (!enabled || !planner) return { plan: { status: 'idle' }, current: false };
  if (!result) return { plan: { status: 'checking' }, current: false };
  return { plan: result.plan, current: result.draft === draft && result.original === original };
}

/** Capabilities for an offline model's target engine and version, resolved by its plugin without a server. */
export function useOfflineCapabilities(engine: string, version: string): [CapabilitiesState, () => void] {
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; state: CapabilitiesState } | null>(null);
  const key = `${engine}:${version}:${attempt}`;
  useEffect(() => {
    let active = true;
    modelsApi.designerCapabilities(engine, version).then(
      (response) => { if (active) setLoaded({ key, state: response.type === 'capabilities' ? { status: 'ready', capabilities: response.capabilities }
        : { status: 'error', reason: response.error.reason, message: response.error.message } }); },
      (error: unknown) => { if (active) setLoaded({ key, state: { status: 'error', reason: 'failed', message: error instanceof Error ? error.message : 'The capabilities could not be read.' } }); });
    return () => { active = false; };
  }, [engine, version, key]);
  return [loaded?.key === key ? loaded.state : { status: 'loading' }, () => setAttempt((value) => value + 1)];
}
