"""Scripted stdio peer for Codex adapter tests. Run only as a subprocess."""
import json
import sys


def emit(**frame: object) -> None:
    print(json.dumps(frame), flush=True)


def main(scenario: str) -> None:
    signed_in = scenario != "login"
    turn = 0
    for line in sys.stdin:
        msg = json.loads(line)
        method, params = msg.get("method"), msg.get("params", {})
        if method == "initialized":
            continue
        if method is None:
            if msg["id"] == "bad":
                result = msg["result"]
                assert result["success"] is False and result["contentItems"][0]["text"].startswith("unknown_tool")
            if msg["id"] == "read" and scenario == "database":
                emit(id="query", method="item/tool/call", params={"threadId": "thread", "turnId": "turn1",
                     "callId": "query", "tool": "run_query", "arguments": {"sql": "SELECT 1"}})
            elif msg["id"] == "query" or (msg["id"] == "read" and json.loads(msg["result"]["contentItems"][0]["text"]) == {"sql": "select 1"}):
                emit(id="edit", method="item/tool/call", params={"threadId": "thread", "turnId": "turn1",
                     "callId": "two", "tool": "propose_sql_edit", "arguments": {"summary": "Uppercase", "replacement": "SELECT 1;"}})
            elif msg["id"] == "edit":
                emit(method="item/agentMessage/delta", params={"threadId": "thread", "turnId": "turn1", "delta": "Reviewed."})
                emit(method="turn/completed", params={"threadId": "thread", "turn": {"id": "turn1", "status": "completed"}})
            continue
        result = {}
        if method == "config/read":
            features = {arg.split(".")[1].split("=")[0]: False for arg in sys.argv if arg.startswith("features.")}
            result = {"config": {"features": features, "model_provider": "openai", "web_search": "disabled",
                                 "forced_login_method": "chatgpt", "sandbox_mode": "read-only", "mcp_servers": {}}}
        elif method == "account/read":
            kind = "apiKey" if scenario == "api" else "chatgpt"
            result = {"requiresOpenaiAuth": True, "account": {"type": kind, "planType": "plus"} if signed_in else None}
        elif method == "account/login/start":
            assert params == {"type": "chatgpt"}
            signed_in = True
            result = {"authUrl": "https://auth.openai.com/authorize", "loginId": "login"}
        elif method == "account/rateLimits/read":
            result = {"ordinaryUsageAllowed": scenario != "quota"}
        elif method == "mcpServerStatus/list":
            result = {"data": [{}] if scenario == "external" else [], "nextCursor": None}
        elif method == "thread/start":
            assert params["environments"] == [] and params["ephemeral"] and not params["allowProviderModelFallback"]
            assert {tool["name"] for tool in params["dynamicTools"]} == {
                "read_sql_context", "propose_sql_edit", "propose_new_query", "inspect_schema", "run_query"}
            assert params["developerInstructions"].startswith("You assist with one SQL Editor")
            result = {"thread": {"id": "thread"}, "modelProvider": "openai", "approvalPolicy": "never",
                      "runtimeWorkspaceRoots": [], "sandbox": {"type": "readOnly", "networkAccess": False}}
        elif method == "turn/start":
            assert params["threadId"] == "thread" and params["environments"] == []
            # The first turn uses Codex's own model; later ones carry the composer's choice.
            assert {"model", "effort"} <= set(params) if turn else "model" not in params
            if turn:
                assert (params["model"], params["effort"]) == ("gpt-test", "high")
            turn += 1
            result = {"turn": {"id": f"turn{turn}"}}
        elif method == "model/list":
            if params.get("cursor") is None:
                result = {"data": [{"model": "gpt-test", "displayName": "GPT Test", "description": "Fast", "isDefault": True,
                                    "defaultReasoningEffort": "medium", "supportedReasoningEfforts": [
                                        {"reasoningEffort": "medium"}, {"reasoningEffort": "high"}, {"reasoningEffort": "Bad!"}]},
                                   {"model": "gpt-hidden", "displayName": "Hidden", "hidden": True}], "nextCursor": "page2"}
            else:
                assert params == {"includeHidden": False, "cursor": "page2"}
                result = {"data": [{"model": "gpt-old", "displayName": "GPT Old"}, {"model": "bad model"}], "nextCursor": None}
        elif method == "turn/interrupt":
            assert params == {"threadId": "thread", "turnId": "turn2"}
        elif method != "initialize":
            raise RuntimeError("Unexpected RPC")
        emit(id=msg["id"], result=result)
        if method == "account/login/start":
            emit(method="account/login/completed", params={"loginId": "login", "success": True})
        if method == "turn/interrupt":
            emit(method="turn/completed", params={"threadId": "thread", "turn": {"id": params["turnId"], "status": "interrupted"}})
        if method == "turn/start" and scenario == "exit":
            return
        if method == "turn/start" and scenario == "refused":
            emit(method="turn/completed", params={"threadId": "thread", "turn": {"id": "turn1", "status": "failed", "error": {
                "message": "401 Unauthorized", "codexErrorInfo": {"httpConnectionFailed": {"httpStatusCode": 401}}}}})
            continue
        if method == "turn/start" and turn == 1:
            # A refused call is answered with the reason and does not reach the editor.
            emit(id="bad", method="item/tool/call", params={"threadId": "thread", "turnId": "turn1",
                 "callId": "zero", "tool": "run_sql", "arguments": {"sql": "DROP TABLE t"}})
            emit(id="read", method="item/tool/call", params={"threadId": "thread", "turnId": "turn1",
                 "callId": "one", "tool": "read_sql_context", "arguments": {}})


if __name__ == "__main__":
    main(sys.argv[1])
