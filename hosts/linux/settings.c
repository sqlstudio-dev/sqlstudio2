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

#include "settings.h"
#include <errno.h>
#include <jsc/jsc.h>
#include <math.h>

/* GTK 4 gives applications no window position (Wayland has none), so size, maximized and full screen are kept and the
 * window manager places the window. workspace.json holds other sections too; writing one keeps the rest. */

enum { SAVE_DELAY_MS = 700, MAX_FILE_SIZE = 1024 * 1024 };

static struct {
    GtkWindow *window;
    JSCContext *json;
    gchar *path;
    gchar *previous_path; /* earlier builds' workspace.json: read until path exists, never written */
    guint save_timer;
    gboolean restored;
} state;

/* --- workspace.json: a missing or damaged file reads as an empty object --- */

static JSCValue *load_workspace(void) {
    gchar *content = NULL;
    gsize length = 0;
    JSCValue *value = NULL;
    const gchar *source = g_file_test(state.path, G_FILE_TEST_EXISTS) ? state.path : state.previous_path;
    if (g_file_get_contents(source, &content, &length, NULL) && length <= MAX_FILE_SIZE) {
        value = jsc_value_new_from_json(state.json, content);
        if (jsc_context_get_exception(state.json)) {
            jsc_context_clear_exception(state.json);
            g_clear_object(&value);
        }
        if (value && (!jsc_value_is_object(value) || jsc_value_is_array(value))) g_clear_object(&value);
    }
    g_free(content);
    return value ? value : jsc_value_new_object(state.json, NULL, NULL);
}

static double number_of(JSCValue *object, const char *name, double fallback) {
    if (!jsc_value_is_object(object)) return fallback;
    JSCValue *value = jsc_value_object_get_property(object, name);
    double number = jsc_value_is_number(value) ? jsc_value_to_double(value) : fallback;
    g_object_unref(value);
    return isfinite(number) ? number : fallback;
}

static gboolean boolean_of(JSCValue *object, const char *name) {
    if (!jsc_value_is_object(object)) return FALSE;
    JSCValue *value = jsc_value_object_get_property(object, name);
    gboolean on = jsc_value_is_boolean(value) && jsc_value_to_boolean(value);
    g_object_unref(value);
    return on;
}

/* --- geometry --- */

static void fit_to_display(int *width, int *height) {
    GListModel *monitors = gdk_display_get_monitors(gtk_widget_get_display(GTK_WIDGET(state.window)));
    int most_width = 0, most_height = 0;
    for (guint i = 0; i < g_list_model_get_n_items(monitors); i++) {
        GdkMonitor *monitor = g_list_model_get_item(monitors, i);
        GdkRectangle area;
        gdk_monitor_get_geometry(monitor, &area);
        most_width = MAX(most_width, area.width);
        most_height = MAX(most_height, area.height);
        g_object_unref(monitor);
    }
    if (most_width > 0) *width = CLAMP(*width, MIN(SETTINGS_MIN_WIDTH, most_width), most_width);
    if (most_height > 0) *height = CLAMP(*height, MIN(SETTINGS_MIN_HEIGHT, most_height), most_height);
}

static void save_geometry(void) {
    if (!state.restored) return;
    int width = 0, height = 0;
    gtk_window_get_default_size(state.window, &width, &height); /* the size outside maximized and full screen */
    if (width <= 0 || height <= 0) return;
    gchar *section = g_strdup_printf("{\"width\":%d,\"height\":%d,\"maximized\":%s,\"fullscreen\":%s}", width, height,
        gtk_window_is_maximized(state.window) ? "true" : "false", gtk_window_is_fullscreen(state.window) ? "true" : "false");
    JSCValue *workspace = load_workspace();
    JSCValue *geometry = jsc_value_new_from_json(state.json, section);
    jsc_value_object_set_property(workspace, "mainWindow", geometry);
    gchar *json = jsc_value_to_json(workspace, 2);
    gchar *folder = g_path_get_dirname(state.path);
    GError *error = NULL;
    /* g_file_set_contents writes a temporary file and renames it, so a crash never leaves half a file. */
    if (g_mkdir_with_parents(folder, 0700) != 0 || !g_file_set_contents(state.path, json, -1, &error))
        g_warning("workspace.json could not be written: %s", error ? error->message : g_strerror(errno));
    g_clear_error(&error);
    g_free(folder);
    g_free(json);
    g_object_unref(geometry);
    g_object_unref(workspace);
    g_free(section);
}

static gboolean save_due(gpointer data) {
    (void)data;
    state.save_timer = 0;
    save_geometry();
    return G_SOURCE_REMOVE;
}

static void geometry_changed(void) {
    if (!state.restored) return;
    if (state.save_timer) g_source_remove(state.save_timer);
    state.save_timer = g_timeout_add(SAVE_DELAY_MS, save_due, NULL);
}

static gboolean close_requested(GtkWindow *window, gpointer data) {
    (void)window; (void)data;
    if (state.save_timer) {
        g_source_remove(state.save_timer);
        state.save_timer = 0;
    }
    save_geometry();
    return FALSE;
}

static void destroyed(GtkWidget *widget, gpointer data) {
    (void)widget; (void)data;
    if (state.save_timer) g_source_remove(state.save_timer);
    state.save_timer = 0;
    state.restored = FALSE;
    g_clear_object(&state.json);
    g_clear_pointer(&state.path, g_free);
    g_clear_pointer(&state.previous_path, g_free);
    state.window = NULL;
}

void settings_start(GtkWindow *window) {
    state.window = window;
    state.json = jsc_context_new();
    state.path = g_build_filename(g_get_user_config_dir(), "sqlstudio2", "workspace.json", NULL);
    state.previous_path = g_build_filename(g_get_user_config_dir(), "endless-control", "workspace.json", NULL);

    JSCValue *workspace = load_workspace();
    JSCValue *saved = jsc_value_object_get_property(workspace, "mainWindow");
    int width = (int)CLAMP(number_of(saved, "width", SETTINGS_DEFAULT_WIDTH), 100, 100000);
    int height = (int)CLAMP(number_of(saved, "height", SETTINGS_DEFAULT_HEIGHT), 100, 100000);
    fit_to_display(&width, &height);
    gtk_window_set_default_size(window, width, height);
    if (boolean_of(saved, "maximized")) gtk_window_maximize(window);
    if (boolean_of(saved, "fullscreen")) gtk_window_fullscreen(window);
    g_object_unref(saved);
    g_object_unref(workspace);

    state.restored = TRUE;
    g_signal_connect(window, "notify::default-width", G_CALLBACK(geometry_changed), NULL);
    g_signal_connect(window, "notify::default-height", G_CALLBACK(geometry_changed), NULL);
    g_signal_connect(window, "notify::maximized", G_CALLBACK(geometry_changed), NULL);
    g_signal_connect(window, "notify::fullscreened", G_CALLBACK(geometry_changed), NULL);
    g_signal_connect(window, "close-request", G_CALLBACK(close_requested), NULL);
    g_signal_connect(window, "destroy", G_CALLBACK(destroyed), NULL);
}
