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
#include <libsoup/soup.h>
#include <string.h>
#include "settings.h"
#include "assistant.h"
#include "backend.h"
#include "languages.h"

#define APPLICATION_ID "com.endlesscontrol.desktop"

/* The page the window shows. Only it (or files beside it) may be shown; anything else goes to the browser or nowhere. */
static gchar *trusted_page;
static GtkWindow *main_window;
/* The start-up splash over the web view, shown until the page paints its own identical splash. */
static GtkOverlay *splash_overlay;
static GtkWidget *splash_picture;
#define SPLASH_FALLBACK_SECONDS 15
#define SPLASH_WIDTH 574
#define SPLASH_HEIGHT 339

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

/* The backend this window owns: started before the page loads, stopped when the app ends. A development build
 * without an installed backend (no backend_script) shows the page at once; its backend is started separately. */
static Backend *backend;
static gchar *backend_python, *backend_script_path, *backend_config;
static WebKitWebView *app_view;
static gchar *app_uri;
static GtkOverlay *root_overlay;
static GtkWidget *error_cover;

/* Removes the native splash: the page shows its own now, or it never will (load failed, fallback timeout). */
static void hide_splash(void) {
    if (splash_overlay && splash_picture) gtk_overlay_remove_overlay(splash_overlay, splash_picture);
    splash_picture = NULL;
}

static gboolean splash_timeout(gpointer user_data) {
    (void)user_data;
    hide_splash();
    return G_SOURCE_REMOVE;
}

/* Follows the page's colour theme (web/src/settings/theme.ts): GTK's dark preference and the page background. */
static void apply_theme(WebKitWebView *web_view, gboolean dark) {
    g_object_set(gtk_widget_get_settings(GTK_WIDGET(web_view)), "gtk-application-prefer-dark-theme", dark, NULL);
    GdkRGBA surface = dark ? (GdkRGBA){ 0x1e / 255.0, 0x1e / 255.0, 0x1e / 255.0, 1.0 } : (GdkRGBA){ 1.0, 1.0, 1.0, 1.0 };
    webkit_web_view_set_background_color(web_view, &surface);
}

/* Native WebKit failures use the same local backend as the page. */
static void send_log(WebKitWebView *view, const char *frame) {
    if (strlen(frame) > 512) return;
    SoupSession *session = g_object_get_data(G_OBJECT(view), "diagnostics-session");
    if (!session) {
        session = soup_session_new();
        soup_session_set_timeout(session, 2);
        g_object_set_data_full(G_OBJECT(view), "diagnostics-session", session, g_object_unref);
    }
    g_autofree char *url = g_strdup_printf("http://127.0.0.1:%d/api/diagnostics/events", backend ? backend_port(backend) : 8000);
    g_autoptr(SoupMessage) message = soup_message_new("POST", url);
    if (backend)
        soup_message_headers_append(soup_message_get_request_headers(message), "X-Endless-Credential", backend_credential(backend));
    soup_message_add_flags(message, SOUP_MESSAGE_NO_REDIRECT);
    soup_message_headers_append(soup_message_get_request_headers(message), "X-SQLStudio-Native", "1");
    g_autoptr(GBytes) body = g_bytes_new(frame, strlen(frame));
    soup_message_set_request_body_from_bytes(message, "application/json", body);
    soup_session_send_and_read_async(session, message, G_PRIORITY_DEFAULT, NULL, NULL, NULL);
}

/* Only accept notices from the trusted page. */
static void host_message(WebKitUserContentManager *manager, JSCValue *value, gpointer user_data) {
    (void)manager;
    WebKitWebView *web_view = WEBKIT_WEB_VIEW(user_data);
    if (!is_trusted(webkit_web_view_get_uri(web_view)) || !jsc_value_is_string(value)) return;
    gchar *notice = jsc_value_to_string(value);
    if (!g_strcmp0(notice, "splash-shown")) hide_splash();
    else if (!g_strcmp0(notice, "theme-dark")) apply_theme(web_view, TRUE);
    else if (!g_strcmp0(notice, "theme-light")) apply_theme(web_view, FALSE);
    else if (g_str_has_prefix(notice, "logging:")) send_log(web_view, notice + strlen("logging:"));
    g_free(notice);
}

