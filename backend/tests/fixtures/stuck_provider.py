"""Scripted Codex and Claude Code executable that stops answering at one point. Run only as a subprocess.

It keeps its files in TMPDIR: `stop-at` names the point, `stopped` tells that it was reached, and every process that ran
leaves an empty file named after its id. A process that stops first starts a child of its own and ignores SIGTERM.
"""
import json
import os
import signal
import subprocess
import sys
from pathlib import Path

FOLDER = Path(os.environ["TMPDIR"])


def reached(point: str) -> None:
    """Stop here for good, when this is the point."""
    if (FOLDER / "stop-at").read_text(encoding="utf-8") != point:
        return
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    child = subprocess.Popen([sys.executable, "-I", "-c", "import time; time.sleep(60)"], stdin=subprocess.DEVNULL)
    (FOLDER / str(child.pid)).touch()
    (FOLDER / "stopped").touch()
    child.wait()


def codex() -> None:
    features = {arg.split(".")[1].split("=")[0]: False for arg in sys.argv if arg.startswith("features.")}
    results = {
        "config/read": {"config": {"features": features, "model_provider": "openai", "web_search": "disabled",
                                   "forced_login_method": "chatgpt", "sandbox_mode": "read-only", "mcp_servers": {}}},
        "account/read": {"requiresOpenaiAuth": True, "account": {"type": "chatgpt", "planType": "plus"}},
        "mcpServerStatus/list": {"data": [], "nextCursor": None},
        "thread/start": {"thread": {"id": "thread"}, "modelProvider": "openai", "approvalPolicy": "never",
                         "runtimeWorkspaceRoots": [], "sandbox": {"type": "readOnly", "networkAccess": False}},
    }
    for line in sys.stdin:
        message = json.loads(line)
        if "id" in message:
            reached(message["method"])
            print(json.dumps({"id": message["id"], "result": results.get(message["method"], {})}), flush=True)


def main() -> None:
    (FOLDER / str(os.getpid())).touch()
    if "--version" in sys.argv:
        reached("version")
        print("codex-cli 0.173.0" if "CODEX_HOME" in os.environ else "2.1.334 (Claude Code)")
    elif "app-server" in sys.argv:
        codex()
    elif "login" in sys.argv:
        signal.pause()
    else:
        if "--mcp-config" not in sys.argv:
            reached("models")
        sys.stdin.read()


if __name__ == "__main__":
    main()
