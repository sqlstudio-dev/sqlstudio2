import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode, useState } from 'react';
import { flushSync } from 'react-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { Modal } from '../src/components/ui/Modal';

afterEach(cleanup);

it('keeps nested controls interactive and closes only the child on Escape', () => {
  const closeParent = vi.fn();
  const action = vi.fn();
  function Parent() {
    const [open, setOpen] = useState(false);
    return <Modal title="Parent" onClose={closeParent}>
      <button onClick={() => setOpen(true)}>Open child</button>
      {open && <Modal title="Child" onClose={() => flushSync(() => setOpen(false))}>
        <button onClick={action}>Child action</button>
      </Modal>}
    </Modal>;
  }
  render(<StrictMode><Parent /></StrictMode>);
  fireEvent.click(screen.getByText('Open child'));
  const button = screen.getByText('Child action');
  expect(screen.getByRole('dialog', { name: 'Parent' }).inert).toBeFalsy();
  fireEvent.click(button);
  expect(action).toHaveBeenCalledOnce();
  fireEvent.keyDown(button, { key: 'Escape' });
  expect(button.isConnected).toBe(false);
  expect(closeParent).not.toHaveBeenCalled();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(closeParent).toHaveBeenCalledOnce();
});

it('closes the last panel in DOM order even when the earlier one mounted later', () => {
  const closeFirst = vi.fn();
  const closeLast = vi.fn();
  const tree = (showFirst: boolean) => <StrictMode>
    {showFirst && <Modal title="First" onClose={closeFirst}>First panel</Modal>}
    <Modal title="Last" onClose={closeLast}>Last panel</Modal>
  </StrictMode>;
  const { rerender } = render(tree(false));
  rerender(tree(true));
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(closeLast).toHaveBeenCalledOnce();
  expect(closeFirst).not.toHaveBeenCalled();
});

it('restores focus to the opener when both panels unmount together', () => {
  const close = vi.fn();
  const tree = (count: number) => <StrictMode>
    <button>Opener</button>
    {count > 0 && <Modal title="First" onClose={close}><button>First action</button></Modal>}
    {count > 1 && <Modal title="Second" onClose={close}><button>Second action</button></Modal>}
  </StrictMode>;
  const { rerender } = render(tree(0));
  const opener = screen.getByText('Opener');
  opener.focus();
  rerender(tree(1));
  rerender(tree(2));
  expect(document.activeElement).toBe(screen.getByText('Second action'));
  rerender(tree(0));
  expect(document.activeElement).toBe(opener);
});
