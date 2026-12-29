"""Run the user's unmodified Claude Code CLI as a chat: its stream-json print mode, one process per conversation."""
from __future__ import annotations

import json
import os
import queue
import re
import shutil
import signal
import subprocess
import tempfile
import threading
from contextlib import ExitStack, suppress
from pathlib import Path
from typing import Any

from assistant_claude_mcp import EditorTools
from assistant_codex import Launch, end_process, launch_unowned, profile_dir, run
from assistant_tools import instructions, tools_for

Message = dict[str, Any]
SERVER = "endless_editor"
PREFIX = f"mcp__{SERVER}__"
MAX_LINE = 4 * 1024 * 1024
FLAGS = getattr(subprocess, "CREATE_NO_WINDOW", 0)
# Claude Code's own error kinds on an assistant message, as the editor explains them.
FAILURES = {"authentication_failed": "claude_signed_out", "oauth_org_not_allowed": "claude_signed_out",
            "billing_error": "claude_billing", "rate_limit": "quota_reached", "overloaded": "claude_overloaded",
            "model_not_found": "bad_model"}


class ClaudeError(ValueError):
    """Public setup or lifecycle error, independent of the provider's own output."""


def executable() -> str:
    override = os.environ.get("ENDLESS_CLAUDE_EXECUTABLE")
    name = "claude.exe" if os.name == "nt" else "claude"
    path = Path(override) if override else Path(shutil.which(name) or Path.home() / ".local/bin" / name)
    if not path.is_absolute() or not path.is_file() or (os.name == "nt" and path.suffix.lower() != ".exe"):
        raise ClaudeError("claude_missing")
    return str(path)


def runtime(launch: Launch = launch_unowned) -> str:
    path = executable()
    result = run(launch, [path, "--version"], 3, creationflags=FLAGS, env=environment())
    version = re.fullmatch(rb"(\d+)\.(\d+)\.(\d+) \(Claude Code\)", result.stdout.strip())
    if result.returncode or not version or tuple(map(int, version.groups())) < (2, 1, 334):
        raise ClaudeError("claude_incompatible")
    return path


def command(launch: Launch = launch_unowned) -> list[str]:
    """The argv prefix that starts Claude Code; tests replace it with a scripted peer."""
    return [runtime(launch)]


def signed_in(binary: str, launch: Launch = launch_unowned) -> bool:
    """Whether Claude Code has an account signed in, from its own status command. Only the flag is read."""
    result = run(launch, [binary, "auth", "status", "--json"], 10, creationflags=FLAGS, env=environment())
    try:
        return json.loads(result.stdout.decode("utf-8")).get("loggedIn") is True
    except (UnicodeDecodeError, ValueError, RecursionError, AttributeError):
        return False


def availability(launch: Launch = launch_unowned) -> str:
    try:
        binary = runtime(launch)
        return "ready" if signed_in(binary, launch) else "claude_signed_out"
    except ClaudeError as error:
        return str(error)
    except (OSError, subprocess.SubprocessError):
        return "unavailable"


