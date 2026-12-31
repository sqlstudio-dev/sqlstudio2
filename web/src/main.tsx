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

import './host/installRandomUuid';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { AppProviders } from './AppProviders';
import { startThemeSync } from './settings/theme';
import { record } from './logging/diagnostics';
import './console.css';

window.addEventListener('error', () => record('PageError'));
window.addEventListener('unhandledrejection', () => record('PromiseRejected'));

// The saved theme before the first render, so the page does not start in the other one, and after every change.
startThemeSync();
record('ReactInitialized');

createRoot(document.getElementById('root')!, {
  onUncaughtError(error) { record('RenderFailed'); console.error(error); },
  onCaughtError(error) { record('RenderFailed'); console.error(error); },
  onRecoverableError(error) { record('RenderRecovered'); console.warn(error); },
}).render(
  <StrictMode><AppProviders><App /></AppProviders></StrictMode>,
);