static void webkit_failure(WebKitWebView *view) {
    g_autofree char *id = g_uuid_string_random();
    g_autofree char *frame = g_strdup_printf("{\"eventName\":\"WebKitFailed\",\"operationId\":\"%s\"}", id);
    send_log(view, frame);
}

static void webkit_terminated(WebKitWebView *view, WebKitWebProcessTerminationReason reason, gpointer data) {
    (void)reason; (void)data;
    webkit_failure(view);
}

static gboolean load_failed(WebKitWebView *web_view, WebKitLoadEvent event, char *uri, GError *error, gpointer user_data) {
    (void)event; (void)uri; (void)user_data;
    if (!g_error_matches(error, WEBKIT_NETWORK_ERROR, WEBKIT_NETWORK_ERROR_CANCELLED)) webkit_failure(web_view);
    hide_splash();
    return FALSE; /* WebKit shows its own error page */
}

/* --- the packaged page: sqlstudio://app --- */

/* The packaged React app is served as sqlstudio://app/…, an origin that does not depend on where the app is installed
 * or on the backend's port, so the page's storage survives both. The backend allows this origin (CORS). */
#define APP_SCHEME "sqlstudio"
#define APP_PAGE "sqlstudio://app/index.html"
static gchar *app_root;

static const char *mime_type_of(const char *path) {
    static const struct { const char *suffix, *type; } known[] = {
        { ".html", "text/html" }, { ".js", "text/javascript" }, { ".mjs", "text/javascript" }, { ".css", "text/css" },
        { ".json", "application/json" }, { ".svg", "image/svg+xml" }, { ".png", "image/png" }, { ".ico", "image/x-icon" },
        { ".woff2", "font/woff2" }, { ".woff", "font/woff" }, { ".wasm", "application/wasm" }, { ".map", "application/json" },
    };
    for (gsize index = 0; index < G_N_ELEMENTS(known); index++) {
        if (g_str_has_suffix(path, known[index].suffix)) return known[index].type;
    }
    return "application/octet-stream";
}

/* Answers sqlstudio://app/<path> with the file under the web root; anything else, or outside it, is not found. */
static void serve_app_file(WebKitURISchemeRequest *request, gpointer data) {
    (void)data;
    GUri *uri = g_uri_parse(webkit_uri_scheme_request_get_uri(request), G_URI_FLAGS_NONE, NULL);
    gboolean ours = uri && !g_strcmp0(g_uri_get_host(uri), "app");
    if (uri) g_uri_unref(uri);
    const char *path = webkit_uri_scheme_request_get_path(request);
    if (!path || !*path || !strcmp(path, "/")) path = "/index.html";
    gchar *contents = NULL;
    gsize length = 0;
    GError *error = NULL;
    if (ours && path[0] == '/' && !strstr(path, "..") && !strchr(path, '\\')) {
        gchar *file = g_build_filename(app_root, path + 1, NULL);
        g_file_get_contents(file, &contents, &length, &error);
        g_free(file);
    } else {
        error = g_error_new_literal(G_IO_ERROR, G_IO_ERROR_NOT_FOUND, "Not part of the app.");
    }
    if (!contents) {
        webkit_uri_scheme_request_finish_error(request, error);
        g_error_free(error);
        return;
    }
    GInputStream *stream = g_memory_input_stream_new_from_data(contents, (gssize)length, g_free);
    webkit_uri_scheme_request_finish(request, stream, (gint64)length, mime_type_of(path));
    g_object_unref(stream);
}

static void serve_app_scheme(WebKitWebContext *context, const char *web_root) {
    if (app_root) return;
    app_root = g_strdup(web_root);
    WebKitSecurityManager *security = webkit_web_context_get_security_manager(context);
    /* A secure context (crypto.randomUUID) that may call the backend with CORS. */
    webkit_security_manager_register_uri_scheme_as_secure(security, APP_SCHEME);
    webkit_security_manager_register_uri_scheme_as_cors_enabled(security, APP_SCHEME);
    webkit_web_context_register_uri_scheme(context, APP_SCHEME, serve_app_file, NULL, NULL);
}

