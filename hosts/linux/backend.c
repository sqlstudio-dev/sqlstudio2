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

#include "backend.h"
#include <gio/gio.h>
#include <jsc/jsc.h>
#include <errno.h>
#include <math.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/random.h>

enum { MAX_REPORT_LENGTH = 65536, SHUTDOWN_GRACE_SECONDS = 5, DEFAULT_READY_TIMEOUT = 60 };

struct Backend {
    GSubprocess *process;
    GOutputStream *lifeline;
    GCancellable *watch;
    int port;
    gchar *credential;
    gchar *config_error;
    BackendExited exited;
    gpointer user_data;
};

/* One start-up: owned by the pending read of the child's report, which always completes (the timeout cancels it). */
typedef struct {
    GSubprocess *process;
    GDataInputStream *reader;
    GCancellable *cancellable;
    gchar *instance;
    gchar *credential;
    guint timeout_id;
    guint timeout_seconds;
    gboolean timed_out;
    BackendStarted started;
    BackendExited exited;
    gpointer user_data;
} Start;

gchar *host_python(const char *web_root) {
    const char *configured = g_getenv("ENDLESS_ASSISTANT_PYTHON");
    if (configured && *configured) return g_strdup(configured);
    gchar *bundled = g_build_filename(web_root, "..", "..", "runtime", "bin", "python3", NULL);
    if (g_file_test(bundled, G_FILE_TEST_IS_EXECUTABLE)) return bundled;
    g_free(bundled);
    return g_strdup("python3");
}

gchar *backend_script(const char *web_root) {
    const char *configured = g_getenv("ENDLESS_BACKEND_DIR");
    gchar *folder = configured && *configured ? g_strdup(configured) : g_build_filename(web_root, "..", "..", "backend", NULL);
    gchar *script = g_build_filename(folder, "desktop_backend.py", NULL);
    gchar *main_module = g_build_filename(folder, "app", "main.py", NULL);
    gboolean found = g_file_test(script, G_FILE_TEST_IS_REGULAR) && g_file_test(main_module, G_FILE_TEST_IS_REGULAR);
    g_free(main_module);
    g_free(folder);
    if (found) return script;
    g_free(script);
    return NULL;
}

guint backend_ready_timeout(void) {
    const char *text = g_getenv("ENDLESS_BACKEND_READY_TIMEOUT");
    guint64 seconds = 0;
    if (text && g_ascii_string_to_unsigned(text, 10, 1, 600, &seconds, NULL)) return (guint)seconds;
    return DEFAULT_READY_TIMEOUT;
}

int backend_port(const Backend *backend) { return backend->port; }
const char *backend_credential(const Backend *backend) { return backend->credential; }
const char *backend_config_error(const Backend *backend) { return backend->config_error; }

/* Hex of `count` bytes from the kernel's secure random generator. */
static gchar *random_hex(gsize count) {
    guint8 bytes[64];
    g_assert(count <= sizeof bytes);
    for (gsize filled = 0; filled < count;) {
        ssize_t got = getrandom(bytes + filled, count - filled, 0);
        if (got < 0 && errno != EINTR) g_error("The system's secure random generator failed: %s", g_strerror(errno));
        if (got > 0) filled += (gsize)got;
    }
    GString *hex = g_string_sized_new(count * 2);
    for (gsize index = 0; index < count; index++) g_string_append_printf(hex, "%02x", bytes[index]);
    return g_string_free(hex, FALSE);
}

gchar *backend_page_script(const Backend *backend, const char *trusted_origin) {
    for (const char *character = trusted_origin; *character; character++) {
        if (!g_ascii_isalnum(*character) && !strchr(":/.-[]", *character)) return NULL;
    }
    return g_strdup_printf("(() => { if (location.protocol + '//' + location.host !== '%s') return; "
                           "Object.defineProperty(window, '__ENDLESS_DESKTOP__', { value: Object.freeze("
                           "{ apiUrl: 'http://127.0.0.1:%d', credential: '%s' }) }); })();",
                           trusted_origin, backend->port, backend->credential);
}

