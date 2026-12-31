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


/* Unit tests of page_languages(): run with `meson test -C build/linux/release (or debug)`. */

#include "languages.h"

static void expect(const gchar *const *names, const gchar *expected) {
    gchar **tags = page_languages(names);
    gchar *actual = g_strjoinv(",", tags);
    g_assert_cmpstr(actual, ==, expected);
    g_free(actual);
    g_strfreev(tags);
}

static void test_c_locale(void) {
    /* g_get_language_names() in the C and C.UTF-8 locales: no language tag, so en-US. */
    expect((const gchar *[]){ "C", NULL }, "en-US");
    expect((const gchar *[]){ "C.UTF-8", "C", NULL }, "en-US");
    expect((const gchar *[]){ "POSIX", NULL }, "en-US");
    expect((const gchar *[]){ NULL }, "en-US");
    expect(NULL, "en-US");
}

static void test_user_locales(void) {
    expect((const gchar *[]){ "en_US.UTF-8", "en_US", "en.UTF-8", "en", "C", NULL }, "en-US,en");
    /* LANGUAGE=pl:de gives several languages, in the user's order. */
    expect((const gchar *[]){ "pl_PL.UTF-8", "pl_PL", "pl", "de_DE", "de", "C", NULL }, "pl-PL,pl,de-DE,de");
    expect((const gchar *[]){ "sr_RS@latin", "sr_RS", "sr@latin", "sr", "C", NULL }, "sr-RS,sr");
    expect((const gchar *[]){ "es_419", "es", NULL }, "es-419,es");
}

static void test_invalid_names(void) {
    expect((const gchar *[]){ "x", "toolong_US", "en__US", "en_", "en US", "en-US", "en_us", NULL }, "en-US");
}

int main(int argc, char **argv) {
    g_test_init(&argc, &argv, NULL);
    g_test_add_func("/languages/c-locale", test_c_locale);
    g_test_add_func("/languages/user-locales", test_user_locales);
    g_test_add_func("/languages/invalid-names", test_invalid_names);
    return g_test_run();
}
