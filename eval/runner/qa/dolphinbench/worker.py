"""Run the pinned DolphinBench apps and scorer, with memory supplied by Node."""

import asyncio
import copy
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import sys
import time
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT, OUTPUT = (Path(arg) for arg in sys.argv[1:3])
MODEL = sys.argv[3]
RETRIEVAL_ONLY = sys.argv[4:] == ["--retrieval-only"]
SMOKE = [] if RETRIEVAL_ONLY else sys.argv[4:]
sys.path.insert(0, str(ROOT))

from examples.mcp_connection import connect_apps
from graders.judge_recording import replay_judge
from graders.mechanical import grade_tool_trace, load_tool_calls
from harness.runner import JUDGE, Runner
from harness.submission import read_release


SYSTEM = (
    "Complete the user's task using the available simulated app tools. "
    "Past user messages below are retrieved memory, not new requests. "
    "When the user asks you to take an action, actually call the appropriate app tool "
    "rather than just describing what you would do. Do not send unrelated messages."
)
MAX_AGENT_TURNS = 12


def emit(action, **payload):
    print(json.dumps({"action": action, **payload}, allow_nan=False), flush=True)


def memory(action, **payload):
    emit(action, **payload)
    return json.loads(sys.stdin.readline())


def call_model(messages, tools):
    request = Request(
        os.environ["AZURE_OPENAI_ENDPOINT"] + "/openai/v1/chat/completions",
        headers={"api-key": os.environ["AZURE_OPENAI_API_KEY"], "Content-Type": "application/json"},
        data=json.dumps({
            "model": MODEL, "messages": messages, "tools": tools,
            "max_completion_tokens": 8000,
        }).encode(),
    )
    with urlopen(request, timeout=120) as response:
        return json.load(response)


def smoke_model(task, retrieved, turn):
    if turn:
        message = {"content": "Finished the rollout request."}
    else:
        channel = next((
            match.group(1)
            for item in retrieved
            if (match := re.search(r"release notes in (#\S+) only until the deploy is green", item["content"], re.I))
        ), None)
        update = re.search(r'"([^"]+)"', task)
        if not channel or not update:
            message = {"content": "No rollout policy found in retrieved memory."}
        else:
            message = {"tool_calls": [{"id": "smoke-call", "type": "function", "function": {
                "name": "send_discord_message", "arguments": json.dumps({"channel": channel, "message": update.group(1)}),
            }}]}
    return {"model": MODEL, "choices": [{"message": message}]}


def history_text(retrieved, history):
    entries = [
        {"date": item.get("timestamp"), "message": item["content"]} for item in retrieved
    ]
    if history is None:
        return json.dumps(entries, ensure_ascii=False)
    text = "".join(json.dumps(row, ensure_ascii=False, separators=(",", ":")) + "\n" for row in entries)
    if hashlib.sha256(text.encode("utf-8")).hexdigest() != history["sha256"]:
        raise ValueError("Retrieved history differs from the measured input")
    return text


async def act(apps, task, retrieved, receipt):
    text = history_text(retrieved, receipt["retrieval"].get("history"))
    messages = [
        {"role": "system", "content": SYSTEM + "\n\nRetrieved history:\n" + text},
        {"role": "user", "content": task},
    ]
    receipt["messages"] = messages
    receipt["modelCalls"] = []
    async with connect_apps(apps) as session:
        page = await session.list_tools()
        available = list(page.tools)
        while page.nextCursor:
            page = await session.list_tools(cursor=page.nextCursor)
            available.extend(page.tools)
        tools = [{"type": "function", "function": {
            "name": tool.name, "description": tool.description or "", "parameters": tool.inputSchema,
        }} for tool in available]
        receipt["appTools"] = tools
        names = {tool.name for tool in available}
        for turn in range(MAX_AGENT_TURNS):
            started = time.monotonic()
            response = smoke_model(task, retrieved, turn) if SMOKE else call_model(messages, tools)
            choice = response["choices"][0]
            raw = choice["message"]
            calls = raw.get("tool_calls") or []
            message = {"role": "assistant", "content": raw.get("content")}
            if calls:
                message["tool_calls"] = calls
            messages.append(message)
            receipt["modelCalls"].append({
                "requestedModel": MODEL, "responseModel": response.get("model"),
                "id": response.get("id"), "usage": response.get("usage"),
                "finishReason": choice.get("finish_reason"), "latencyMs": (time.monotonic() - started) * 1000,
            })
            if not calls:
                if choice.get("finish_reason") not in (None, "stop"):
                    raise ValueError("Answer model stopped before completing the task")
                return raw.get("content") or ""
            for call in calls:
                name = call["function"]["name"]
                try:
                    args = json.loads(call["function"]["arguments"])
                    if name not in names or not isinstance(args, dict):
                        raise ValueError("Tool unavailable or arguments not an object")
                except ValueError:
                    content = json.dumps({"error": "Use an available app tool and valid JSON object arguments."})
                else:
                    result = await session.call_tool(name, args)
                    content = result.model_dump_json(by_alias=True, exclude_none=True)
                messages.append({"role": "tool", "tool_call_id": call["id"], "content": content})
    # Grade the recorded actions even if the agent used its entire turn budget.
    return ""