/* --- ending the child --- */

static gboolean force_exit(gpointer data) {
    GSubprocess *process = data;
    if (g_subprocess_get_identifier(process)) g_subprocess_force_exit(process);
    return G_SOURCE_REMOVE;
}

/* Closes the lifeline, so the backend shuts down cleanly, and kills it if it still runs after the grace period. When
 * the host exits first, the parent-death signal ends the child instead. */
static void end_process(GSubprocess *process, GOutputStream *lifeline) {
    if (lifeline) g_output_stream_close(lifeline, NULL, NULL);
    g_timeout_add_seconds_full(G_PRIORITY_DEFAULT, SHUTDOWN_GRACE_SECONDS, force_exit, g_object_ref(process), g_object_unref);
}

void backend_stop(Backend *backend) {
    if (!backend) return;
    g_cancellable_cancel(backend->watch);
    end_process(backend->process, backend->lifeline);
    g_object_unref(backend->watch);
    g_object_unref(backend->process);
    g_free(backend->credential);
    g_free(backend->config_error);
    g_free(backend);
}

static void process_ended(GObject *source, GAsyncResult *result, gpointer data) {
    GError *error = NULL;
    g_subprocess_wait_finish(G_SUBPROCESS(source), result, &error);
    if (g_error_matches(error, G_IO_ERROR, G_IO_ERROR_CANCELLED)) {
        g_error_free(error); /* backend_stop: the backend may already be freed */
        return;
    }
    g_clear_error(&error);
    Backend *backend = data;
    if (backend->exited) backend->exited(backend, backend->user_data);
}

/* --- the child's report --- */

static gchar *text_of(JSCValue *object, const char *name) {
    JSCValue *value = jsc_value_object_get_property(object, name);
    gchar *text = jsc_value_is_string(value) ? jsc_value_to_string(value) : NULL;
    g_object_unref(value);
    return text;
}

static int port_of(JSCValue *object) {
    JSCValue *value = jsc_value_object_get_property(object, "port");
    double number = jsc_value_is_number(value) ? jsc_value_to_double(value) : 0;
    g_object_unref(value);
    return isfinite(number) && number == floor(number) && number >= 1 && number <= 65535 ? (int)number : 0;
}

static void start_free(Start *start) {
    g_object_unref(start->process);
    g_object_unref(start->reader);
    g_object_unref(start->cancellable);
    g_free(start->instance);
    g_free(start->credential);
    g_free(start);
}

/* Ends the start-up with a failure: the child is stopped and the caller told why. */
static void fail(Start *start, const char *reason, const char *message, const char *log_path) {
    end_process(start->process, g_subprocess_get_stdin_pipe(start->process));
    start->started(NULL, reason, message, log_path, start->user_data);
    start_free(start);
}

