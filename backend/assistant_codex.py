"""Private Codex app-server connection. Provider credentials and diagnostics stay outside the webview."""
from __future__ import annotations

import json
import os
import queue
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import webbrowser
from collections import deque
from collections.abc import Callable
from contextlib import suppress
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from assistant_tools import codex_tools, instructions


Message = dict[str, Any]
# Starts a process like subprocess.Popen, for an owner that can end it from that moment on.
Launch = Callable[..., subprocess.Popen[bytes]]
DISABLED = ("shell_tool", "unified_exec", "image_generation", "multi_agent", "multi_agent_v2",
            "apps", "plugins", "remote_plugin", "browser_use", "browser_use_external", "computer_use",
            "in_app_browser", "hooks", "skill_search", "skill_mcp_dependency_install", "tool_suggest",
            "memories", "shell_snapshot", "in_app_local_automation", "daemon_auto_start", "goals")
SUBSCRIPTIONS = frozenset(("go", "plus", "pro", "prolite", "promax", "team", "business", "edu",
                           "edu_plus", "edu_pro", "enterprise", "ent26", "enterprise_cbp_automation",
                           "enterprise_cbp_usage_based", "self_serve_business_prolite",
                           "self_serve_business_usage_based", "sci", "sci_plus"))
UNEXPECTED_ITEMS = {"commandExecution", "fileChange", "mcpToolCall", "collabAgentToolCall", "subAgentActivity",
                    "webSearch", "imageView", "imageGeneration", "hookPrompt"}


class CodexError(ValueError):
    """Public, credential-free provider status code."""


def launch_unowned(args: list[str], **options: Any) -> subprocess.Popen[bytes]:
    return subprocess.Popen(args, **options)


def end_process(child: subprocess.Popen[bytes]) -> None:
    """Kill a provider process and, where it leads its own group, what it started. Never waits."""
    if os.name != "nt":
        with suppress(ProcessLookupError, PermissionError):
            os.killpg(child.pid, signal.SIGKILL)
    child.kill()


def run(launch: Launch, args: list[str], timeout: float, *, stdin: bytes | None = None,
        **options: Any) -> subprocess.CompletedProcess[bytes]:
    """subprocess.run for a short provider command, with its process owned like any other."""
    with launch(args, stdin=subprocess.DEVNULL if stdin is None else subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, start_new_session=os.name != "nt", **options) as child:
        try:
            output, _ = child.communicate(stdin, timeout=timeout)
        except BaseException:
            end_process(child)
            raise
    return subprocess.CompletedProcess(args, child.returncode, stdout=output)


def executable() -> str:
    override = os.environ.get("ENDLESS_CODEX_EXECUTABLE")
    if override:
        path = Path(override)
        if path.is_absolute() and path.is_file() and (os.name != "nt" or path.suffix.lower() == ".exe"):
            return str(path)
        raise CodexError("missing_runtime")
    if os.name == "nt":
        # npm exposes a cmd wrapper on Windows. Run its native binary without a shell.
        shim = shutil.which("codex.cmd")
        if shim:
            package = Path(shim).parent / "node_modules/@openai/codex"
            for pattern in ("node_modules/@openai/codex-win32-*/vendor/*/bin/codex.exe",
                            "node_modules/@openai/codex-win32-*/vendor/*/codex/codex.exe"):
                binary = next(package.glob(pattern), None)
                if binary:
                    return str(binary)
    binary = shutil.which("codex.exe" if os.name == "nt" else "codex")
    if not binary:
        raise CodexError("missing_runtime")
    return binary


def profile_dir() -> Path:
    if os.name == "nt":
        root = Path(os.environ["LOCALAPPDATA"])
    elif sys.platform == "darwin":
        root = Path.home() / "Library/Application Support"
    else:
        root = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local/share")
    return root / "EndlessEditor" / "codex"


def environment(profile: Path) -> dict[str, str]:
    # Keep OS/runtime discovery and TLS settings. Codex owns the separate persistent login.
    keep = {"PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR", "HOME",
            "USERPROFILE", "APPDATA", "LOCALAPPDATA", "HOMEDRIVE", "HOMEPATH", "LANG", "LC_ALL",
            "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE", "SSL_CERT_DIR", "XDG_RUNTIME_DIR"}
    return {**{k: v for k, v in os.environ.items() if k.upper() in keep}, "CODEX_HOME": str(profile)}


def account_state(account: Message) -> str:
    identity = account.get("account")
    if identity is None:
        return "signed_out"
    if (account.get("requiresOpenaiAuth") is True and isinstance(identity, dict)
            and identity.get("type") == "chatgpt" and identity.get("planType") in SUBSCRIPTIONS):
        return "ready"
    return "unsupported_account"


