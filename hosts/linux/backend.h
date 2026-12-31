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

/* The backend this host owns (backend/desktop_backend.py). It is started with a fresh launch identifier on stdin and
 * accepted only when its own stdout reports that identifier. stdin stays open as its lifeline, and the child gets
 * SIGTERM when the host dies (PR_SET_PDEATHSIG), so it never outlives the host. */
typedef struct Backend Backend;

/* Called once on the main context: the running backend, or NULL with the reason and a message (and the backend log's
 * path, when it has one). */
typedef void (*BackendStarted)(Backend *backend, const char *reason, const char *message, const char *log_path, gpointer user_data);
/* Called when a running backend ends while the host still owns it. */
typedef void (*BackendExited)(Backend *backend, gpointer user_data);

/* ENDLESS_ASSISTANT_PYTHON when set (development); else the private runtime installed beside the app
 * (<prefix>/runtime/bin/python3); else python3 from PATH for a development build without one. */
gchar *host_python(const char *web_root);

/* backend/desktop_backend.py of the installation (<prefix>/backend beside <prefix>/web/dist), or of the folder named by
 * ENDLESS_BACKEND_DIR; NULL for a development build without one, whose backend is started separately. */
gchar *backend_script(const char *web_root);

/* ENDLESS_BACKEND_READY_TIMEOUT in seconds (1 to 600) when set, otherwise 60. */
guint backend_ready_timeout(void);

void backend_start(const char *python, const char *script, const char *config_path, guint timeout_seconds,
                   BackendStarted started, BackendExited exited, gpointer user_data);
int backend_port(const Backend *backend);
const char *backend_credential(const Backend *backend);
/* The script run at the start of every document: on the trusted page (`trusted_origin`, as scheme://host[:port]) only,
 * it defines window.__ENDLESS_DESKTOP__ with the backend's address and this launch's credential, read-only
 * (web/src/api/apiRuntime.ts). The credential is never put in a URL, a log or config.json. NULL for an unusable origin. */
gchar *backend_page_script(const Backend *backend, const char *trusted_origin);
/* Why the port could not be saved to config.json, or NULL; the backend runs regardless. */
const char *backend_config_error(const Backend *backend);
/* Closes the lifeline so the backend shuts down cleanly, ends it a few seconds later if it has not, and frees it. */
void backend_stop(Backend *backend);
