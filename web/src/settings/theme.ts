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

import { useSyncExternalStore } from 'react';
import { notifyHost } from '../host/bridge';
import { getEditorSettings, subscribeEditorSettings, useEditorSettings, type ThemePreference } from '../editor/persistence';

/** The theme actually shown. console.css defines the light colours under [data-theme="light"]. */
export type Theme = 'dark' | 'light';

const LIGHT_QUERY = '(prefers-color-scheme: light)';
const systemQuery = (): MediaQueryList | null => typeof window.matchMedia === 'function' ? window.matchMedia(LIGHT_QUERY) : null;
const systemPrefersLight = (): boolean => systemQuery()?.matches ?? false;
function subscribeSystem(listener: () => void): () => void {
  const query = systemQuery();
  query?.addEventListener('change', listener);
  return () => query?.removeEventListener('change', listener);
}

export const resolveTheme = (preference: ThemePreference, prefersLight: boolean): Theme =>
  preference === 'system' ? (prefersLight ? 'light' : 'dark') : preference;

/** Shows a theme on the page: the colour tokens and the browser's own controls (scroll bars, form controls). */
export function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
}

/** The theme for a preference right now. */
export const currentTheme = (preference: ThemePreference): Theme => resolveTheme(preference, systemPrefersLight());

/**
 * Shows the saved theme now and after every change of the preference or, for "system", of the operating system's
 * setting; the native window frame follows. Started before the first render: its subscriptions come before React's, so
 * the page has the new colours by the time components re-render and read them (the chart takes them when it is built).
 */
export function startThemeSync(): () => void {
  let shown: Theme | null = null;
  const sync = () => {
    const theme = currentTheme(getEditorSettings().theme);
    if (theme === shown) return;
    shown = theme;
    applyTheme(theme);
    notifyHost(theme === 'light' ? 'theme-light' : 'theme-dark');
  };
  sync();
  const unsubscribeSettings = subscribeEditorSettings(sync);
  const unsubscribeSystem = subscribeSystem(sync);
  return () => { unsubscribeSettings(); unsubscribeSystem(); };
}

/** The theme shown now, from the saved preference and, for "system", the operating system's setting as it changes. */
export function useTheme(): Theme {
  const { theme: preference } = useEditorSettings();
  const prefersLight = useSyncExternalStore(subscribeSystem, systemPrefersLight, () => false);
  return resolveTheme(preference, prefersLight);
}
