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

import { fireEvent, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { describeShortcutsOn, openEditor } from './support/shortcutsOn';

// CodeMirror reads the platform once, when it loads: this file is Windows throughout.
vi.hoisted(() => {
  Object.defineProperty(navigator, 'platform', { value: 'Win32', configurable: true });
  Object.defineProperty(navigator, 'vendor', { value: 'Google Inc.', configurable: true });
});

describeShortcutsOn('Windows');

it('formats with Shift+Alt+F on Windows', async () => {
  const view = await openEditor('Windows', 'select 1 from orders');
  expect(fireEvent.keyDown(view.contentDOM, { key: 'F', code: 'KeyF', keyCode: 70, shiftKey: true, altKey: true })).toBe(false);
  await waitFor(() => expect(view.state.doc.toString()).toMatch(/\n/), { timeout: 5000 });
});
