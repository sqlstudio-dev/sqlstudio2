#include "assistant.h"
#include <string.h>
#include <signal.h>
#include <sys/random.h>

typedef struct {
    char *script, *python, *token;
    GSubprocess *child;
    gboolean pending;
    gboolean (*trusted)(const char *);
} Bridge;

typedef struct {
    WebKitWebView *view;
    WebKitScriptMessageReply *reply;
    JSCContext *context;
    GSubprocess *child;
    char *line;
    guint deadline;
} Request;

static void stop(Bridge *bridge) {
    g_clear_pointer(&bridge->token, g_free);
    if (bridge->child) g_subprocess_send_signal(bridge->child, SIGTERM);
    g_clear_object(&bridge->child);
    bridge->pending = FALSE;
}

static void destroy(gpointer data) {
    Bridge *bridge = data;
    stop(bridge);
    g_free(bridge->script);
    g_free(bridge->python);
    g_free(bridge);
}

static void complete(Request *request, const char *line) {
    Bridge *bridge = g_object_get_data(G_OBJECT(request->view), "assistant");
    if (request->deadline) g_source_remove(request->deadline);
    if (request->child != bridge->child || !line) {
        webkit_script_message_reply_return_error_message(request->reply, "Assistant transport closed");
        if (request->child == bridge->child) {
            g_subprocess_send_signal(bridge->child, SIGTERM);
            g_clear_object(&bridge->child);
            bridge->pending = FALSE;
        }
    } else {
        JSCValue *result = jsc_value_new_string(request->context, line);
        webkit_script_message_reply_return_value(request->reply, result);
        g_object_unref(result);
        bridge->pending = FALSE;
    }
    webkit_script_message_reply_unref(request->reply);
    g_object_unref(request->context);
    g_object_unref(request->child);
    g_object_unref(request->view);
    g_free(request->line);
    g_free(request);
}

static gboolean expire(gpointer data) {
    Request *request = data;
    request->deadline = 0;
    g_subprocess_send_signal(request->child, SIGTERM);
    return G_SOURCE_REMOVE;
}

static void read_done(GObject *source, GAsyncResult *result, gpointer data) {
    gsize size = 0;
    gchar *line = g_data_input_stream_read_line_finish(G_DATA_INPUT_STREAM(source), result, &size, NULL);
    complete(data, size <= 65535 ? line : NULL);
    g_free(line);
}

static void write_done(GObject *source, GAsyncResult *result, gpointer data) {
    Request *request = data;
    if (!g_output_stream_write_all_finish(G_OUTPUT_STREAM(source), result, NULL, NULL)) {
        complete(request, NULL);
        return;
    }
    GDataInputStream *stream = g_data_input_stream_new(g_subprocess_get_stdout_pipe(request->child));
    g_filter_input_stream_set_close_base_stream(G_FILTER_INPUT_STREAM(stream), FALSE);
    g_data_input_stream_read_line_async(stream, G_PRIORITY_DEFAULT, NULL, read_done, request);
    g_object_unref(stream);
}

static gboolean message(WebKitUserContentManager *manager, JSCValue *value, WebKitScriptMessageReply *reply, gpointer data) {
    (void)manager;
    WebKitWebView *view = WEBKIT_WEB_VIEW(data);
    Bridge *bridge = g_object_get_data(G_OBJECT(view), "assistant");
    g_autofree char *text = jsc_value_is_string(value) ? jsc_value_to_string(value) : NULL;
    if (!text || !bridge->token || bridge->pending || !bridge->trusted(webkit_web_view_get_uri(view)) ||
        !g_str_has_prefix(text, bridge->token)) {
        webkit_script_message_reply_return_error_message(reply, "Assistant request unavailable");
        return TRUE;
    }
    const char *body = text + strlen(bridge->token);
    if (strlen(body) > 65535 || strpbrk(body, "\r\n")) {
        webkit_script_message_reply_return_error_message(reply, "Invalid assistant frame");
        return TRUE;
    }
    if (!bridge->child) {
        bridge->child = g_subprocess_new(G_SUBPROCESS_FLAGS_STDIN_PIPE | G_SUBPROCESS_FLAGS_STDOUT_PIPE,
            NULL, bridge->python, "-I", bridge->script, NULL);
    }
    if (!bridge->child) {
        webkit_script_message_reply_return_error_message(reply, "Assistant runtime unavailable");
        return TRUE;
    }
    Request *request = g_new0(Request, 1);
    request->view = g_object_ref(view);
    request->child = g_object_ref(bridge->child);
    request->context = g_object_ref(jsc_value_get_context(value));
    request->reply = webkit_script_message_reply_ref(reply);
    request->line = g_strconcat(body, "\n", NULL);
    request->deadline = g_timeout_add_seconds(5, expire, request);
    bridge->pending = TRUE;
    g_output_stream_write_all_async(g_subprocess_get_stdin_pipe(bridge->child), request->line, strlen(request->line),
                                    G_PRIORITY_DEFAULT, NULL, write_done, request);
    return TRUE;
}

