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

/**
 * A domain-neutral wizard: grouped step list, step content, progress and a persistent footer. It knows nothing about
 * what the steps do; the owner passes each step's status and whether it can be opened.
 */

import { memo, useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { AlertTriangle, Check, Circle, CircleDot, Loader2, MinusCircle, RotateCcw, XCircle } from 'lucide-react';

export type WizardStatus = 'active' | 'pending' | 'running' | 'completed' | 'warning' | 'failed' | 'skipped' | 'invalidated';

export interface WizardStepItem {
  id: string; label: string; number?: number; status: WizardStatus;
  /** Why the step cannot be opened now; it stays listed. */
  disabledReason?: string | null;
  /** Shown as the step's tooltip, e.g. why it is skipped. */
  note?: string | null;
}
export interface WizardGroup { id: string; label: string; steps: WizardStepItem[] }

export const STATUS_LABELS: Record<WizardStatus, string> = {
  active: 'Current step', pending: 'Not started', running: 'Running', completed: 'Completed', warning: 'Completed with warnings',
  failed: 'Failed', skipped: 'Skipped', invalidated: 'Needs to be redone',
};

/** The status icon of a step, with its name for assistive technology. */
export function WizardStepStatus({ status }: { status: WizardStatus }) {
  const icon = {
    active: <CircleDot size={13} />, pending: <Circle size={13} />, running: <Loader2 size={13} className="wizard-spin" />,
    completed: <Check size={13} />, warning: <AlertTriangle size={13} />, failed: <XCircle size={13} />, skipped: <MinusCircle size={13} />,
    invalidated: <RotateCcw size={13} />,
  }[status];
  return <span className={`wizard-status wizard-status-${status}`} title={STATUS_LABELS[status]}>
    <span aria-hidden="true">{icon}</span><span className="sr-only">{STATUS_LABELS[status]}</span>
  </span>;
}

interface SidebarProps { label: string; groups: WizardGroup[]; activeId: string; onSelect: (id: string) => void }

/** The grouped step list. Arrow keys move between steps, Enter or Space opens one; steps that cannot be opened explain why. */
export const WizardSidebar = memo(function WizardSidebar({ label, groups, activeId, onSelect }: SidebarProps) {
  const listRef = useRef<HTMLElement>(null);
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const buttons = [...listRef.current?.querySelectorAll<HTMLButtonElement>('button[data-step]') ?? []];
    const index = buttons.indexOf(event.currentTarget);
    const next = event.key === 'ArrowDown' ? buttons[index + 1] : event.key === 'ArrowUp' ? buttons[index - 1]
      : event.key === 'Home' ? buttons[0] : event.key === 'End' ? buttons.at(-1) : undefined;
    if (next) { event.preventDefault(); next.focus(); }
  };
  return <nav ref={listRef} className="wizard-sidebar" aria-label={label}>
    {groups.map((group) => <section key={group.id} className="wizard-group" aria-labelledby={`wizard-group-${group.id}`}>
      <h3 id={`wizard-group-${group.id}`}>{group.label}</h3>
      <ol>
        {group.steps.map((step) => {
          const active = step.id === activeId;
          const disabled = !active && Boolean(step.disabledReason);
          return <li key={step.id}>
            <button type="button" data-step={step.id} className={`wizard-step-link${active ? ' active' : ''}`} aria-current={active ? 'step' : undefined}
              aria-disabled={disabled || undefined} tabIndex={active ? 0 : -1} title={step.disabledReason ?? step.note ?? undefined}
              onClick={() => { if (!disabled && !active) onSelect(step.id); }} onKeyDown={onKeyDown}>
              <WizardStepStatus status={active ? (step.status === 'running' ? 'running' : 'active') : step.status} />
              <span className="wizard-step-label">{step.label}</span>
            </button>
          </li>;
        })}
      </ol>
    </section>)}
  </nav>;
});

interface LayoutProps {
  /** Remembers the sidebar width per kind of wizard (a per-viewer convenience). */
  storageKey: string; sidebar: ReactNode; footer: ReactNode; children: ReactNode; label: string;
}
const MIN_WIDTH = 180, MAX_WIDTH = 420, DEFAULT_WIDTH = 236;
const storedWidth = (key: string) => {
  try { const value = Number(localStorage.getItem(key)); return value >= MIN_WIDTH && value <= MAX_WIDTH ? value : DEFAULT_WIDTH; }
  catch { return DEFAULT_WIDTH; }
};