class CodexProcess:
    """One serialized RPC caller; the reader keeps notifications flowing between editor polls."""

    killed = False

    def __init__(self, launch: Launch = launch_unowned) -> None:
        binary = executable()
        profile = profile_dir()
        profile.mkdir(mode=0o700, parents=True, exist_ok=True)
        env = environment(profile)
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        version = run(launch, [binary, "--version"], 2, env=env, cwd=profile, creationflags=flags)
        match = re.search(rb"codex-cli (\d+)\.(\d+)\.(\d+)", version.stdout)
        if version.returncode or not match or tuple(map(int, match.groups())) < (0, 173, 0):
            raise CodexError("incompatible_runtime")
        self.directory = tempfile.TemporaryDirectory(prefix="endless-codex-")
        settings = ['model_provider="openai"', 'forced_login_method="chatgpt"', 'sandbox_mode="read-only"',
                    'web_search="disabled"', 'approval_policy="never"', 'mcp_servers={}', 'project_doc_max_bytes=0',
                    'chatgpt_base_url="https://chatgpt.com/backend-api/"',
                    *(f"features.{name}=false" for name in DISABLED)]
        args = [binary, "app-server", "--stdio", *(arg for item in settings for arg in ("-c", item))]
        try:
            self.child = launch(args, cwd=self.directory.name, env=env, stdin=subprocess.PIPE,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                start_new_session=os.name != "nt", creationflags=flags)
        except BaseException:
            self.directory.cleanup()
            raise
        self.job = None
        if os.name == "nt":
            from assistant_windows_job import ProcessJob
            try:
                self.job = ProcessJob(self.child.pid)
            except OSError:
                self.child.kill()
                self.child.communicate(timeout=2)
                self.directory.cleanup()
                raise
        self.inbox: queue.Queue[Message] = queue.Queue(256)
        self.events: deque[Message] = deque()
        self.ended = threading.Event()
        self.sequence = 0
        self.login_id: str | None = None
        self.login_deadline = 0.0
        self.closed = False
        self.reader = threading.Thread(target=self._read, name="codex-stdio", daemon=True)
        self.reader.start()
        try:
            self.call("initialize", {"clientInfo": {"name": "endless_editor", "version": "1"},
                                     "capabilities": {"experimentalApi": True}})
            self.send({"method": "initialized"})
            config = self.call("config/read", {})["config"]
            if (config.get("model_provider") != "openai" or config.get("forced_login_method") != "chatgpt"
                    or config.get("web_search") != "disabled" or config.get("sandbox_mode") != "read-only"
                    or config.get("mcp_servers") != {} or any(config.get("features", {}).get(k) is not False for k in DISABLED)):
                raise CodexError("unsafe_configuration")
        except BaseException:
            self.close()
            raise

    def _read(self) -> None:
        stream = self.child.stdout
        assert stream is not None
        try:
            while line := stream.readline(1024 * 1024 + 1):
                if not line.endswith(b"\n") or len(line) > 1024 * 1024:
                    break
                msg = json.loads(line)
                if not isinstance(msg, dict):
                    break
                method = msg.get("method")
                if method in ("item/started", "mcpServer/startupStatus/updated"):
                    params = msg.get("params", {})
                    if params.get("item", {}).get("type") in UNEXPECTED_ITEMS or params.get("status") == "ready":
                        break
                if "id" in msg or method in ("item/agentMessage/delta", "turn/completed", "account/login/completed"):
                    self.inbox.put_nowait(msg)
        except (ValueError, RecursionError, AttributeError, OSError, queue.Full):
            pass  # The consumer sees a closed transport, never raw provider data.
        finally:
            self.ended.set()
            if self.child.poll() is None:
                self.child.kill()

    def send(self, msg: Message) -> None:
        if self.ended.is_set():
            raise CodexError("provider_exited")
        writer = self.child.stdin
        assert writer is not None
        try:
            writer.write(json.dumps(msg).encode() + b"\n")
            writer.flush()
        except OSError as error:
            raise CodexError("provider_exited") from error

    def call(self, method: str, params: Message) -> Message:
        self.sequence += 1
        self.send({"method": method, "id": self.sequence, "params": params})
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            if self.ended.is_set():
                raise CodexError("provider_exited")
            try:
                msg = self.inbox.get(timeout=0.05)
            except queue.Empty:
                continue
            if "method" not in msg and msg.get("id") == self.sequence:
                if not isinstance(msg.get("result"), dict):
                    raise CodexError("provider_failed")
                return msg["result"]
            self._dispatch(msg)
        raise CodexError("provider_timeout")

    def _dispatch(self, msg: Message) -> None:
        if "id" in msg and msg.get("method") != "item/tool/call":
            if "method" in msg:
                self.send({"id": msg["id"], "error": {"code": -32601, "message": "Unsupported editor operation"}})
            return
        # A webview round trip can span many short text deltas. Preserve tool boundaries and item order.
        if self.events and msg.get("method") == self.events[-1].get("method") == "item/agentMessage/delta":
            last, current = self.events[-1]["params"], msg["params"]
            if (all(last.get(key) == current.get(key) for key in ("threadId", "turnId", "itemId"))
                    and isinstance(current.get("delta"), str) and isinstance(last.get("delta"), str)
                    and len(last["delta"]) + len(current["delta"]) <= 4096):
                last["delta"] += current["delta"]
                return
        if len(self.events) >= 256:
            raise CodexError("provider_overflow")
        self.events.append(msg)

    def next_event(self) -> Message | None:
        if self.ended.is_set():
            raise CodexError("provider_exited")
        while len(self.events) < 256:
            try:
                self._dispatch(self.inbox.get_nowait())
            except queue.Empty:
                break
        return self.events.popleft() if self.events else None

    def status(self) -> str:
        if self.login_id:
            while event := self.next_event():
                params = event.get("params", {})
                if event.get("method") == "account/login/completed" and params.get("loginId") == self.login_id:
                    self.login_id = None
                    if params.get("success") is not True:
                        return "login_failed"
                    break
            if self.login_id and time.monotonic() > self.login_deadline:
                self.call("account/login/cancel", {"loginId": self.login_id})
                self.login_id = None
                return "login_failed"
        state = account_state(self.call("account/read", {"refreshToken": False}))
        if state == "ready" and self.call("account/rateLimits/read", {}).get("ordinaryUsageAllowed") is False:
            return "quota_reached"
        return state

    def login(self) -> None:
        result = self.call("account/login/start", {"type": "chatgpt"})
        url = result.get("authUrl")
        address = urlsplit(url) if isinstance(url, str) else None
        if (not isinstance(result.get("loginId"), str) or address is None or address.scheme != "https"
                or address.netloc not in ("auth.openai.com", "auth0.openai.com", "chatgpt.com")):
            raise CodexError("login_failed")
        self.login_id = result["loginId"]
        self.login_deadline = time.monotonic() + 600
        if not webbrowser.open(url):
            raise CodexError("login_failed")

    def models(self) -> list[Message]:
        """The picker's models for the signed-in ChatGPT account (model/list without hidden ones), following its pages."""
        models: list[Message] = []
        cursor: str | None = None
        for _ in range(10):
            page = self.call("model/list", {"includeHidden": False, **({"cursor": cursor} if cursor else {})})
            for model in page.get("data") or []:
                if isinstance(model, dict) and not model.get("hidden"):
                    efforts = [e.get("reasoningEffort") for e in model.get("supportedReasoningEfforts") or [] if isinstance(e, dict)]
                    models.append({"id": model.get("model") or model.get("id"), "name": model.get("displayName"),
                                   "description": model.get("description"), "efforts": efforts,
                                   "defaultEffort": model.get("defaultReasoningEffort"), "isDefault": model.get("isDefault") is True})
            cursor = page.get("nextCursor")
            if not isinstance(cursor, str) or not cursor or len(models) >= 64:
                break
        return models

    def open_thread(self, kind: str) -> str:
        state = self.status()
        if state != "ready":
            raise CodexError(state)
        servers = self.call("mcpServerStatus/list", {"limit": 1})
        if servers.get("data") != [] or servers.get("nextCursor") is not None:
            raise CodexError("unsafe_configuration")
        reply = self.call("thread/start", {
            "cwd": self.directory.name, "ephemeral": True, "sandbox": "read-only", "approvalPolicy": "never",
            "modelProvider": "openai", "allowProviderModelFallback": False, "dynamicTools": codex_tools(kind),
            "environments": [], "runtimeWorkspaceRoots": [],
            "developerInstructions": instructions(kind),
        })
        if (reply.get("modelProvider") != "openai" or reply.get("sandbox", {}).get("type") != "readOnly"
                or reply.get("sandbox", {}).get("networkAccess") is not False
                or reply.get("runtimeWorkspaceRoots") != [] or reply.get("approvalPolicy") != "never"):
            raise CodexError("unsafe_configuration")
        return reply["thread"]["id"]

    def kill(self) -> None:
        """End the process without waiting. Whatever is blocked on it then fails; `close` still tidies up."""
        self.killed = True
        if self.job:
            self.job.close()
        end_process(self.child)

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        try:
            if self.job:
                self.job.close()
            else:
                try:
                    os.killpg(self.child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                except PermissionError:
                    # macOS can return EPERM when the process group has already exited, or was killed and is just exiting.
                    if not self.killed and self.child.poll() is None:
                        raise
        finally:
            self.child.kill()
            self.child.wait(timeout=2)
            self.reader.join(timeout=1)
            for pipe in (self.child.stdin, self.child.stdout):
                if pipe:
                    with suppress(OSError):  # A write that never got through is still in the buffer.
                        pipe.close()
            self.directory.cleanup()
