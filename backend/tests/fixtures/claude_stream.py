"""Scripted Claude Code peer in stream-json print mode, for the Claude chat tests. Run only as a subprocess.

It logs its argv and every control request to the file named by CLAUDE_FIXTURE_LOG. A user message chooses the scenario:
"read" calls the editor's read and proposal tools over the session's MCP endpoint, "fail" ends with a rate limit,
"wait" waits for an interrupt, and "shell" tries a tool the editor does not allow.
"""
import http.client
import json
import os
import sys

SESSION = {"session_id": "s", "parent_tool_use_id": None}


def emit(message: dict) -> None:
    print(json.dumps({**message, **SESSION}), flush=True)


def log(entry: object) -> None:
    with open(os.environ["CLAUDE_FIXTURE_LOG"], "a", encoding="utf-8") as file:
        file.write(json.dumps(entry) + "\n")


def text(value: str) -> None:
    emit({"type": "stream_event", "event": {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}})
    emit({"type": "stream_event", "event": {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": value}}})
    emit({"type": "assistant", "message": {"id": "m", "content": [{"type": "text", "text": value}]}})


def call(config: dict, name: str, arguments: dict) -> dict:
    server = config["mcpServers"]["endless_editor"]
    address = server["url"].removeprefix("http://").removesuffix("/mcp")
    connection = http.client.HTTPConnection(address, timeout=30)
    try:
        body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments}})
        connection.request("POST", "/mcp", body, {"Authorization": server["headers"]["Authorization"], "Content-Type": "application/json"})
        return json.loads(connection.getresponse().read())["result"]
    finally:
        connection.close()


def main() -> None:
    log(sys.argv[1:])
    config = json.loads(open(sys.argv[sys.argv.index("--mcp-config") + 1], encoding="utf-8").read())
    allowed = sys.argv[sys.argv.index("--allowedTools") + 1].split(",")
    initialized = False
    for line in sys.stdin:
        message = json.loads(line)
        if message["type"] == "control_request":
            log(message["request"])
            emit({"type": "control_response", "response": {"subtype": "success", "request_id": message["request_id"]}})
            if message["request"]["subtype"] == "interrupt":
                emit({"type": "result", "subtype": "error_during_execution", "is_error": True})
            continue
        if not initialized:
            initialized = True
            emit({"type": "system", "subtype": "init", "apiKeySource": "none", "tools": allowed,
                  "mcp_servers": [{"name": "endless_editor", "status": "connected"}]})
        prompt = message["message"]["content"]
        log({"prompt": prompt})
        if prompt == "read":
            text("Reading.")
            read = call(config, "read_model", {})
            log({"read": read})
            proposal = call(config, "propose_model_changes", {"summary": "Rename", "operations": [
                {"op": "rename_table", "table": "t1", "name": "products"}]})
            log({"proposal": proposal})
            text("Done.")
            emit({"type": "result", "subtype": "success", "is_error": False})
        elif prompt == "fail":
            emit({"type": "assistant", "message": {"id": "e", "content": [{"type": "text", "text": "Rate limited"}]}, "error": "rate_limit"})
            emit({"type": "result", "subtype": "success", "is_error": True})
        elif prompt == "wait":
            text("Thinking")
        elif prompt == "shell":
            emit({"type": "assistant", "message": {"id": "b", "content": [{"type": "tool_use", "name": "Bash", "input": {}}]}})


if __name__ == "__main__":
    main()
