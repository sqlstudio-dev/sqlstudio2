import { useCallback, useEffect, useState } from 'react';
import { isEffort, isModelId, type ModelChoice, type ModelInfo } from './contract';

export type AgentProvider = 'codex' | 'claude';
/** What a provider tab's agent is doing, for the tab strip and its header. */
export type AgentStatus = 'idle' | 'starting' | 'running' | 'review' | 'permission' | 'reading' | 'stopped' | 'failed';

/** The statuses a provider tab sums up, the most urgent first. */
const URGENCY: readonly AgentStatus[] = ['permission', 'review', 'failed', 'reading', 'running', 'starting', 'stopped', 'idle'];
export const mostUrgent = (statuses: readonly AgentStatus[]): AgentStatus => URGENCY.find(status => statuses.includes(status)) ?? 'idle';
/** The provider is working on an answer; its dot pulses. */
export const isWorking = (status: AgentStatus) => status === 'starting' || status === 'running';

/**
 * What a conversation reports about itself. `active` is not about the display: from sending a message until its turn has
 * ended, whatever it waits for, the conversation cannot be dropped nor its provider tab closed. The user stops it first.
 */
export interface AgentActivity { status: AgentStatus; active: boolean }

/**
 * The Agents panel's provider tabs, as in mStitch: which ones the user closed and which one was last chosen, each
 * provider's model and reasoning effort as picked in its composer, and Auto (proposals apply without asking). Saved for
 * the browser profile, so a closed tab stays closed.
 */
export interface AgentPrefs { closed: AgentProvider[]; active: AgentProvider | null; choices: Partial<Record<AgentProvider, ModelChoice>>; autoApprove: boolean }

export const AGENT_PROVIDERS: readonly AgentProvider[] = ['codex', 'claude'];
const KEY = 'endless.agents.tabs';
const isProvider = (value: unknown): value is AgentProvider => AGENT_PROVIDERS.some(id => id === value);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
export const DEFAULT_AGENT_PREFS: AgentPrefs = { closed: [], active: null, choices: {}, autoApprove: false };

function readChoices(value: unknown): AgentPrefs['choices'] {
  const choices: AgentPrefs['choices'] = {};
  if (!isRecord(value)) return choices;
  for (const id of AGENT_PROVIDERS) {
    const choice = value[id];
    if (isRecord(choice)) choices[id] = { ...(isModelId(choice.model) && { model: choice.model }), ...(isEffort(choice.effort) && { effort: choice.effort }) };
  }
  return choices;
}

export function readAgentPrefs(): AgentPrefs {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (!isRecord(saved) || saved.version !== 1) return DEFAULT_AGENT_PREFS;
    const closed = Array.isArray(saved.closed) ? [...new Set(saved.closed.filter(isProvider))] : [];
    return { closed, active: isProvider(saved.active) ? saved.active : null, choices: readChoices(saved.choices), autoApprove: saved.autoApprove === true };
  } catch {
    // Damaged or blocked storage shows every tab.
    return DEFAULT_AGENT_PREFS;
  }
}

/** The tabs shown, in the providers' order. The last open tab cannot be closed, so at least one is always shown. */
export function openTabs(prefs: AgentPrefs): AgentProvider[] {
  const open = AGENT_PROVIDERS.filter(id => !prefs.closed.includes(id));
  return open.length ? open : AGENT_PROVIDERS.slice(0, 1);
}

export function closeTab(prefs: AgentPrefs, id: AgentProvider): AgentPrefs {
  const open = AGENT_PROVIDERS.filter(other => other !== id && !prefs.closed.includes(other));
  if (!open.length || prefs.closed.includes(id)) return prefs;
  return { ...prefs, closed: [...prefs.closed, id], active: prefs.active && prefs.active !== id ? prefs.active : open[0] };
}

export const reopenTab = (prefs: AgentPrefs, id: AgentProvider): AgentPrefs => ({ ...prefs, closed: prefs.closed.filter(other => other !== id), active: id });
export const chooseTab = (prefs: AgentPrefs, id: AgentProvider): AgentPrefs => prefs.active === id ? prefs : { ...prefs, active: id };
export const chooseModel = (prefs: AgentPrefs, id: AgentProvider, choice: ModelChoice): AgentPrefs => ({ ...prefs, choices: { ...prefs.choices, [id]: choice } });

/** A provider's models for the picker: loading, listed, or not available (the picker then offers the default only). */
export type ModelList = 'loading' | 'failed' | ModelInfo[];

/**
 * The model and effort a message is sent with: the saved choice while the account still offers it, otherwise the
 * provider's defaults (nothing is sent, so the provider decides).
 */
export function effectiveChoice(models: ModelList | undefined, choice: ModelChoice | undefined): { model?: ModelInfo; effort?: string; send: ModelChoice } {
  const list = Array.isArray(models) ? models : [];
  const chosen = list.find(model => model.id === choice?.model);
  const model = chosen ?? list.find(item => item.isDefault) ?? list[0];
  const effort = choice?.effort && model?.efforts?.includes(choice.effort) ? choice.effort : model?.defaultEffort;
  const send: ModelChoice = { ...(chosen && { model: chosen.id }), ...(choice?.effort && effort === choice.effort && { effort }) };
  return { model, effort, send };
}

/** `inUse` tells, at any moment, whether a provider has an active turn here: another window's choices do not close its tab. */
export function useAgentPrefs(inUse: (id: AgentProvider) => boolean): [AgentPrefs, (change: (prefs: AgentPrefs) => AgentPrefs) => void] {
  const [prefs, setPrefs] = useState(readAgentPrefs);
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key !== KEY && event.key !== null) return;
      const next = readAgentPrefs();
      setPrefs({ ...next, closed: next.closed.filter(id => !inUse(id)) });
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [inUse]);
  const update = useCallback((change: (prefs: AgentPrefs) => AgentPrefs) => setPrefs(previous => {
    const next = change(previous);
    if (next !== previous) {
      try { localStorage.setItem(KEY, JSON.stringify({ version: 1, ...next })); } catch { /* Storage blocked: the tabs last for this session. */ }
    }
    return next;
  }), []);
  return [prefs, update];
}
