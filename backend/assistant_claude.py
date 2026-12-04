"""Host the user's unmodified interactive Claude Code CLI in a per-document PTY."""
from __future__ import annotations

import codecs
import json
import os
import re
import shutil
import signal
import struct
import subprocess
import sys
import time
import tempfile
from contextlib import ExitStack
from pathlib import Path

from assistant_claude_mcp import EditorTools
from assistant_codex import profile_dir
from assistant_tools import instructions

if os.name == "nt":
    try:
        from winpty import Backend, PTY, WinptyError
    except ImportError:
        PTY = None


class ClaudeError(ValueError):
    """Public setup or lifecycle error, independent of the provider's terminal content."""


def executable() -> str:
    override = os.environ.get("ENDLESS_CLAUDE_EXECUTABLE")
    name = "claude.exe" if os.name == "nt" else "claude"
    path = Path(override) if override else Path(shutil.which(name) or Path.home() / ".local/bin" / name)
    if not path.is_absolute() or not path.is_file() or (os.name == "nt" and path.suffix.lower() != ".exe"):
        raise ClaudeError("claude_missing")
    return str(path)


def runtime() -> str:
    path = executable()
    if os.name == "nt" and PTY is None:
        raise ClaudeError("claude_pty_missing")
    result = subprocess.run([path, "--version"], capture_output=True, timeout=3,
                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), check=False)
    version = re.fullmatch(rb"(\d+)\.(\d+)\.(\d+) \(Claude Code\)", result.stdout.strip())
    if result.returncode or not version or tuple(map(int, version.groups())) < (2, 1, 334):
        raise ClaudeError("claude_incompatible")
    return path


def availability() -> str:
    try:
        runtime()
    except ClaudeError as error:
        return str(error)
    except (OSError, subprocess.SubprocessError):
        return "unavailable"
    return "ready"


class WindowsTerminal:
    def __init__(self, argv: list[str], cwd: str, env: dict[str, str]) -> None:
        from assistant_windows_job import ProcessJob
        env_block = "\0".join(f"{key}={value}" for key, value in env.items()) + "\0"
        try:
            self.pty = PTY(80, 24, backend=Backend.ConPTY)
            self.pty.spawn(argv[0], cwd=cwd, cmdline=" " + subprocess.list2cmdline(argv[1:]), env=env_block)
        except WinptyError as error:
            raise ClaudeError("claude_start_failed") from error
        try:
            self.job = ProcessJob(self.pty.pid)
        except BaseException:
            if self.pty.isalive():
                os.kill(self.pty.pid, signal.SIGTERM)
            raise

    def read(self) -> str:
        if not self.pty.isalive():
            raise ClaudeError("claude_exited")
        try:
            return self.pty.read(blocking=False)
        except WinptyError as error:
            raise ClaudeError("claude_exited") from error

    def write(self, text: str) -> None:
        try:
            self.pty.write(text)
        except WinptyError as error:
            raise ClaudeError("claude_exited") from error

    def resize(self, cols: int, rows: int) -> None:
        try:
            self.pty.set_size(cols, rows)
        except WinptyError as error:
            raise ClaudeError("claude_exited") from error

    def close(self) -> None:
        # Closing the job kills the tree, but asynchronously: wait until Claude has exited, so no agent process
        # outlives its session and its working directory can be removed.
        self.job.close()
        deadline = time.monotonic() + 3
        while self.pty.isalive() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.pty.cancel_io()


class UnixTerminal:
    def __init__(self, argv: list[str], cwd: str, env: dict[str, str]) -> None:
        import pty
        self.fd, slave = pty.openpty()
        self.decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        # Acquire a controlling terminal in the child, without running preexec_fn in a threaded helper.
        attach = "import fcntl,os,sys,termios;fcntl.ioctl(0,termios.TIOCSCTTY,0);os.execv(sys.argv[1],sys.argv[1:])"
        try:
            self.resize(80, 24)
            os.set_blocking(self.fd, False)
            self.child = subprocess.Popen([sys.executable, "-I", "-c", attach, *argv], cwd=cwd, env=env,
                                          stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
        except BaseException:
            os.close(self.fd)
            raise
        finally:
            os.close(slave)

    def read(self) -> str:
        if self.child.poll() is not None:
            raise ClaudeError("claude_exited")
        try:
            data = os.read(self.fd, 8192)
        except BlockingIOError:
            return ""
        if not data:
            raise ClaudeError("claude_exited")
        return self.decoder.decode(data)

    def write(self, text: str) -> None:
        import select
        data = text.encode("utf-8")
        while data:
            if not select.select([], [self.fd], [], 0.25)[1]:
                raise ClaudeError("claude_input_busy")
            data = data[os.write(self.fd, data):]

    def resize(self, cols: int, rows: int) -> None:
        import fcntl
        import termios
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    def close(self) -> None:
        try:
            os.killpg(self.child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        finally:
            os.close(self.fd)
            self.child.wait(timeout=2)


def workspace(private: Path) -> Path:
    """Claude's working directory: a stable, empty folder of the Endless Editor profile, so Claude Code asks to trust it
    once rather than for every terminal. Anything placed there (a CLAUDE.md, say) would become context Claude reads, so a
    non-empty folder is not used; the session then works in a fresh private folder instead."""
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


class ClaudeTerminal:
    def __init__(self, kind: str) -> None:
        binary = runtime()
        with ExitStack() as stack:
            directory = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="endless-claude-")))
            cwd = workspace(directory)
            self.tools = EditorTools(kind)
            stack.callback(self.tools.close)
            config = directory / "editor-mcp.json"
            config.write_text(json.dumps(self.tools.config), encoding="utf-8")
            args = [binary, "--restricted", "--tools", "", "--strict-mcp-config", "--mcp-config", str(config),
                    "--append-system-prompt", instructions(kind) + " Use only the endless_editor MCP tools."]
            env = {**os.environ, "ENABLE_CLAUDEAI_MCP_SERVERS": "false", "TERM": "xterm-256color"}
            self.terminal = (WindowsTerminal if os.name == "nt" else UnixTerminal)(args, str(cwd), env)
            stack.callback(self.terminal.close)
            self.resources = stack.pop_all()
        self.buffer = ""

    def output(self) -> str:
        if not self.buffer:
            self.buffer = self.terminal.read()
        result, self.buffer = self.buffer[:4096], self.buffer[4096:]
        return result

    def close(self) -> None:
        self.resources.close()
