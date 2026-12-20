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
#include <glib.h>

/* The page's preferred languages as BCP 47 tags (en-US), from locale names in g_get_language_names() order.
 *
 * WebKit derives navigator.language from the process locale. In the C or POSIX locale, common in minimal, container
 * and WSL sessions, that is "C", which is no language tag: Intl.NumberFormat("C") throws, and uPlot does exactly that
 * while the app's bundle loads, so the app would never start. Names with an encoding or modifier (en_US.UTF-8,
 * sr_RS@latin) are skipped, since g_get_language_names() also lists them without one. Without a usable name the
 * result is { "en-US" }. Free with g_strfreev(). */
gchar **page_languages(const gchar *const *locale_names);
