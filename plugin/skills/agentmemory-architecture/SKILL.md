---
name: agentmemory-architecture
description: Explain where a piece of project history lives and why another agent might not see it.
disable-model-invocation: true
---

Trace the user's specific example from the writer to the reader. Identify
which kind of record was produced before choosing a lookup.

- An observation describes an event in a session. A generated summary can
  omit details. Start with the session and look for the original event.
- A saved memory holds a fact or decision. A lesson holds a reusable rule.
  Look up a lesson separately when checking a correction.
- A workspace batch preserves attributed messages in a private or team scope.
  The reader needs access to that same scope.

Draw the shortest path in words. Mark the first unverified step. A separate
local fallback can acknowledge a save the server never received. This skills
package itself stores nothing. Use the evidence the user supplies and avoid
inferring which services are running.
