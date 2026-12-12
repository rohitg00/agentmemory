# /// script
# requires-python = ">=3.12"
# dependencies = ["iii-sdk==0.25.1"]
# ///
"""Record a decision and its next step as one searchable AgentMemory note."""

import os
import signal
from threading import Event

from iii import InitOptions, register_worker


def main() -> None:
    worker = register_worker(
        os.environ["AGENTMEMORY_III_URL"],
        InitOptions(
            worker_name="handoff-record",
            namespace=os.environ["AGENTMEMORY_III_NAMESPACE"],
            enable_metrics_reporting=False,
        ),
    )

    async def record(data: dict) -> dict:
        fields = ("project", "decision", "next")
        if not isinstance(data, dict) or not all(
            isinstance(data.get(key), str) and data[key].strip() for key in fields
        ):
            return {"error": "project, decision and next are required"}
        project, decision, next_step = (data[key].strip() for key in fields)
        if len(decision.splitlines()) != 1:
            return {"error": "decision must fit on one line"}

        result = await worker.trigger_async({
            "function_id": "mem::remember",
            "payload": {
                "project": project,
                "agentId": "handoff-demo",
                "type": "workflow",
                "content": f"{decision}\nNext step: {next_step}",
            },
        })
        if not result["success"]:
            return {"error": result["error"]}
        return {"id": result["memory"]["id"]}

    done = Event()
    signal.signal(signal.SIGINT, lambda *_: done.set())
    signal.signal(signal.SIGTERM, lambda *_: done.set())
    try:
        worker.register_function("example::handoff::record", record)
        done.wait()
    finally:
        worker.shutdown()


if __name__ == "__main__":
    main()