/* The trusted page's scheme, host and port, as location.protocol + '//' + location.host gives them. */
static gchar *trusted_origin(void) {
    GUri *page = trusted_page ? g_uri_parse(trusted_page, G_URI_FLAGS_NONE, NULL) : NULL;
    if (!page || !g_uri_get_host(page)) {
        if (page) g_uri_unref(page);
        return NULL;
    }
    const char *host = g_uri_get_host(page);
    gchar *authority = strchr(host, ':') ? g_strdup_printf("[%s]", host) : g_strdup(host); /* IPv6, as in location.host */
    gchar *origin = g_uri_get_port(page) > 0
        ? g_strdup_printf("%s://%s:%d", g_uri_get_scheme(page), authority, g_uri_get_port(page))
        : g_strdup_printf("%s://%s", g_uri_get_scheme(page), authority);
    g_free(authority);
    g_uri_unref(page);
    return origin;
}

/* --- owned backend --- */

static void start_backend(void);

static void show_app(void) {
    if (app_view && app_uri) webkit_web_view_load_uri(app_view, app_uri);
}

static void remove_startup_error(void) {
    if (error_cover && root_overlay) gtk_overlay_remove_overlay(root_overlay, error_cover);
    error_cover = NULL;
}

static void retry_clicked(GtkButton *button, gpointer data) {
    (void)data;
    gtk_widget_set_sensitive(GTK_WIDGET(button), FALSE);
    gtk_button_set_label(button, "Starting\u2026");
    start_backend();
}

static void close_clicked(GtkButton *button, gpointer data) {
    (void)button; (void)data;
    if (main_window) gtk_window_destroy(main_window);
}

/* Covers the window with the problem and the ways on: try again, or close. Shown natively, since the page may never load. */
static void show_startup_error(const char *title, const char *message) {
    hide_splash();
    remove_startup_error();
    if (!root_overlay) return;
    GtkWidget *cover = gtk_box_new(GTK_ORIENTATION_VERTICAL, 0);
    gtk_widget_add_css_class(cover, "background");
    GtkWidget *content = gtk_box_new(GTK_ORIENTATION_VERTICAL, 14);
    gtk_widget_set_halign(content, GTK_ALIGN_CENTER);
    gtk_widget_set_valign(content, GTK_ALIGN_CENTER);
    gtk_widget_set_vexpand(content, TRUE);
    gtk_widget_set_margin_start(content, 24);
    gtk_widget_set_margin_end(content, 24);
    GtkWidget *heading = gtk_label_new(title);
    gtk_widget_add_css_class(heading, "title-2");
    gtk_label_set_xalign(GTK_LABEL(heading), 0);
    GtkWidget *detail = gtk_label_new(message);
    gtk_label_set_wrap(GTK_LABEL(detail), TRUE);
    gtk_label_set_max_width_chars(GTK_LABEL(detail), 70);
    gtk_label_set_selectable(GTK_LABEL(detail), TRUE);
    gtk_label_set_xalign(GTK_LABEL(detail), 0);
    GtkWidget *buttons = gtk_box_new(GTK_ORIENTATION_HORIZONTAL, 8);
    GtkWidget *retry = gtk_button_new_with_label("Try again");
    g_signal_connect(retry, "clicked", G_CALLBACK(retry_clicked), NULL);
    gtk_widget_set_visible(retry, backend_script_path != NULL);
    GtkWidget *close = gtk_button_new_with_label("Close");
    g_signal_connect(close, "clicked", G_CALLBACK(close_clicked), NULL);
    gtk_box_append(GTK_BOX(buttons), retry);
    gtk_box_append(GTK_BOX(buttons), close);
    gtk_box_append(GTK_BOX(content), heading);
    gtk_box_append(GTK_BOX(content), detail);
    gtk_box_append(GTK_BOX(content), buttons);
    gtk_box_append(GTK_BOX(cover), content);
    gtk_overlay_add_overlay(root_overlay, cover);
    error_cover = cover;
    gtk_widget_grab_focus(backend_script_path ? retry : close);
}

static void backend_exited(Backend *ended, gpointer data) {
    (void)data;
    if (ended != backend) return;
    backend = NULL;
    backend_stop(ended);
    show_startup_error("SQLStudio2 stopped working", "Its backend ended unexpectedly. Work that was not saved may be lost.");
}

