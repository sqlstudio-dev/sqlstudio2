import type { AgentProvider } from '../../assistant/agentTabs';

export const names: Record<AgentProvider, string> = { codex: 'Codex', claude: 'Claude Code' };
/** The account each provider signs in with. */
export const accounts: Record<AgentProvider, string> = { codex: 'ChatGPT', claude: 'Claude' };