def sign_in(launch: Launch = launch_unowned) -> subprocess.Popen[bytes]:
    """Claude Code's own sign-in: it opens the browser and stores the login itself; the editor never sees credentials."""
    return launch([runtime(launch), "auth", "login", "--claudeai"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                  stderr=subprocess.DEVNULL, env=environment(), creationflags=FLAGS)


def workspace(private: Path) -> Path:
    """Claude's working directory: a stable, empty folder of the Endless Editor profile. Anything placed there (a
    CLAUDE.md, say) would become context Claude reads, so a non-empty folder is not used; the conversation then works
    in a fresh private folder instead."""
    stable = profile_dir().parent / "claude" / "workspace"
    try:
        stable.mkdir(mode=0o700, parents=True, exist_ok=True)
        if not any(stable.iterdir()):
            return stable
    except OSError:
        pass
    fresh = private / "workspace"
    fresh.mkdir()
    return fresh


def environment() -> dict[str, str]:
    """Claude Code's environment: the user's, without the database passwords the backend may be given there."""
    inherited = {name: value for name, value in os.environ.items() if not name.upper().startswith("SQLSTUDIO_PASSWORD_")}
    return {**inherited, "ENABLE_CLAUDEAI_MCP_SERVERS": "false"}


def models(launch: Launch = launch_unowned) -> list[dict[str, object]]:
    """The models Claude Code offers the signed-in account, from its own initialize control request. Nothing is sent
    to a model: the CLI starts in its stream-json mode, answers initialize, and exits at the end of its input."""
    argv = command(launch)
    request = json.dumps({"type": "control_request", "request_id": "models", "request": {"subtype": "initialize"}}) + "\n"
    with tempfile.TemporaryDirectory(prefix="endless-claude-models-") as directory:
        args = [*argv, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
                "--restricted", "--tools", "", "--strict-mcp-config"]
        result = run(launch, args, 30, stdin=request.encode(), cwd=workspace(Path(directory)), env=environment(), creationflags=FLAGS)
    for line in result.stdout.splitlines():
        try:
            message = json.loads(line.decode("utf-8"))
        except (UnicodeDecodeError, ValueError, RecursionError):
            continue
        response = message.get("response") if isinstance(message, dict) and message.get("type") == "control_response" else None
        if not isinstance(response, dict) or response.get("request_id") != "models" or response.get("subtype") != "success":
            continue
        listed = (response.get("response") or {}).get("models")
        if isinstance(listed, list):
            return [{"id": item.get("value"), "name": item.get("displayName"), "description": item.get("description"),
                     "efforts": item.get("supportedEffortLevels") if item.get("supportsEffort") else [],
                     "isDefault": item.get("value") == "default"} for item in listed if isinstance(item, dict)]
    raise ClaudeError("claude_models_unavailable")


class ClaudeChat:
    """One conversation with Claude Code in stream-json mode. It has no built-in tools, loads none of the user's
    settings, hooks or MCP servers, keeps no session on disk, and may call only this target's editor tools, which a
    session-scoped loopback MCP endpoint serves. The process lives as long as the conversation, so it keeps the history."""

    killed = False

    def __init__(self, kind: str, model: str | None = None, effort: str | None = None, launch: Launch = launch_unowned) -> None:
        argv = command(launch)
        self.allowed = {PREFIX + tool.name for tool in tools_for(kind)}
        self.model, self.effort = model, effort
        self.closed = False
        self.job = None
        with ExitStack() as stack:
            directory = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="endless-claude-")))
            cwd = workspace(directory)
            self.tools = EditorTools(kind)
            stack.callback(self.tools.close)
            config = directory / "editor-mcp.json"
            config.write_text(json.dumps(self.tools.config), encoding="utf-8")
            args = [*argv, "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
                    "--include-partial-messages", "--restricted", "--tools", "", "--strict-mcp-config", "--mcp-config", str(config),
                    "--allowedTools", ",".join(sorted(self.allowed)), "--permission-mode", "dontAsk", "--setting-sources", "",
                    "--settings", json.dumps({"disableAllHooks": True}), "--no-session-persistence", "--max-turns", "40",
                    "--append-system-prompt", instructions(kind) + f" Use only the {SERVER} MCP tools.",
                    *(["--model", model] if model else []), *(["--effort", effort] if effort else [])]
            # Keep editor calls in the foreground until our endpoint returns the review outcome.
            # The deadline itself is the server's `timeout` in the MCP configuration, not the user's setting.
            env = {**environment(), "CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS": "0"}
            env.pop("MCP_TOOL_TIMEOUT", None)
            self.child = launch(args, cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, start_new_session=os.name != "nt", creationflags=FLAGS)
            stack.callback(self._end)
            if os.name == "nt":
                from assistant_windows_job import ProcessJob
                self.job = ProcessJob(self.child.pid)
            self.inbox: queue.Queue[Message | None] = queue.Queue(4096)
            self.reader = threading.Thread(target=self._read, name="claude-stdio", daemon=True)
            self.reader.start()
            self.resources = stack.pop_all()

    def _read(self) -> None:
        stream = self.child.stdout
        assert stream is not None
        try:
            while line := stream.readline(MAX_LINE + 1):
                if len(line) > MAX_LINE or not line.endswith(b"\n"):
                    break
                message = json.loads(line)
                if isinstance(message, dict) and message.get("type") in ("system", "stream_event", "assistant", "result"):
                    self.inbox.put(message, timeout=30)
        except (ValueError, RecursionError, OSError, queue.Full):
            pass  # The consumer sees a closed transport, never raw provider output.
        finally:
            try:
                self.inbox.put_nowait(None)
            except queue.Full:
                pass

    def next(self) -> Message | None:
        """The next message from Claude Code, or None when none is waiting."""
        try:
            message = self.inbox.get_nowait()
        except queue.Empty:
            return None
        if message is None:
            self.inbox.put_nowait(None)
            raise ClaudeError("claude_exited")
        return message

    def _write(self, message: Message) -> None:
        stdin = self.child.stdin
        assert stdin is not None
        try:
            stdin.write(json.dumps(message, separators=(",", ":")).encode() + b"\n")
            stdin.flush()
        except (OSError, ValueError) as error:
            raise ClaudeError("claude_exited") from error

    def _control(self, request: Message) -> None:
        self._write({"type": "control_request", "request_id": os.urandom(8).hex(), "request": request})

    def send(self, text: str, model: str | None, effort: str | None) -> None:
        """One user message; the composer's model and effort apply from it on."""
        if model and model != self.model:
            self._control({"subtype": "set_model", "model": model})
            self.model = model
        if effort and effort != self.effort:
            self._control({"subtype": "apply_flag_settings", "settings": {"effortLevel": effort}})
            self.effort = effort
        self._write({"type": "user", "message": {"role": "user", "content": text}, "parent_tool_use_id": None})

    def interrupt(self) -> None:
        self._control({"subtype": "interrupt"})

    def kill(self) -> None:
        """End the process without waiting. Whatever is blocked on it then fails; `close` still tidies up."""
        self.killed = True
        if self.job:
            self.job.close()
        end_process(self.child)

    def _end(self) -> None:
        if self.job:
            self.job.close()
        elif os.name != "nt":
            try:
                os.killpg(self.child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            except PermissionError:
                # macOS can return EPERM when the process group has already exited, or was killed and is just exiting.
                if not self.killed and self.child.poll() is None:
                    raise
        self.child.kill()
        self.child.wait(timeout=3)
        if hasattr(self, "reader"):
            self.reader.join(timeout=2)
        for pipe in (self.child.stdin, self.child.stdout):
            if pipe:
                with suppress(OSError):  # A write that never got through is still in the buffer.
                    pipe.close()

    def close(self) -> None:
        if self.closed:
            return
        self.closed = True
        self.resources.close()
