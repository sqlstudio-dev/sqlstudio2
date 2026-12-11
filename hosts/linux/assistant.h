#pragma once
#include <gtk/gtk.h>
#include <webkit/webkit.h>

void assistant_attach(GtkWindow *window, WebKitWebView *view, const char *web_root,
                      gboolean (*is_trusted)(const char *));