static void backend_started(Backend *started, const char *reason, const char *message, const char *log_path, gpointer data) {
    (void)reason; (void)data;
    if (!main_window) {
        backend_stop(started);
        return;
    }
    if (!started) {
        gchar *text = log_path ? g_strdup_printf("%s\n\nDetails are in %s", message, log_path) : g_strdup(message);
        show_startup_error("SQLStudio2 could not start", text);
        g_free(text);
        return;
    }
    backend = started;
    remove_startup_error();
    /* Before any page script runs, the trusted page learns the backend's address and this launch's credential; a page
     * shown again after a restart gets the new ones. */
    gchar *origin = trusted_origin();
    gchar *source = origin ? backend_page_script(started, origin) : NULL;
    if (app_view && source) {
        WebKitUserContentManager *content = webkit_web_view_get_user_content_manager(app_view);
        webkit_user_content_manager_remove_all_scripts(content);
        WebKitUserScript *script = webkit_user_script_new(source, WEBKIT_USER_CONTENT_INJECT_TOP_FRAME,
                                                          WEBKIT_USER_SCRIPT_INJECT_AT_DOCUMENT_START, NULL, NULL);
        webkit_user_content_manager_add_script(content, script);
        webkit_user_script_unref(script);
    }
    g_free(source);
    g_free(origin);
    show_app();
    if (backend_config_error(started)) {
        /* The app stays usable; the next start begins again at the previously saved port. */
        GtkAlertDialog *dialog = gtk_alert_dialog_new("SQLStudio2 could not remember its port");
        gchar *detail = g_strdup_printf("It is running on port %d. %s", backend_port(started), backend_config_error(started));
        gtk_alert_dialog_set_detail(dialog, detail);
        gtk_alert_dialog_show(dialog, main_window);
        g_free(detail);
        g_object_unref(dialog);
    }
}

