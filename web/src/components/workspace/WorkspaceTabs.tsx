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

import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { FileCode2, Infinity as InfinityIcon, KeyRound, LayoutGrid, X } from 'lucide-react';
import { useWorkspaceActions, useWorkspaceTabs } from '../../hooks/useWorkspaces';
import { connectionAccent } from '../../models/connectionAccent';
import { tabLabels, type WorkspaceId, type WorkspaceTab } from '../../models/workspace';
import { hasUnsavedWork } from '../../reducers/sqlWorkspaceReducer';
import { Modal } from '../ui/Modal';

/** The management page's tab, always first and never closed. */
export const MANAGEMENT_TAB = 'management';
type TabKey = WorkspaceId | typeof MANAGEMENT_TAB;
export const tabElementId = (key: TabKey) => `tab-${key}`;
export const panelElementId = (key: TabKey) => `panel-${key}`;

/**
 * Connections plus one tab per open workspace. Arrow keys, Home and End move between tabs and show them; Delete closes
 * the focused workspace tab. A SQL Editor with text asks before its SQL is discarded.
 */
export function WorkspaceTabs() {
  const { tabs, activeId } = useWorkspaceTabs();
  const actions = useWorkspaceActions();
  const labels = useMemo(() => tabLabels(tabs), [tabs]);
  const [confirming, setConfirming] = useState<WorkspaceTab | null>(null);
  const buttons = useRef(new Map<TabKey, HTMLButtonElement>());
  const focusSelected = useRef(false);
  const selected: TabKey = activeId ?? MANAGEMENT_TAB;
  const keys: TabKey[] = [MANAGEMENT_TAB, ...tabs.map((tab) => tab.id)];

  // After a tab closes, keyboard focus moves to the tab shown in its place instead of being lost.
  useEffect(() => {
    if (!focusSelected.current) return;
    focusSelected.current = false;
    buttons.current.get(selected)?.focus();
  }, [selected, tabs]);

  const show = (key: TabKey) => key === MANAGEMENT_TAB ? actions.showManagement() : actions.activate(key);
  const close = (tab: WorkspaceTab) => { focusSelected.current = true; actions.close(tab.id); };
  const requestClose = (tab: WorkspaceTab) => {
    const text = actions.session(tab.id)?.getState().documents.some(hasUnsavedWork);
    if (tab.tool === 'sql-editor' && text) setConfirming(tab);
    else close(tab);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, key: TabKey) => {
    const index = keys.indexOf(key);
    const target = event.key === 'ArrowRight' ? keys[(index + 1) % keys.length]
      : event.key === 'ArrowLeft' ? keys[(index - 1 + keys.length) % keys.length]
      : event.key === 'Home' ? keys[0] : event.key === 'End' ? keys[keys.length - 1] : undefined;
    if (target !== undefined) {
      event.preventDefault();
      show(target);
      buttons.current.get(target)?.focus();
    } else if (event.key === 'Delete' && key !== MANAGEMENT_TAB) {
      event.preventDefault();
      const tab = tabs.find((item) => item.id === key);
      if (tab) requestClose(tab);
    }
  };

  const tabButton = (key: TabKey, label: string, icon: ReactNode) => <button type="button" role="tab" id={tabElementId(key)}
    ref={(element) => { if (element) buttons.current.set(key, element); else buttons.current.delete(key); }}
    aria-selected={selected === key} aria-controls={panelElementId(key)} tabIndex={selected === key ? 0 : -1}
    aria-keyshortcuts={key === MANAGEMENT_TAB ? undefined : 'Delete'} className="editor-tab-open"
    onClick={() => show(key)} onKeyDown={(event) => onKeyDown(event, key)}>{icon}<span>{label}</span></button>;

  return <>
    <div className="editor-tabs" role="tablist" aria-label="Open workspaces">
      <div role="presentation" className={`editor-tab${selected === MANAGEMENT_TAB ? ' active' : ''}`}>
        {tabButton(MANAGEMENT_TAB, 'Connections', <LayoutGrid size={14} aria-hidden="true" />)}
      </div>
      {tabs.map((tab) => {
        const label = labels.get(tab.id) ?? tab.connection.name;
        const Icon = tab.tool === 'console' ? InfinityIcon : tab.tool === 'keyspace' ? KeyRound : FileCode2;
        return <div key={tab.id} role="presentation" data-accent={connectionAccent(tab.connectionId)} className={`editor-tab${selected === tab.id ? ' active' : ''}${tab.profileRemoved ? ' orphaned' : ''}`}>
          {tabButton(tab.id, label, <Icon size={14} aria-hidden="true" />)}
          {/* Reachable by mouse; keyboard users press Delete on the tab, which the tab announces. */}
          <button type="button" className="editor-tab-close" tabIndex={-1} aria-label={`Close ${label}`}
            title="Close: ends this tab's database session" onClick={() => requestClose(tab)}><X size={12} /></button>
        </div>;
      })}
    </div>
    {confirming && <Modal title={`Close ${labels.get(confirming.id) ?? 'SQL Editor'}?`} onClose={() => setConfirming(null)}
      description="This SQL Editor has SQL text. Closing the tab discards the text and ends its database session.">
      <div className="dialog-actions">
        <button type="button" className="secondary-button" onClick={() => setConfirming(null)}>Keep editing</button>
        <button type="button" className="run-button" onClick={() => { const tab = confirming; setConfirming(null); close(tab); }}>Discard and close</button>
      </div>
    </Modal>}
  </>;
}