static void load_changed(WebKitWebView *view, WebKitLoadEvent event, gpointer data) {
    Bridge *bridge = data;
    if (event == WEBKIT_LOAD_STARTED || event == WEBKIT_LOAD_COMMITTED) stop(bridge);
    const char *uri = webkit_web_view_get_uri(view);
    if (event != WEBKIT_LOAD_FINISHED || !bridge->trusted(uri)) return;
    guint8 secret[32];
    if (getrandom(secret, sizeof secret, 0) != (ssize_t)sizeof secret) return;
    g_free(bridge->token);
    bridge->token = g_base64_encode(secret, sizeof secret);
    // GTK's message signal has no source frame. Only the trusted main document receives the capability.
    g_autofree char *expected = g_base64_encode((const guchar *)uri, strlen(uri));
    g_autofree char *script = g_strdup_printf(
        "if(location.href===atob('%s')) window.endlessAssistantRequest = s => "
        "window.webkit.messageHandlers.endlessAssistant.postMessage('%s'+s)", expected, bridge->token);
    webkit_web_view_evaluate_javascript(view, script, -1, NULL, NULL, NULL, NULL, NULL);
}

static gboolean close_window(GtkWindow *window, gpointer data) {
    (void)window;
    stop(data);
    return FALSE;
}

static void terminated(WebKitWebView *view, WebKitWebProcessTerminationReason reason, gpointer data) {
    (void)view; (void)reason;
    stop(data);
}

void assistant_attach(GtkWindow *window, WebKitWebView *view, const char *web_root, gboolean (*is_trusted)(const char *)) {
    Bridge *bridge = g_new0(Bridge, 1);
    bridge->trusted = is_trusted;
    bridge->script = g_build_filename(web_root, "..", "..", "backend", "assistant_helper.py", NULL);
    /* ENDLESS_ASSISTANT_PYTHON when set (development); else the private runtime installed beside the app
     * (<prefix>/runtime/bin/python3); else python3 from PATH for a development build without one. */
    const char *configured = g_getenv("ENDLESS_ASSISTANT_PYTHON");
    gchar *bundled = g_build_filename(web_root, "..", "..", "runtime", "bin", "python3", NULL);
    if (configured && *configured) bridge->python = g_strdup(configured);
    else if (g_file_test(bundled, G_FILE_TEST_IS_EXECUTABLE)) bridge->python = g_steal_pointer(&bundled);
    else bridge->python = g_strdup("python3");
    g_free(bundled);
    g_object_set_data_full(G_OBJECT(view), "assistant", bridge, destroy);
    WebKitUserContentManager *manager = webkit_web_view_get_user_content_manager(view);
    g_signal_connect(manager, "script-message-with-reply-received::endlessAssistant", G_CALLBACK(message), view);
    webkit_user_content_manager_register_script_message_handler_with_reply(manager, "endlessAssistant", NULL);
    g_signal_connect(view, "load-changed", G_CALLBACK(load_changed), bridge);
    g_signal_connect(view, "web-process-terminated", G_CALLBACK(terminated), bridge);
    g_signal_connect(window, "close-request", G_CALLBACK(close_window), bridge);
}
