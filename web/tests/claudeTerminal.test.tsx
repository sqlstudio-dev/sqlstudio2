import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AssistantClient, assistantClient } from '../src/assistant/client';
import type { AgentTarget } from '../src/assistant/targets';
import ClaudeTerminalTab from '../src/components/ClaudeTerminalTab';

const terminal = vi.hoisted(() => ({ write: vi.fn(), dispose: vi.fn(), data: (_: string) => {} }));
vi.mock('@xterm/xterm', () => ({ Terminal: class {
  loadAddon() {} open() {} focus() {} resize() {} onResize() {}
  write = terminal.write; dispose = terminal.dispose;
  onData(callback: (text: string) => void) { terminal.data = callback; }
} }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { proposeDimensions() { return { cols: 80, rows: 24 }; } } }));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const change = { summary: 'Describe products.', operations: [{ op: 'rename_table', table: 't1', name: 'products' }] };

it('relays terminal input, answers model reads over MCP, reviews a proposal and releases the session on close', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  const apply = vi.fn(() => ({ ok: true as const, message: 'Applied to the model as one step. Undo reverts it.' }));
  const shared: AgentTarget = { title: 'Shop', shares: 'The model structure.',
    binding: { target: { kind: 'model', workspace: 'w', document: 'm' }, revision: () => 3, subscribe: () => () => {} },
    read: async () => ({ tables: ['shop.products'] }),
    prepare: async () => ({ status: 'ready', review: { kind: 'model', items: [{ change: 'changed', object: 'table', name: 'shop.products', detail: 'renamed from items' }],
      issues: [], warnings: [], script: '' }, apply }),
  };
  const input = vi.fn(), closed = vi.fn(), answered = vi.fn(), resolved = vi.fn();
  let seq = 0, polls = 0;
  const event = (type: string, extra = {}) => ({ type, session: 's', seq: ++seq, ...extra });
  const client = new AssistantClient(() => async frame => {
    const { op, id, args } = JSON.parse(frame);
    const result = (...events: unknown[]) => JSON.stringify({ id, events });
    switch (op) {
      case 'open': return result(event('session.opened', { provider: 'claude', target: shared.binding.target }));
      case 'poll':
        if (++polls === 1) return result(event('terminal.output', { text: 'Claude Code' }),
          event('turn.started', { turn: 't' }), event('tool.request', { turn: 't', tool: 'read_model', call: 'c', revision: 3, input: {} }));
        if (polls === 2) return result(event('turn.started', { turn: 'u' }),
          event('proposal', { turn: 'u', proposal: 'p', revision: 3, tool: 'propose_model_changes', change }));
        return result();
      case 'toolResult': answered(args); return result(event('tool.answered', { turn: 't', call: 'c' }),
        event('turn.completed', { turn: 't', status: 'completed' }));
      case 'resolve': resolved(args); return result(event('proposal.resolved', { turn: 'u', proposal: 'p', outcome: args.decision }),
        event('turn.completed', { turn: 'u', status: 'completed' }));
      case 'terminalInput': input(args.text); return result();
      case 'close': closed(); return result(event('session.closed'));
      default: throw new Error('Unexpected request');
    }
  });
  vi.spyOn(assistantClient, 'open').mockImplementation((provider, binding) => client.open(provider, binding));
  const statuses: string[] = [];
  const view = render(<ClaudeTerminalTab target={shared} onStatus={status => statuses.push(status)} />);
  try {
    const button = await screen.findByText('Apply to model');
    expect(terminal.write).toHaveBeenCalledWith('Claude Code');
    expect(answered).toHaveBeenCalledWith(expect.objectContaining({ revision: 3, result: { tables: ['shop.products'] } }));
    expect(screen.getByLabelText('Affected objects').textContent).toContain('shop.products — renamed from items');
    expect(apply).not.toHaveBeenCalled();
    terminal.data('/help\r');
    fireEvent.click(screen.getByText('Stop'));
    await waitFor(() => expect(input.mock.calls).toEqual([['/help\r'], ['\x03']]));
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(resolved).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ decision: 'accept', revision: 3, proposal: 'p' })));
    expect(apply).toHaveBeenCalledOnce();
    expect(statuses).toEqual(expect.arrayContaining(['starting', 'running', 'review']));
    view.unmount();
    await waitFor(() => expect(closed).toHaveBeenCalledOnce());
  } finally { view.unmount(); }
});
