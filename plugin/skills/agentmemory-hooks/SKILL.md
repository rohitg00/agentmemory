---
name: agentmemory-hooks
description: Explain missing session activity and distinguish automatic capture from an explicit save.
disable-model-invocation: true
---

This directory edition has no hooks. Invoking a skill does not start
background capture. Establish whether the user is asking about this edition
or an independent integration they already use.

For an independent integration, ask for a redacted timeline of one event.
Separate what happened in the client, whether a capture was acknowledged,
whether the session shows an observation and whether the search found it.
A missing summary alone says little about the original event. A successful
manual save tests a different path from capture.

Report the earliest gap and one way the user can check it in their existing
viewer. Keep this diagnostic read-only. Never install, enable or run hooks.