static void start_backend(void) {
    backend_start(backend_python, backend_script_path, backend_config, backend_ready_timeout(), backend_started, backend_exited, NULL);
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

/* ENDLESS_CONTROL_WEB_ROOT when set; else the installed copy beside the executable (<prefix>/web/dist), so the app
 * starts from any working directory; else ./web/dist for a development build run from the repository. */
static gchar *resolve_web_root(void) {
    const gchar *configured = g_getenv("ENDLESS_CONTROL_WEB_ROOT");
    if (configured && *configured) return g_strdup(configured);
    gchar *executable = g_file_read_link("/proc/self/exe", NULL);
    if (executable) {
        gchar *folder = g_path_get_dirname(executable);
        gchar *installed = g_build_filename(folder, "web", "dist", NULL);
        gchar *page = g_build_filename(installed, "index.html", NULL);
        gboolean found = g_file_test(page, G_FILE_TEST_IS_REGULAR);
        g_free(page);
        g_free(folder);
        g_free(executable);
        if (found) return installed;
        g_free(installed);
    }
    gchar *current_dir = g_get_current_dir();
    gchar *web_root = g_build_filename(current_dir, "web", "dist", NULL);
    g_free(current_dir);
    return web_root;
}

static void activate(GtkApplication *application, gpointer user_data) {
    (void)user_data;
    if (main_window) {
        gtk_window_present(main_window);
        return;
    }

    gchar *web_root = resolve_web_root();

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
    gtk_window_set_title(GTK_WINDOW(window), "SQLStudio2");
    /* The icon ships beside index.html as <application id>.png (web/public); GTK finds it by name there. */
    gtk_icon_theme_add_search_path(gtk_icon_theme_get_for_display(gtk_widget_get_display(window)), web_root);
    gtk_window_set_icon_name(GTK_WINDOW(window), APPLICATION_ID);
    gtk_widget_set_size_request(window, SETTINGS_MIN_WIDTH, SETTINGS_MIN_HEIGHT);
    /* The app starts dark; the page reports its colour theme (web/src/settings/theme.ts) and apply_theme follows it. */
    g_object_set(gtk_widget_get_settings(window), "gtk-application-prefer-dark-theme", TRUE, NULL);

    WebKitWebView *web_view = WEBKIT_WEB_VIEW(webkit_web_view_new());
    GdkRGBA surface = { 0x1e / 255.0, 0x1e / 255.0, 0x1e / 255.0, 1.0 };
    webkit_web_view_set_background_color(web_view, &surface);
    g_signal_connect(web_view, "decide-policy", G_CALLBACK(decide_policy), NULL);
    g_signal_connect(web_view, "web-process-terminated", G_CALLBACK(webkit_terminated), NULL);
    g_signal_connect(web_view, "load-failed", G_CALLBACK(load_failed), NULL);
    WebKitUserContentManager *content = webkit_web_view_get_user_content_manager(web_view);
    g_signal_connect(content, "script-message-received::endlessHost", G_CALLBACK(host_message), web_view);
    webkit_user_content_manager_register_script_message_handler(content, "endlessHost", NULL);

    WebKitWebContext *web_context = webkit_web_view_get_context(web_view);
    /* Valid language tags for navigator.language, also in the C locale (languages.h). */
    gchar **languages = page_languages(g_get_language_names());
    webkit_web_context_set_preferred_languages(web_context, (const gchar *const *)languages);
    g_strfreev(languages);
    if (!use_development_url) serve_app_scheme(web_context, web_root);
    gchar *page_uri = g_strdup(use_development_url ? development_url : APP_PAGE);
    trusted_page = g_strdup(page_uri);
    assistant_attach(GTK_WINDOW(window), web_view, web_root, is_trusted);
    GtkWidget *overlay = gtk_overlay_new();
    gtk_overlay_set_child(GTK_OVERLAY(overlay), GTK_WIDGET(web_view));
    gchar *splash_path = g_build_filename(web_root, "splash.png", NULL);
    if (g_file_test(splash_path, G_FILE_TEST_IS_REGULAR)) {
        /* The same size and place as the page's splash: 574 x 339, centered. */
        splash_picture = gtk_picture_new_for_filename(splash_path);
        gtk_picture_set_content_fit(GTK_PICTURE(splash_picture), GTK_CONTENT_FIT_CONTAIN);
        gtk_widget_set_size_request(splash_picture, SPLASH_WIDTH, SPLASH_HEIGHT);
        gtk_widget_set_halign(splash_picture, GTK_ALIGN_CENTER);
        gtk_widget_set_valign(splash_picture, GTK_ALIGN_CENTER);
        gtk_widget_set_can_target(splash_picture, FALSE);
        gtk_overlay_add_overlay(GTK_OVERLAY(overlay), splash_picture);
        splash_overlay = GTK_OVERLAY(overlay);
        g_object_add_weak_pointer(G_OBJECT(overlay), (gpointer *)&splash_overlay);
        g_timeout_add_seconds(SPLASH_FALLBACK_SECONDS, splash_timeout, NULL);
    }
    g_free(splash_path);
    gtk_window_set_child(GTK_WINDOW(window), overlay);
    root_overlay = GTK_OVERLAY(overlay);
    g_object_add_weak_pointer(G_OBJECT(overlay), (gpointer *)&root_overlay);
    main_window = GTK_WINDOW(window);
    g_object_add_weak_pointer(G_OBJECT(window), (gpointer *)&main_window);
    /* Shown in its saved size, so it never jumps after appearing. */
    settings_start(GTK_WINDOW(window));
    app_view = web_view;
    g_object_add_weak_pointer(G_OBJECT(web_view), (gpointer *)&app_view);
    app_uri = g_strdup(page_uri);
    backend_script_path = backend_script(web_root);
    gtk_window_present(GTK_WINDOW(window));
    if (backend_script_path) {
        backend_python = host_python(web_root);
        /* The per-user config.json beside workspace.json; the backend reads and saves backend.port there. */
        backend_config = g_build_filename(g_get_user_config_dir(), "sqlstudio2", "config.json", NULL);
        start_backend();
    } else {
        show_app();
    }

    g_free(page_uri);
    g_free(page_path);
    g_free(web_root);
}

int main(int argc, char **argv) {
    GtkApplication *application = gtk_application_new(APPLICATION_ID, G_APPLICATION_DEFAULT_FLAGS);
    g_signal_connect(application, "activate", G_CALLBACK(activate), NULL);
    int status = g_application_run(G_APPLICATION(application), argc, argv);
    /* GtkApplication keeps one instance per session: a second launch activates this one instead of starting a second
     * backend on the same per-user data. */
    backend_stop(backend);
    backend = NULL;
    g_object_unref(application);
    g_free(trusted_page);
    g_free(app_uri);
    g_free(backend_python);
    g_free(backend_script_path);
    g_free(backend_config);
    g_free(app_root);
    return status;
}
