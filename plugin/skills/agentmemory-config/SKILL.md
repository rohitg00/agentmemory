---
name: agentmemory-config
description: Diagnose why two AgentMemory clients seem to use different projects or stores from redacted symptoms.
disable-model-invocation: true
---

Work from details the user has chosen to share. Ask for the client names,
the project label, the type of record and a redacted result or warning.
Never ask for credentials or inspect machine configuration.

Compare the writer and reader on four points. Check whether they use the
same service, personal or workspace access, the exact project identifier
and compatible agent filters. A fallback warning on a write can explain an
empty search on the other client.

Suggest one read-only check that distinguishes the two most likely causes.
For example, compare a known record ID in the same project on both clients.
If either client lacks an authorized connection, say what cannot be verified.
Leave settings and existing records unchanged.
