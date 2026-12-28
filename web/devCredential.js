import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

// Mirror backend/app/user_data.py:user_data_dir(), including XDG's absolute-path rule.
function userDataDir() {
  const { ENDLESS_DATA_DIR, APPDATA, XDG_DATA_HOME } = process.env;
  if (ENDLESS_DATA_DIR) return resolve(import.meta.dirname, '../backend', ENDLESS_DATA_DIR);
  if (process.platform === 'win32') return join(APPDATA || join(homedir(), 'AppData', 'Roaming'), 'SQLStudio2');
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'SQLStudio2');
  const base = XDG_DATA_HOME && isAbsolute(XDG_DATA_HOME) ? XDG_DATA_HOME : join(homedir(), '.local', 'share');
  return join(base, 'sqlstudio2');
}

export async function readApiCredential(directory = userDataDir()) {
  try {
    const record = JSON.parse(await readFile(join(directory, 'api-credential.json'), 'utf8'));
    const credential = record?.credential;
    if (typeof credential === 'string' && /^[A-Za-z0-9_-]{32,256}$/.test(credential)) return credential;
  } catch (error) {
    // A standalone backend may be absent or restarting. Never print the file or a JSON parse error.
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
}

function injectionDisabledReason({ host, allowedHosts = [] }, url) {
  if (![undefined, false, '127.0.0.1', 'localhost', '::1'].includes(host)) {
    return 'Vite is listening outside loopback';
  }
  if (process.env.__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS !== undefined || allowedHosts === true ||
      allowedHosts.some(name => !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(name))) {
    return 'Vite has additional allowed hosts';
  }
  if (!url || url.username || url.password || !['http:', 'https:'].includes(url.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    return 'VITE_API_URL must point to a loopback backend';
  }
}

/** @returns {import('vite').Plugin} */
export function devCredential() {
  const warned = new Set();
  return {
    name: 'sqlstudio2-api-credential',
    apply: 'serve',
    async transformIndexHtml(_html, { server }) {
      function warnOnce(reason) {
        if (warned.has(reason)) return;
        server.config.logger.warn(`API credential injection disabled because ${reason}.`);
        warned.add(reason);
      }
      const apiUrl = server.config.env.VITE_API_URL || 'http://127.0.0.1:8000';
      const url = URL.parse(apiUrl);
      const reason = injectionDisabledReason(server.config.server, url);
      if (reason) return warnOnce(reason);
      let credential;
      try {
        credential = await readApiCredential();
      } catch {
        return warnOnce('the credential file could not be read');
      }
      if (!credential) return warnOnce('the credential file is missing or invalid');
      const config = JSON.stringify({ apiUrl, credential }).replaceAll('<', '\\u003c');
      return [{
        tag: 'script',
        injectTo: 'head-prepend',
        children: `if (window === window.top && !Object.hasOwn(window, '__ENDLESS_DESKTOP__')) {
          Object.defineProperty(window, '__ENDLESS_DESKTOP__', { value: Object.freeze(${config}) });
        }`,
      }];
    },
  };
}
