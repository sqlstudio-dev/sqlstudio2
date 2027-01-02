import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MenuBar, type Commands, type Menu } from '../src/components/MenuBar';
import { SettingsDialog } from '../src/components/settings/SettingsDialog';
import { defaultEditorSettings, getEditorSettings, reloadEditorSettings, updateEditorSettings } from '../src/editor/persistence';
import { DEFAULTS, fieldProblem, FIELDS } from '../src/settings/settingsSchema';

beforeEach(() => { localStorage.clear(); reloadEditorSettings(); });
afterEach(() => { cleanup(); localStorage.clear(); reloadEditorSettings(); });

describe('menu bar', () => {
  const menus: Menu[] = [
    { label: 'File', items: [{ label: 'New Query', command: 'new' }, 'separator', { label: 'Save Model', command: 'save', shortcut: 'Ctrl+S' }] },
    { label: 'View', items: [{ label: 'Minimap', command: 'minimap', check: true }] },
  ];
  const setup = () => {
    const run = { new: vi.fn(), save: vi.fn(), minimap: vi.fn() };
    const commands: Commands = { new: { enabled: true, run: run.new }, save: { enabled: false, run: run.save }, minimap: { enabled: true, checked: true, run: run.minimap } };
    render(<MenuBar menus={menus} commands={commands} />);
    return run;
  };

  it('is driven by the keyboard: open, move between items and menus, run, and close back to the title', () => {
    const run = setup();
    const file = screen.getByRole('menuitem', { name: 'File' });
    file.focus();
    fireEvent.keyDown(file, { key: 'ArrowDown' });
    const list = screen.getByRole('menu', { name: 'File' });
    expect(document.activeElement).toBe(within(list).getByRole('menuitem', { name: 'New Query' }));
    // The disabled Save Model is skipped.
    fireEvent.keyDown(list, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(within(list).getByRole('menuitem', { name: 'New Query' }));
    fireEvent.keyDown(list, { key: 'ArrowRight' });
    const view = screen.getByRole('menu', { name: 'View' });
    expect(within(view).getByRole('menuitemcheckbox', { name: 'Minimap' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.keyDown(view, { key: 'Escape' });
    expect(screen.queryByRole('menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'View' }));
    fireEvent.click(file);
    fireEvent.click(screen.getByRole('menuitem', { name: /Save Model/ }));
    expect(run.save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('menuitem', { name: 'New Query' }));
    expect(run.new).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('closes when the pointer goes down elsewhere', () => {
    setup();
    fireEvent.click(screen.getByRole('menuitem', { name: 'File' }));
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});

describe('Settings dialog', () => {
  it('saves only on Apply or OK, and Cancel discards the draft', () => {
    const close = vi.fn();
    const view = render(<SettingsDialog onClose={close} />);
    fireEvent.click(screen.getByLabelText('Minimap'));
    fireEvent.change(screen.getByLabelText('Font size'), { target: { value: '16' } });
    expect(getEditorSettings()).toMatchObject({ minimap: false, fontSize: 13 });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(getEditorSettings()).toMatchObject({ minimap: true, fontSize: 16 });
    expect(screen.getByRole('status').textContent).toBe('Settings saved.');
    expect(screen.getByRole('button', { name: 'Apply' })).toHaveProperty('disabled', true);
    fireEvent.click(screen.getByLabelText('Word wrap'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(close).toHaveBeenCalledOnce();
    expect(getEditorSettings().wordWrap).toBe(false);
    view.unmount();
    reloadEditorSettings();
    expect(getEditorSettings()).toMatchObject({ minimap: true, fontSize: 16 });
  });

  it('refuses invalid values, shows where they are, and keeps the dialog open', () => {
    const close = vi.fn();
    render(<SettingsDialog onClose={close} />);
    fireEvent.change(screen.getByLabelText('Search settings'), { target: { value: 'rows' } });
    const limit = screen.getByLabelText('Select Rows limit');
    fireEvent.change(limit, { target: { value: '0' } });
    expect(limit.getAttribute('aria-invalid')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe(`Select Rows limit: Enter a number from 1 to ${(1_000_000).toLocaleString()}.`);
    expect(screen.getByRole('heading', { name: 'SQL Editor' })).toBeTruthy();
    expect(getEditorSettings().previewLimit).toBe(defaultEditorSettings.previewLimit);
    fireEvent.change(screen.getByLabelText('Select Rows limit'), { target: { value: '250' } });
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(close).toHaveBeenCalledOnce();
    expect(getEditorSettings().previewLimit).toBe(250);
  });

  it('resets the shown category to its defaults as a draft, and model views read their defaults from it', () => {
    updateEditorSettings({ snapToGrid: true, relationshipNames: true, fontSize: 20 });
    render(<SettingsDialog onClose={() => undefined} />);
    fireEvent.click(screen.getByRole('button', { name: 'Database Modeling' }));
    expect(screen.getByLabelText('Snap to grid')).toHaveProperty('checked', true);
    fireEvent.click(screen.getByRole('button', { name: 'Reset to Defaults' }));
    expect(screen.getByLabelText('Snap to grid')).toHaveProperty('checked', false);
    expect(getEditorSettings().snapToGrid).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(getEditorSettings()).toMatchObject({ snapToGrid: false, relationshipNames: false, fontSize: 20 });
    fireEvent.change(screen.getByLabelText('Search settings'), { target: { value: 'nothing like this' } });
    expect(screen.getByText('No setting matches.')).toBeTruthy();
  });

  it('declares a valid default for every field', () => {
    for (const field of FIELDS) expect(fieldProblem(field, DEFAULTS[field.key]), field.key).toBeNull();
  });
});
