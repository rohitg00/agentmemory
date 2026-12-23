"""Observation ingest + context rendering at a token budget.

Pattern: send hook-style observations during a coding session, then ask
agentmemory to render the most relevant context back at a fixed token budget.

Prerequisites:
    pip install iii-sdk==0.25.1
    npx -y @agentmemory/agentmemory@latest

Run:
    python examples/python/observe_and_recall.py
"""

from datetime import datetime, timezone
import os
from iii import InitOptions, register_worker


SESSION_ID = "py-example-session-001"
PROJECT = "demo"


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def main() -> None:
    iii = register_worker(
        os.environ.get("AGENTMEMORY_III_URL", "ws://127.0.0.1:49134"),
        InitOptions(namespace=os.environ.get("AGENTMEMORY_III_NAMESPACE", "agentmemory-3111")),
    )
    try:
        observations = [
            ("prompt_submit", {"prompt": "refactor auth middleware to use HMAC"}),
            ("pre_tool_use", {"tool_name": "Bash", "tool_input": {"command": "cargo test"}}),
            ("post_tool_use", {"tool_name": "Bash", "tool_output": "All tests passed"}),
        ]

        for hook_type, data in observations:
            iii.trigger(
                {
                    "function_id": "mem::observe",
                    "payload": {
                        "hookType": hook_type,
                        "sessionId": SESSION_ID,
                        "project": PROJECT,
                        "cwd": "/home/user/service",
                        "timestamp": now_iso(),
                        "data": data,
                    },
                }
            )

        context = iii.trigger(
            {
                "function_id": "mem::context",
                "payload": {
                    # Context includes earlier sessions and excludes the caller.
                    "sessionId": "py-example-session-002",
                    "project": PROJECT,
                    "budget": 2000,
                },
            }
        )

        print(f"Rendered context ({context['tokens']} tokens):\n")
        print(context["context"])
    finally:
        iii.shutdown()


if __name__ == "__main__":
    main()
