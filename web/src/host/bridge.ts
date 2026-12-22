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

/**
 * One-way notices from the page to the native desktop host (WebView2 on Windows, WKWebView on macOS, WebKitGTK on
 * Linux). In a browser there is no host and nothing is sent. The hosts accept these only from the trusted app page.
 */
type HostNotice = 'splash-shown' | 'theme-dark' | 'theme-light' | 'diagnostics';

interface HostWindow {
  sqlStudioLogInstance?: string;
  chrome?: { webview?: { postMessage(message: string): void } };
  webkit?: { messageHandlers?: { endlessHost?: { postMessage(message: string): void } } };
}

export function desktopInstance(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  const instance = (window as HostWindow).sqlStudioLogInstance;
  return instance && /^[a-f0-9]{32}$/.test(instance) ? instance : undefined;
}

export function sendLog(frame: string): boolean {
  const handler = typeof window !== 'undefined' && (window as HostWindow).webkit?.messageHandlers?.endlessHost;
  if (handler && window.location.protocol === 'file:') {
    handler.postMessage('logging:' + frame);
    return true;
  }
  if (!desktopInstance()) return false;
  const bridge = (window as HostWindow).chrome?.webview;
  if (!bridge) return false;
  bridge.postMessage('endless.logging:' + frame);
  return true;
}

export function notifyHost(notice: HostNotice): void {
  const host = window as unknown as HostWindow;
  try {
    if (host.webkit?.messageHandlers?.endlessHost) host.webkit.messageHandlers.endlessHost.postMessage(notice);
    else host.chrome?.webview?.postMessage(`endless.host:${notice}`);
  } catch {
    // Notices are hints: the host's splash has a fallback timeout, and its frame keeps its last theme.
  }
}