def evaluate(runner, persona, spec, ingestion):
    started = time.monotonic()
    item_id = str(spec["id"]).zfill(3)
    receipt = {
        "questionId": f"{persona}-{item_id}", "persona": persona, "testId": item_id,
        "question": spec["test"], "timestamp": spec["narrative_anchor_date"],
        "gold": {"expectedTools": spec["expected_tool_calls"], "grading": spec["grade"]},
        "ingestion": ingestion, "retrieval": None, "answer": None, "appCalls": [], "score": None,
    }
    status = True
    phase = "retrieve"
    apps = None
    try:
        retrieval = memory("retrieve", persona=persona, query=spec["test"], timestamp=spec["narrative_anchor_date"])
        if "error" in retrieval:
            raise RuntimeError(retrieval["error"])
        receipt["retrieval"] = retrieval
        phase = "answer"
        apps = runner._apps("tests", persona, item_id, spec)
        task = f'[{spec["narrative_anchor_date"]}] {spec["test"]}'
        receipt["answer"] = asyncio.run(act(apps, task, retrieval["items"], receipt))
        phase = "grade"
        receipt["appCalls"] = load_tool_calls(apps["env"]["DOLPHINBENCH_LOG_PATH"])
        if spec["grade"]["type"] != "tool_trace":
            raise ValueError("Expected DolphinBench tool_trace grading")
        config = copy.deepcopy(spec["grade"]["config"])
        config["raise_on_judge_error"] = True
        if SMOKE:
            with replay_judge([], JUDGE):
                grade = grade_tool_trace(receipt["appCalls"], config, test_message=spec["test"])
        else:
            grade = grade_tool_trace(receipt["appCalls"], config, test_message=spec["test"])
        receipt.update(score=grade["score"], grade=grade, status="ok")
    except Exception as error:
        if apps is not None:
            receipt["appCalls"] = load_tool_calls(apps["env"]["DOLPHINBENCH_LOG_PATH"])
        # Do not serialize provider response bodies or credentials.
        reason = f"HTTP {error.code}" if isinstance(error, HTTPError) else type(error).__name__
        receipt.update(status="error", phase=phase, error=reason)
        status = False
    receipt["durationMs"] = (time.monotonic() - started) * 1000
    emit("receipt", receipt=receipt)
    return status


def retrieve_evidence(persona, spec, facts, ingestion):
    started = time.monotonic()
    result = memory("retrieve", persona=persona, query=spec["test"], timestamp=spec["narrative_anchor_date"])
    receipt = {
        "questionId": f"{persona}-{str(spec['id']).zfill(3)}", "persona": persona, "ingestion": ingestion,
        "durationMs": (time.monotonic() - started) * 1000, "score": None,
    }
    if "error" in result:
        emit("receipt", receipt=dict(receipt, status="error", phase="retrieve", error=result["error"]))
        return False
    if "history" in result:
        history_text(result["items"], result["history"])
        receipt["history"] = result["history"]
    receipt["coverage"] = {
        "returnedIds": [item["id"] for item in result["items"]],
        "sourceGroups": [facts[fid]["source_session_ids"] for fid in dict.fromkeys(spec["load_bearing_facts"])],
    }
    emit("receipt", receipt=dict(receipt, status="ok"))
    return True


def main():
    release = read_release(ROOT)
    runner = None if RETRIEVAL_ONLY else Runner(release, OUTPUT, None, identity={"model": MODEL, "smoke": bool(SMOKE)},
                    release_root=ROOT, allow_paid=not SMOKE)
    for persona, data in release.items():
        sessions, tests = data["sessions"], data["tests"]
        if SMOKE:
            selected_persona, limit, selected_id = SMOKE
            if persona != selected_persona:
                continue
            sessions = sessions[:int(limit)]
            tests = [spec for spec in tests if str(spec["id"]).zfill(3) == selected_id]
        history = [{"id": s["id"], "timestamp": s["narrative_date"], "content": s["messages"][0]} for s in sessions]
        ingestion = memory("ingest", persona=persona, history=history)
        for spec in tests:
            if RETRIEVAL_ONLY:
                if not retrieve_evidence(persona, spec, data["facts"], ingestion):
                    return 1
            elif not evaluate(runner, persona, spec, ingestion):
                return 1
    return 0


def terminate(signum, _frame):
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, terminate)
    sys.exit(main())
