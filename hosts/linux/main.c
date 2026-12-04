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

#include <gtk/gtk.h>
#include <webkit/webkit.h>
#include <string.h>
#include "settings.h"
#include "assistant.h"

#define APPLICATION_ID "com.endlesscontrol.desktop"

/* The page the window shows. Only it (or files beside it) may be shown; anything else goes to the browser or nowhere. */
static gchar *trusted_page;
static GtkWindow *main_window;

static gboolean is_trusted(const char *uri) {
    if (!uri || !trusted_page) return FALSE;
    GUri *page = g_uri_parse(trusted_page, G_URI_FLAGS_NONE, NULL);
    GUri *target = g_uri_parse(uri, G_URI_FLAGS_NONE, NULL);
    gboolean trusted = FALSE;
    if (page && target && !g_ascii_strcasecmp(g_uri_get_scheme(page), g_uri_get_scheme(target))) {
        if (!g_ascii_strcasecmp(g_uri_get_scheme(page), "file")) {
            gchar *root = g_path_get_dirname(g_uri_get_path(page));
            gchar *prefix = g_strconcat(root, "/", NULL);
            const char *path = g_uri_get_path(target);
            trusted = g_str_has_prefix(path, prefix) && !strstr(path, "/../") && !g_str_has_suffix(path, "/..");
            g_free(prefix);
            g_free(root);
        } else {
            trusted = !g_strcmp0(g_uri_get_host(page), g_uri_get_host(target)) && g_uri_get_port(page) == g_uri_get_port(target);
        }
    }
    if (page) g_uri_unref(page);
    if (target) g_uri_unref(target);
    return trusted;
}

/* Links away from the app, and links that would open a new window, go to the system browser instead. */
static gboolean decide_policy(WebKitWebView *web_view, WebKitPolicyDecision *decision, WebKitPolicyDecisionType type, gpointer user_data) {
    (void)web_view; (void)user_data;
    if (type != WEBKIT_POLICY_DECISION_TYPE_NAVIGATION_ACTION && type != WEBKIT_POLICY_DECISION_TYPE_NEW_WINDOW_ACTION) return FALSE;
    WebKitNavigationAction *action = webkit_navigation_policy_decision_get_navigation_action(WEBKIT_NAVIGATION_POLICY_DECISION(decision));
    const char *uri = webkit_uri_request_get_uri(webkit_navigation_action_get_request(action));
    if (type == WEBKIT_POLICY_DECISION_TYPE_NAVIGATION_ACTION &&
        (is_trusted(uri) || !g_strcmp0(uri, "about:blank") || !g_strcmp0(uri, "about:srcdoc"))) return FALSE;
    webkit_policy_decision_ignore(decision);
    if (uri && g_str_has_prefix(uri, "https://")) g_app_info_launch_default_for_uri(uri, NULL, NULL);
    return TRUE;
}

/* A development server runs on this computer; the host never shows a remote page as the app. */
static gboolean is_local_development_url(const char *address) {
    GUri *uri = g_uri_parse(address, G_URI_FLAGS_NONE, NULL);
    if (!uri) return FALSE;
    const char *scheme = g_uri_get_scheme(uri);
    const char *host = g_uri_get_host(uri);
    gboolean ok = (!g_ascii_strcasecmp(scheme, "http") || !g_ascii_strcasecmp(scheme, "https")) &&
        (!g_strcmp0(host, "localhost") || !g_strcmp0(host, "127.0.0.1") || !g_strcmp0(host, "::1") || !g_strcmp0(host, "[::1]"));
    g_uri_unref(uri);
    return ok;
}

static void activate(GtkApplication *application, gpointer user_data) {
    (void)user_data;
    if (main_window) {
        gtk_window_present(main_window);
        return;
    }

    gchar *web_root = g_strdup(g_getenv("ENDLESS_CONTROL_WEB_ROOT"));
    if (web_root == NULL || *web_root == '\0') {
        gchar *current_dir = g_get_current_dir();
        g_free(web_root);
        web_root = g_build_filename(current_dir, "web", "dist", NULL);
        g_free(current_dir);
    }

    gchar *page_path = g_build_filename(web_root, "index.html", NULL);
    const gchar *development_url = g_getenv("ENDLESS_CONTROL_WEB_URL");
    gboolean use_development_url = development_url != NULL && *development_url != '\0';
    if (use_development_url && !is_local_development_url(development_url)) {
        g_printerr("ENDLESS_CONTROL_WEB_URL must be an HTTP or HTTPS URL on this computer (localhost).\n");
        g_free(page_path);
        g_free(web_root);
        g_application_quit(G_APPLICATION(application));
        return;
    }
    if (!use_development_url && !g_file_test(page_path, G_FILE_TEST_IS_REGULAR)) {
        g_printerr("React app not found at %s. Build it with `npm --prefix web run build`.\n", page_path);
        g_free(page_path);
        g_free(web_root);
        g_application_quit(G_APPLICATION(application));
        return;
    }

    GtkWidget *window = gtk_application_window_new(application);
    gtk_window_set_title(GTK_WINDOW(window), "Endless Control");
    gtk_widget_set_size_request(window, SETTINGS_MIN_WIDTH, SETTINGS_MIN_HEIGHT);
    /* The web app is always dark (web/src/console.css); GTK and the page background match it. */
    g_object_set(gtk_widget_get_settings(window), "gtk-application-prefer-dark-theme", TRUE, NULL);

    WebKitWebView *web_view = WEBKIT_WEB_VIEW(webkit_web_view_new());
    GdkRGBA surface = { 0x1e / 255.0, 0x1e / 255.0, 0x1e / 255.0, 1.0 };
    webkit_web_view_set_background_color(web_view, &surface);
    g_signal_connect(web_view, "decide-policy", G_CALLBACK(decide_policy), NULL);

    gchar *page_uri = use_development_url ? g_strdup(development_url) : g_filename_to_uri(page_path, NULL, NULL);
    trusted_page = g_strdup(page_uri);
    assistant_attach(GTK_WINDOW(window), web_view, web_root, is_trusted);
    gtk_window_set_child(GTK_WINDOW(window), GTK_WIDGET(web_view));
    main_window = GTK_WINDOW(window);
    g_object_add_weak_pointer(G_OBJECT(window), (gpointer *)&main_window);
    /* Shown in its saved size, so it never jumps after appearing. */
    settings_start(GTK_WINDOW(window));
    webkit_web_view_load_uri(web_view, page_uri);
    gtk_window_present(GTK_WINDOW(window));

    g_free(page_uri);
    g_free(page_path);
    g_free(web_root);
}

int main(int argc, char **argv) {
    GtkApplication *application = gtk_application_new(APPLICATION_ID, G_APPLICATION_DEFAULT_FLAGS);
    g_signal_connect(application, "activate", G_CALLBACK(activate), NULL);
    int status = g_application_run(G_APPLICATION(application), argc, argv);
    g_object_unref(application);
    g_free(trusted_page);
    return status;
}
