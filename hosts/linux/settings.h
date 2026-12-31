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

#pragma once
#include <gtk/gtk.h>

/* Settings in the host: the main window's size, kept in $XDG_CONFIG_HOME/sqlstudio2/workspace.json
 * (read from endless-control/, the folder of earlier builds, until it exists). */

enum { SETTINGS_DEFAULT_WIDTH = 1120, SETTINGS_DEFAULT_HEIGHT = 760, SETTINGS_MIN_WIDTH = 720, SETTINGS_MIN_HEIGHT = 520 };

/* Restores the window's saved size before it is shown, then keeps it saved. Call once, before presenting it. */
void settings_start(GtkWindow *window);