static void report_read(GObject *source, GAsyncResult *result, gpointer data) {
    Start *start = data;
    if (start->timeout_id) g_source_remove(start->timeout_id);
    start->timeout_id = 0;
    gsize length = 0;
    GError *error = NULL;
    gchar *line = g_data_input_stream_read_line_finish_utf8(G_DATA_INPUT_STREAM(source), result, &length, &error);
    if (start->timed_out) {
        gchar *message = g_strdup_printf("The backend did not become ready within %u seconds.", start->timeout_seconds);
        fail(start, "timeout", message, NULL);
        g_free(message);
    } else if (!line) {
        fail(start, "exited", error ? error->message : "The backend stopped during start-up.", NULL);
    } else {
        JSCContext *context = jsc_context_new();
        JSCValue *report = length <= MAX_REPORT_LENGTH ? jsc_value_new_from_json(context, line) : NULL;
        gchar *instance = report && jsc_value_is_object(report) ? text_of(report, "instance") : NULL;
        gchar *event = instance ? text_of(report, "event") : NULL;
        int port = report && jsc_value_is_object(report) ? port_of(report) : 0;
        if (g_strcmp0(instance, start->instance) != 0 || (g_strcmp0(event, "error") != 0 && (g_strcmp0(event, "ready") != 0 || !port))) {
            fail(start, "protocol", "The backend's start-up report was not recognized.", NULL);
        } else if (!g_strcmp0(event, "error")) {
            gchar *reason = text_of(report, "reason"), *message = text_of(report, "message"), *log_path = text_of(report, "log");
            fail(start, reason ? reason : "startup_failed", message ? message : "The backend could not start.", log_path);
            g_free(reason);
            g_free(message);
            g_free(log_path);
        } else {
            Backend *backend = g_new0(Backend, 1);
            backend->process = g_object_ref(start->process);
            backend->lifeline = g_subprocess_get_stdin_pipe(start->process);
            backend->watch = g_cancellable_new();
            backend->port = port;
            backend->credential = g_strdup(start->credential);
            backend->config_error = text_of(report, "configError");
            backend->exited = start->exited;
            backend->user_data = start->user_data;
            g_subprocess_wait_async(backend->process, backend->watch, process_ended, backend);
            start->started(backend, NULL, NULL, NULL, start->user_data);
            start_free(start);
        }
        g_free(event);
        g_free(instance);
        g_clear_object(&report);
        g_object_unref(context);
    }
    g_free(line);
    g_clear_error(&error);
}

static gboolean ready_timeout(gpointer data) {
    Start *start = data;
    start->timeout_id = 0;
    start->timed_out = TRUE;
    g_cancellable_cancel(start->cancellable); /* report_read runs next and ends the start-up */
    return G_SOURCE_REMOVE;
}

/* Runs in the child before exec: SIGTERM when the host dies, however it dies. */
static void child_setup(gpointer data) {
    (void)data;
    prctl(PR_SET_PDEATHSIG, SIGTERM);
}

void backend_start(const char *python, const char *script, const char *config_path, guint timeout_seconds,
                   BackendStarted started, BackendExited exited, gpointer user_data) {
    GSubprocessLauncher *launcher = g_subprocess_launcher_new(G_SUBPROCESS_FLAGS_STDIN_PIPE | G_SUBPROCESS_FLAGS_STDOUT_PIPE);
    g_subprocess_launcher_set_child_setup(launcher, child_setup, NULL, NULL);
    gchar *folder = g_path_get_dirname(script);
    g_subprocess_launcher_set_cwd(launcher, folder);
    g_free(folder);
    GError *error = NULL;
    GSubprocess *process = g_subprocess_launcher_spawn(launcher, &error, python, "-I", script, "--config", config_path, NULL);
    g_object_unref(launcher);
    if (!process) {
        gchar *message = g_strdup_printf("The backend's Python runtime could not be started (%s): %s", python, error->message);
        started(NULL, "launch_failed", message, NULL, user_data);
        g_free(message);
        g_error_free(error);
        return;
    }

    Start *start = g_new0(Start, 1);
    start->process = process;
    start->instance = random_hex(16);
    start->credential = random_hex(32);
    start->cancellable = g_cancellable_new();
    start->timeout_seconds = timeout_seconds;
    start->started = started;
    start->exited = exited;
    start->user_data = user_data;
    start->reader = g_data_input_stream_new(g_subprocess_get_stdout_pipe(process));
    g_data_input_stream_set_newline_type(start->reader, G_DATA_STREAM_NEWLINE_TYPE_LF);

    gchar *handshake = g_strdup_printf("{\"instance\":\"%s\",\"credential\":\"%s\"}\n", start->instance, start->credential);
    g_output_stream_write_all(g_subprocess_get_stdin_pipe(process), handshake, strlen(handshake), NULL, NULL, NULL);
    g_free(handshake);
    start->timeout_id = g_timeout_add_seconds(timeout_seconds, ready_timeout, start);
    g_data_input_stream_read_line_async(start->reader, G_PRIORITY_DEFAULT, start->cancellable, report_read, start);
}
