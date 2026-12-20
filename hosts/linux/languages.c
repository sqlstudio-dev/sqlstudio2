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


#include "languages.h"
#include <string.h>

/* A language tag WebKit and Intl accept: a 2–3 letter language, then subtags of letters and digits (de, pt-BR). */
static gboolean is_language_tag(const gchar *tag) {
    gsize language = strspn(tag, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ");
    if (language < 2 || language > 3) return FALSE;
    for (const gchar *subtag = tag + language; *subtag; ) {
        if (*subtag++ != '-') return FALSE;
        gsize length = strspn(subtag, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789");
        if (length == 0 || length > 8) return FALSE;
        subtag += length;
    }
    return TRUE;
}

gchar **page_languages(const gchar *const *locale_names) {
    GPtrArray *tags = g_ptr_array_new();
    for (gsize index = 0; locale_names && locale_names[index]; index++) {
        const gchar *name = locale_names[index];
        if (strpbrk(name, ".@")) continue;
        gchar *tag = g_strdelimit(g_strdup(name), "_", '-');
        gboolean seen = FALSE;
        for (guint other = 0; other < tags->len && !seen; other++) seen = !g_ascii_strcasecmp(g_ptr_array_index(tags, other), tag);
        if (!seen && is_language_tag(tag)) {
            g_ptr_array_add(tags, tag);
        } else {
            g_free(tag);
        }
    }
    if (tags->len == 0) g_ptr_array_add(tags, g_strdup("en-US"));
    g_ptr_array_add(tags, NULL);
    return (gchar **)g_ptr_array_free(tags, FALSE);
}
