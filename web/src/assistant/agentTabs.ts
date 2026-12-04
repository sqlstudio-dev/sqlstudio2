import type { AgentTarget } from './targets';

export type AgentProvider = 'codex' | 'claude';
/** What a tab's agent is doing, for the tab strip. */
export type AgentStatus = 'idle' | 'starting' | 'running' | 'review' | 'stopped' | 'failed' | 'closed';

/** One agent conversation, bound for its whole life to the target it was opened on. */
export interface AgentTab { id: string; provider: AgentProvider; target: AgentTarget; status: AgentStatus }
export interface AgentTabsState { tabs: AgentTab[]; activeId: string | null }

export type AgentTabsAction =
  | { type: 'TAB_OPENED'; tab: Omit<AgentTab, 'status'> }
  | { type: 'TAB_ACTIVATED'; id: string }
  | { type: 'TAB_CLOSED'; id: string }
  | { type: 'STATUS_CHANGED'; id: string; status: AgentStatus };

/** Open agent tabs per window. Each owns a provider process, so the count is bounded like the helper's sessions. */
export const MAX_AGENT_TABS = 8;
export const initialAgentTabs: AgentTabsState = { tabs: [], activeId: null };

export function agentTabsReducer(state: AgentTabsState, action: AgentTabsAction): AgentTabsState {
  switch (action.type) {
    case 'TAB_OPENED':
      if (state.tabs.length >= MAX_AGENT_TABS || state.tabs.some(tab => tab.id === action.tab.id)) return state;
      return { tabs: [...state.tabs, { ...action.tab, status: 'idle' }], activeId: action.tab.id };
    case 'TAB_ACTIVATED':
      return state.activeId === action.id || !state.tabs.some(tab => tab.id === action.id) ? state : { ...state, activeId: action.id };
    case 'TAB_CLOSED': {
      const index = state.tabs.findIndex(tab => tab.id === action.id);
      if (index < 0) return state;
      const tabs = state.tabs.filter(tab => tab.id !== action.id);
      const activeId = state.activeId !== action.id ? state.activeId : (tabs[index] ?? tabs[index - 1])?.id ?? null;
      return { tabs, activeId };
    }
    case 'STATUS_CHANGED': {
      const tab = state.tabs.find(item => item.id === action.id);
      if (!tab || tab.status === action.status) return state;
      return { ...state, tabs: state.tabs.map(item => item === tab ? { ...item, status: action.status } : item) };
    }
    default: return assertNever(action);
  }
}

function assertNever(action: never): never {
  throw new Error(`Unhandled agent tab action: ${JSON.stringify(action)}`);
}