/** Sidebar, resizable with the pointer or the arrow keys, beside scrollable content above a footer that always stays visible. */
export function WizardLayout({ storageKey, sidebar, footer, children, label }: LayoutProps) {
  const [width, setWidth] = useState(() => storedWidth(storageKey));
  const drag = useRef<{ start: number; width: number } | null>(null);
  useEffect(() => { try { localStorage.setItem(storageKey, String(width)); } catch { /* only a convenience */ } }, [storageKey, width]);
  const clamp = (value: number) => Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(value)));
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    drag.current = { start: event.clientX, width };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current) setWidth(clamp(drag.current.width + event.clientX - drag.current.start));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? 40 : 10;
    if (event.key === 'ArrowLeft') { event.preventDefault(); setWidth((value) => clamp(value - step)); }
    if (event.key === 'ArrowRight') { event.preventDefault(); setWidth((value) => clamp(value + step)); }
  };
  return <div className="wizard-layout" role="region" aria-label={label}>
    <div className="wizard-body">
      <div className="wizard-sidebar-pane" style={{ width }}>{sidebar}</div>
      <div role="separator" aria-orientation="vertical" aria-label="Resize the step list" aria-valuemin={MIN_WIDTH} aria-valuemax={MAX_WIDTH}
        aria-valuenow={width} tabIndex={0} className="wizard-resizer" onPointerDown={onPointerDown} onPointerMove={onPointerMove}
        onPointerUp={() => { drag.current = null; }} onKeyDown={onKeyDown} />
      <div className="wizard-content">{children}</div>
    </div>
    {footer}
  </div>;
}

interface StepProps { number?: number; title: string; description?: string; status?: ReactNode; children: ReactNode }

/** One step's heading, description and scrollable content. Focus moves to the heading when the step changes. */
export function WizardStep({ number, title, description, status, children }: StepProps) {
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => { headingRef.current?.focus({ preventScroll: true }); }, [title]);
  return <section className="wizard-step" aria-labelledby={headingId}>
    <header className="wizard-step-header">
      <div>
        <h2 id={headingId} ref={headingRef} tabIndex={-1}>{number !== undefined && <span className="wizard-step-number">{String(number).padStart(2, '0')}</span>}{title}</h2>
        {description && <p>{description}</p>}
      </div>
      {status}
    </header>
    <div className="wizard-step-scroll">{children}</div>
  </section>;
}

interface ProgressProps {
  label: string; completed: number; total: number | null;
  /** A short line under the bar, e.g. the object being read. */
  detail?: string | null;
}

/** Determinate when the total is known, indeterminate otherwise. */
export function WizardProgress({ label, completed, total, detail }: ProgressProps) {
  const known = total !== null && total > 0;
  const percent = known ? Math.min(100, Math.round((completed / total) * 100)) : undefined;
  return <div className="wizard-progress">
    <div className="wizard-progress-text"><span>{label}</span>{known && <span>{completed} / {total} · {percent}%</span>}</div>
    <div className={`wizard-progress-track${known ? '' : ' indeterminate'}`} role="progressbar" aria-label={label}
      aria-valuemin={known ? 0 : undefined} aria-valuemax={known ? total : undefined} aria-valuenow={known ? completed : undefined}>
      <span style={known ? { width: `${percent}%` } : undefined} />
    </div>
    {detail && <div className="wizard-progress-detail" title={detail}>{detail}</div>}
  </div>;
}

export interface FooterAction { label: string; onClick: () => void; disabled?: boolean; reason?: string | null; primary?: boolean; icon?: ReactNode }
interface FooterProps { start?: FooterAction[]; end?: FooterAction[]; status?: ReactNode }

/** Cancel / Save on the left, Back / Next / Finish on the right. Disabled actions carry the reason as their description. */
export function WizardFooter({ start = [], end = [], status }: FooterProps) {
  const button = useCallback((action: FooterAction) => {
    const reasonId = action.reason ? `wizard-reason-${action.label.replace(/\W+/g, '-').toLowerCase()}` : undefined;
    return <span key={action.label} className="wizard-footer-action">
      <button type="button" className={action.primary ? 'run-button' : 'secondary-button'} disabled={action.disabled}
        title={action.disabled && action.reason ? action.reason : undefined} aria-describedby={action.disabled ? reasonId : undefined}
        onClick={action.onClick}>{action.icon}{action.label}</button>
      {action.disabled && action.reason && <span id={reasonId} className="sr-only">{action.reason}</span>}
    </span>;
  }, []);
  const blocked = end.find((action) => action.primary && action.disabled && action.reason);
  return <footer className="wizard-footer">
    <div className="wizard-footer-group">{start.map(button)}</div>
    <div className="wizard-footer-status" role="status">{status ?? (blocked ? blocked.reason : null)}</div>
    <div className="wizard-footer-group">{end.map(button)}</div>
  </footer>;
}
