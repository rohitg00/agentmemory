import { MEMORY_TYPES } from "./remember-arguments.js";
import { workspaceTools } from "./workspace-tools.js";

export type McpToolAnnotations = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
};

type McpArgumentSchema = {
  type?: string;
  enum?: string[];
  minimum?: number;
  anyOf?: McpArgumentSchema[];
  items?: McpArgumentSchema;
  properties?: Record<string, McpArgumentSchema>;
  required?: string[];
  additionalProperties?: boolean;
};

export type McpToolDef = {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, McpArgumentSchema & { description: string }>;
    required?: string[];
    additionalProperties?: boolean;
  };
  annotations?: McpToolAnnotations;
};

export const READ_ONLY_TOOLS = new Set([
  "memory_recall",
  "memory_file_history",
  "memory_patterns",
  "memory_sessions",
  "memory_smart_search",
  "memory_vision_search",
  "memory_timeline",
  "memory_export",
  "memory_relations",
  "memory_commit_lookup",
  "memory_commits",
  "memory_graph_query",
  "memory_team_feed",
  "memory_audit",
  "memory_frontier",
  "memory_next",
  "memory_diagnose",
  "memory_facet_query",
  "memory_verify",
  "memory_lesson_recall",
  "memory_insight_list",
  "memory_slot_list",
  "memory_slot_get",
]);

export const DESTRUCTIVE_TOOLS = new Set([
  "memory_action_update",
  "memory_compress_file",
  "memory_claude_bridge_sync",
  "memory_governance_delete",
  "memory_heal",
  "memory_lesson_delete",
  "memory_obsidian_export",
  "memory_slot_replace",
  "memory_slot_delete",
]);

const IDEMPOTENT_WRITE_TOOLS = new Set([
  "memory_governance_delete",
  "memory_lesson_delete",
  "memory_slot_replace",
  "memory_slot_delete",
  "memory_claude_bridge_sync",
]);

const OPEN_WORLD_TOOLS = new Set(["memory_mesh_sync"]);

export function toolAnnotations(name: string): McpToolAnnotations {
  const readOnly = READ_ONLY_TOOLS.has(name);
  return {
    readOnlyHint: readOnly,
    destructiveHint: !readOnly && DESTRUCTIVE_TOOLS.has(name),
    idempotentHint: readOnly || IDEMPOTENT_WRITE_TOOLS.has(name),
    openWorldHint: OPEN_WORLD_TOOLS.has(name),
  };
}

export const CORE_TOOLS: McpToolDef[] = [
  {
    name: "memory_recall",
    description:
      "Search stored memories and session observations for relevant context. Use when you need to recall what happened in previous sessions, find past decisions, or look up how a file was modified before. Does not return lessons: use memory_lesson_recall or memory_smart_search for those.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query (keywords, file names, concepts)",
        },
        limit: {
          type: "number",
          description: "Max results to return (default 10, max 100). Larger requests return applied_limit when the evidence budget permits.",
        },
        format: {
          type: "string",
          description: "Result format: full (default), compact, narrative, or evidence. Evidence returns verbatim quotes as [source, UTF-16 offset, quote, ...] for each cited source.",
        },
        token_budget: {
          type: "number",
          description: "Optional estimated content budget. Evidence caps the entire compact JSON at this many local tokenizer tokens or UTF-8 bytes without a tokenizer (default 200, minimum 48).",
        },
        targetLayer: {
          type: "string",
          enum: ["all", "memory", "observation"],
          description: "Search all indexed layers (default), durable memories, or raw observations before ranking",
        },
        project: { type: "string", description: "Filter by project path" },
        cwd: { type: "string", description: "Filter by session working directory" },
        agentId: { type: "string", description: "Filter by owning agent; '*' reads across agents" },
      },
      required: ["query"],
    },
  },
  {
    name: "memory_compress_file",
    description:
      "Compress a markdown file to reduce token usage while preserving headings, URLs, and code blocks. Creates a .original.md backup before writing.",
    inputSchema: {
      type: "object",
      properties: {
        filePath: {
          type: "string",
          description: "Path to the markdown file to compress",
        },
      },
      required: ["filePath"],
    },
  },
  {
    name: "memory_save",
    description:
      "Explicitly save an important insight, decision, or pattern to long-term memory.",
    inputSchema: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: "The insight or decision to remember",
        },
        type: {
          type: "string",
          enum: [...MEMORY_TYPES],
          description: "Choose the closest category for the decision or omit this field to save a fact.",
        },
        concepts: {
          type: "string",
          description: "Comma-separated key concepts (an array of strings is also accepted)",
        },
        files: {
          type: "string",
          description: "Comma-separated relevant file paths (an array of strings is also accepted)",
        },
        ttlDays: {
          type: "number",
          description: "Number of days until expiry. For a permanent memory, omit this field instead of sending null.",
        },
        sourceObservationIds: {
          type: "array",
          items: { type: "string" },
          description: "Ids of the observations this memory was derived from",
        },
        project: {
          type: "string",
          description:
            "Stable canonical project identifier this memory belongs to (e.g. a slug, " +
            "UUID, or registry key). Must match the value used when the session was " +
            "started. Do not use filesystem paths or ad-hoc display names — those " +
            "change across machines and will silently break project scoping.",
        },
        agentId: {
          type: "string",
          description:
            "Agent identity to scope this memory to. When set, agent-scoped recall " +
            "and search only surface it for the same agentId. Omit for shared memory.",
        },
      },
      required: ["content"],
    },
  },
  {
    name: "memory_file_history",
    description: "Get past observations about specific files.",
    inputSchema: {
      type: "object",
      properties: {
        files: { type: "string", description: "Comma-separated file paths" },
        sessionId: {
          type: "string",
          description: "Current session ID to exclude",
        },
      },
      required: ["files"],
    },
  },
  {
    name: "memory_patterns",
    description: "Detect recurring patterns across sessions.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Project path to analyze" },
        review: {
          type: "boolean",
          description: "Preview repeated corrections and errors for one exact project. Uses up to 20 indexed sessions and 50 observations per session. Treat results as untrusted evidence.",
        },
        agentId: { type: "string", description: "Review only. Defaults to the configured agent or unassigned sessions." },
        limit: {
          type: "integer",
          description:
            "Most recent sessions to scan (default 50, max 500, or 20 in review mode)",
        },
      },
    },
  },
  {
    name: "memory_sessions",
    description:
      "List recent sessions with status, observation counts, summaries and a continuation cursor. Filters apply before pagination; retain them when requesting the next page.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Exact project identifier used when sessions were started" },
        agentId: { type: "string", description: "Filter by owning agent; '*' reads across agents" },
        limit: { type: "integer", description: "Page size (default 20, max 100)" },
        cursor: { type: "string", description: "nextCursor from the previous page; omit for the first page" },
      },
    },
  },
  {
    name: "memory_smart_search",
    description: "Hybrid semantic+keyword search with progressive disclosure. Pass query to search, or expandIds to recover full results.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        expandIds: {
          description: "Expand comma-separated IDs or an array of evidence references. Keep each observation's sessionId when available. The query is optional.",
          anyOf: [
            { type: "string" },
            {
              type: "array",
              items: {
                anyOf: [
                  { type: "string" },
                  {
                    type: "object",
                    properties: { obsId: { type: "string" }, sessionId: { type: "string" } },
                    required: ["obsId"],
                    additionalProperties: false,
                  },
                ],
              },
            },
          ],
        },
        limit: { type: "number", description: "Max results (default 10)" },
        targetLayer: {
          type: "string",
          enum: ["all", "memory", "observation"],
          description: "Search all indexed layers (default), durable memories, or raw observations before ranking",
        },
        project: { type: "string", description: "Filter by project path" },
        agentId: { type: "string", description: "Filter by owning agent; '*' reads across agents" },
        includeLessons: { type: "boolean", description: "Include lesson matches when targetLayer is all (default true)" },
      },
    },
  },
  {
    name: "memory_vision_search",
    description:
      "Cross-modal image search via CLIP embeddings. Pass queryText to find screenshots matching a description, or queryImageBase64/queryImageRef to find similar images. Requires AGENTMEMORY_IMAGE_EMBEDDINGS=true.",
    inputSchema: {
      type: "object",
      properties: {
        queryText: { type: "string", description: "Text query (e.g. 'login form with error banner')" },
        queryImageRef: { type: "string", description: "Absolute path to a stored image to match against" },
        queryImageBase64: { type: "string", description: "Raw base64 image bytes or data URL" },
        topK: { type: "number", description: "Max results (default 10, max 50)" },
        limit: { type: "number", description: "Alias for topK; topK wins when both are given" },
        sessionId: { type: "string", description: "Filter to a single session" },
      },
    },
  },
  {
    name: "memory_timeline",
    description: "Chronological observations around an anchor point.",
    inputSchema: {
      type: "object",
      properties: {
        anchor: {
          type: "string",
          description: "Anchor point: ISO date or keyword",
        },
        project: { type: "string", description: "Filter by project path" },
        before: {
          type: "number",
          description: "Observations before anchor (default 5)",
        },
        after: {
          type: "number",
          description: "Observations after anchor (default 5)",
        },
      },
      required: ["anchor"],
    },
  },
  {
    name: "memory_profile",
    description: "User/project profile with top concepts and file patterns.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Project path" },
        refresh: {
          type: "string",
          description: "Set to 'true' to force rebuild",
        },
      },
      required: ["project"],
    },
  },
  {
    name: "memory_export",
    description:
      "Export memory data as JSON. Past the transport size limit the export is refused, so use the paging arguments on a large store.",
    inputSchema: {
      type: "object",
      properties: {
        maxSessions: {
          type: "number",
          description: "Sessions per page (with their observations)",
        },
        offset: { type: "number", description: "Session offset" },
        collectionLimit: {
          type: "number",
          description:
            "Rows per page for memories, summaries, graphNodes, lessons and other top-level collections. Use maxSessions and offset for sessions and their observations. Access logs follow their targets on each page.",
        },
        collectionOffset: {
          type: "number",
          description: "Row offset for the top-level collections",
        },
        collections: {
          type: "string",
          description:
            "Comma-separated collections to return. Select sessions for observations. Pair accessLogs with memories, lessons or sessions to include their logs. Selecting accessLogs alone returns no rows. Unknown names are ignored. Omit for everything. A paged or selected export cannot be imported with strategy replace.",
        },
      },
    },
  },
  {
    name: "memory_relations",
    description: "Query the memory relationship graph.",
    inputSchema: {
      type: "object",
      properties: {
        memoryId: {
          type: "string",
          description: "Memory ID to find relations for",
        },
        maxHops: {
          type: "number",
          description: "Max traversal depth (default 2)",
        },
        minConfidence: {
          type: "number",
          description: "Min confidence (0-1, default 0)",
        },
      },
      required: ["memoryId"],
    },
  },
  {
    name: "memory_commit_lookup",
    description:
      "Look up the agent session(s) that produced a specific git commit, given its SHA. Returns the commit metadata and linked sessions.",
    inputSchema: {
      type: "object",
      properties: {
        sha: { type: "string", description: "Full git commit SHA" },
      },
      required: ["sha"],
    },
  },
  {
    name: "memory_commits",
    description:
      "List recent commits linked to agent sessions, optionally filtered by branch or repo.",
    inputSchema: {
      type: "object",
      properties: {
        branch: { type: "string", description: "Filter by branch name" },
        repo: { type: "string", description: "Filter by remote URL" },
        limit: { type: "number", description: "Max results (default 100, max 500)" },
      },
    },
  },
];

export const V040_TOOLS: McpToolDef[] = [
  {
    name: "memory_claude_bridge_sync",
    description:
      "Sync memory state to/from Claude Code's native MEMORY.md file.",
    inputSchema: {
      type: "object",
      properties: {
        direction: {
          type: "string",
          description:
            "'read' to import from MEMORY.md, 'write' to export to MEMORY.md",
        },
      },
      required: ["direction"],
    },
  },
  {
    name: "memory_graph_query",
    description: "Query the knowledge graph for entities and relationships.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Required when graph scope is project" },
        sourceKind: { type: "string", enum: ["node", "edge", "observation"], description: "Read a page of sources or observation owners" },
        sourceId: { type: "string", description: "ID to look up with sourceKind" },
        sourceCursor: { type: "string", description: "Resume the same source query in this index revision" },
        startNodeId: {
          type: "string",
          description: "Starting node ID for traversal",
        },
        nodeType: { type: "string", description: "Filter by node type" },
        maxDepth: {
          type: "number",
          description: "Max BFS depth (default 3, max 5)",
        },
        query: { type: "string", description: "Search nodes by name" },
      },
    },
  },
  {
    name: "memory_consolidate",
    description:
      "Run the 4-tier memory consolidation pipeline (working -> episodic -> semantic -> procedural).",
    inputSchema: {
      type: "object",
      properties: {
        tier: {
          type: "string",
          description: "Target tier: episodic, semantic, or procedural",
        },
      },
    },
  },
  {
    name: "memory_team_share",
    description: "Share a memory or observation with team members.",
    inputSchema: {
      type: "object",
      properties: {
        itemId: {
          type: "string",
          description: "ID of memory or observation to share",
        },
        itemType: {
          type: "string",
          description: "Type: observation, memory, or pattern",
        },
      },
      required: ["itemId", "itemType"],
    },
  },
  {
    name: "memory_team_feed",
    description: "Get recent shared items from all team members.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Max items (default 20)" },
      },
    },
  },
  {
    name: "memory_audit",
    description: "View the audit trail of memory operations.",
    inputSchema: {
      type: "object",
      properties: {
        operation: { type: "string", description: "Filter by operation type" },
        limit: { type: "number", description: "Max entries (default 50)" },
      },
    },
  },
  {
    name: "memory_governance_delete",
    description: "Delete specific memories or captured observations with audit trail.",
    inputSchema: {
      type: "object",
      properties: {
        memoryIds: {
          type: "string",
          description: "Comma-separated memory IDs (mem_...) or observation IDs (obs_...) to delete",
        },
        reason: { type: "string", description: "Reason for deletion" },
      },
      required: ["memoryIds"],
    },
  },
  {
    name: "memory_snapshot_create",
    description: "Create a git-versioned snapshot of current memory state.",
    inputSchema: {
      type: "object",
      properties: {
        message: { type: "string", description: "Snapshot description" },
      },
    },
  },
];

export const V050_TOOLS: McpToolDef[] = [
  {
    name: "memory_action_create",
    description:
      "Create an actionable work item with typed dependencies. Actions track what agents need to do and how work items relate to each other.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Action title" },
        description: {
          type: "string",
          description: "Detailed description of the work",
        },
        priority: {
          type: "number",
          description: "Priority 1-10 (10 highest)",
        },
        project: { type: "string", description: "Project path" },
        tags: {
          type: "string",
          description: "Comma-separated tags",
        },
        parentId: {
          type: "string",
          description: "Parent action ID for hierarchical actions",
        },
        requires: {
          type: "string",
          description:
            "Comma-separated action IDs that must complete before this",
        },
        agentId: { type: "string", description: "Agent creating the action" },
      },
      required: ["title"],
    },
  },
  {
    name: "memory_action_update",
    description:
      "Update an action's status, priority, or details. Set status to 'done' to complete it and unblock dependent actions.",
    inputSchema: {
      type: "object",
      properties: {
        actionId: { type: "string", description: "Action ID to update" },
        status: {
          type: "string",
          description: "New status: pending, active, done, blocked, cancelled",
        },
        result: {
          type: "string",
          description: "Outcome description (when completing)",
        },
        priority: { type: "number", description: "New priority 1-10" },
      },
      required: ["actionId"],
    },
  },
  {
    name: "memory_frontier",
    description:
      "Get all unblocked actions ranked by priority and urgency. Returns the frontier of actionable work with no unsatisfied dependencies.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Filter by project" },
        agentId: {
          type: "string",
          description: "Agent ID to check lease conflicts",
        },
        limit: { type: "integer", minimum: 1, description: "Max results (positive integer, default 20)" },
      },
    },
  },
  {
    name: "memory_next",
    description:
      "Get the single most important next action to work on. Combines dependency resolution, priority, and recency into a score.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Filter by project" },
        agentId: { type: "string", description: "Current agent ID" },
      },
    },
  },
  {
    name: "memory_lease",
    description:
      "Acquire, release, or renew an exclusive lease on an action. Prevents multiple agents from working on the same thing.",
    inputSchema: {
      type: "object",
      properties: {
        actionId: { type: "string", description: "Action ID" },
        agentId: { type: "string", description: "Agent claiming the action" },
        operation: {
          type: "string",
          description: "acquire, release, or renew",
        },
        result: {
          type: "string",
          description: "Result when releasing (marks action done)",
        },
        leaseId: {
          type: "string",
          description: "ID returned by acquire; use when releasing or retrying a release",
        },
        ttlMs: {
          type: "number",
          description: "Lease duration in ms (default 10min, max 1hr)",
        },
      },
      required: ["actionId", "agentId", "operation"],
    },
  },
  {
    name: "memory_routine_run",
    description:
      "Instantiate a frozen workflow routine, creating actions for each step with proper dependencies.",
    inputSchema: {
      type: "object",
      properties: {
        routineId: { type: "string", description: "Routine template ID" },
        project: { type: "string", description: "Project context" },
        initiatedBy: { type: "string", description: "Agent starting the run" },
      },
      required: ["routineId"],
    },
  },
  {
    name: "memory_signal_send",
    description:
      "Send a message to another agent or broadcast. Supports threading, typed messages, and TTL expiration.",
    inputSchema: {
      type: "object",
      properties: {
        from: { type: "string", description: "Sender agent ID" },
        to: {
          type: "string",
          description: "Recipient agent ID (omit for broadcast)",
        },
        content: { type: "string", description: "Message content" },
        type: {
          type: "string",
          description: "Message type: info, request, response, alert, handoff",
        },
        replyTo: {
          type: "string",
          description: "Signal ID to reply to (auto-threads)",
        },
      },
      required: ["from", "content"],
    },
  },
  {
    name: "memory_signal_read",
    description:
      "Read messages for an agent. Marks delivered messages as read.",
    inputSchema: {
      type: "object",
      properties: {
        agentId: { type: "string", description: "Agent to read messages for" },
        unreadOnly: {
          type: "string",
          description: "Set to 'true' for unread only",
        },
        threadId: {
          type: "string",
          description: "Filter by conversation thread",
        },
        limit: { type: "number", description: "Max messages (default 50)" },
      },
      required: ["agentId"],
    },
  },
  {
    name: "memory_checkpoint",
    description:
      "Create or resolve an external checkpoint (CI result, approval, deploy status) that gates action progress.",
    inputSchema: {
      type: "object",
      properties: {
        operation: {
          type: "string",
          description: "create, resolve, or list",
        },
        name: { type: "string", description: "Checkpoint name (for create)" },
        checkpointId: {
          type: "string",
          description: "Checkpoint ID (for resolve)",
        },
        status: {
          type: "string",
          description: "passed or failed (for resolve)",
        },
        type: {
          type: "string",
          description: "Checkpoint type: ci, approval, deploy, external, timer",
        },
        linkedActionIds: {
          type: "string",
          description:
            "Comma-separated action IDs this checkpoint gates (for create)",
        },
      },
      required: ["operation"],
    },
  },
  {
    name: "memory_mesh_sync",
    description:
      "Sync memories and actions with peer agentmemory instances for multi-agent collaboration.",
    inputSchema: {
      type: "object",
      properties: {
        peerId: {
          type: "string",
          description: "Specific peer ID (omit for all)",
        },
        direction: {
          type: "string",
          description: "push, pull, or both (default both)",
        },
      },
    },
  },
];

export const V051_TOOLS: McpToolDef[] = [
  {
    name: "memory_sentinel_create",
    description:
      "Create an event-driven sentinel that watches for conditions (webhook, timer, threshold, pattern, approval) and auto-unblocks gated actions when triggered.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Sentinel name" },
        type: {
          type: "string",
          description: "Type: webhook, timer, threshold, pattern, approval, custom",
        },
        config: {
          type: "string",
          description: "JSON config (timer: {durationMs}, threshold: {metric,operator,value}, pattern: {pattern}, webhook: {path})",
        },
        linkedActionIds: {
          type: "string",
          description: "Comma-separated action IDs to gate",
        },
        expiresInMs: { type: "number", description: "Auto-expire after ms" },
      },
      required: ["name", "type"],
    },
  },
  {
    name: "memory_sentinel_trigger",
    description:
      "Externally fire a sentinel, providing an optional result payload. Unblocks any gated actions.",
    inputSchema: {
      type: "object",
      properties: {
        sentinelId: { type: "string", description: "Sentinel ID to trigger" },
        result: { type: "string", description: "JSON result payload" },
      },
      required: ["sentinelId"],
    },
  },
  {
    name: "memory_sketch_create",
    description:
      "Create an ephemeral action graph for exploratory work. Auto-expires after TTL. Can be promoted to permanent actions or discarded.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Sketch title" },
        description: { type: "string", description: "What this sketch explores" },
        expiresInMs: { type: "number", description: "TTL in ms (default 1 hour)" },
        project: { type: "string", description: "Project context" },
      },
      required: ["title"],
    },
  },
  {
    name: "memory_sketch_promote",
    description:
      "Promote a sketch's ephemeral actions to permanent actions. Makes the exploratory work official.",
    inputSchema: {
      type: "object",
      properties: {
        sketchId: { type: "string", description: "Sketch ID to promote" },
        project: { type: "string", description: "Override project for promoted actions" },
      },
      required: ["sketchId"],
    },
  },
  {
    name: "memory_crystallize",
    description:
      "Compress completed action chains into compact crystal digests using LLM summarization. Extracts narrative, key outcomes, files affected, and lessons.",
    inputSchema: {
      type: "object",
      properties: {
        actionIds: {
          type: "string",
          description: "Comma-separated completed action IDs to crystallize",
        },
        project: { type: "string", description: "Project context" },
        sessionId: { type: "string", description: "Session context" },
      },
      required: ["actionIds"],
    },
  },
  {
    name: "memory_diagnose",
    description:
      "Run health checks across all subsystems (actions, leases, sentinels, sketches, signals, sessions, memories, mesh). Identifies stuck, orphaned, and inconsistent state.",
    inputSchema: {
      type: "object",
      properties: {
        categories: {
          type: "string",
          description: "Comma-separated categories to check (default all)",
        },
      },
    },
  },
  {
    name: "memory_heal",
    description:
      "Auto-fix all fixable issues found by diagnostics. Unblocks stuck actions, expires stale leases, cleans up orphaned data.",
    inputSchema: {
      type: "object",
      properties: {
        categories: {
          type: "string",
          description: "Comma-separated categories to heal (default all)",
        },
        dryRun: {
          type: "string",
          description: "Set to 'true' for dry run (report but don't fix)",
        },
      },
    },
  },
  {
    name: "memory_facet_tag",
    description:
      "Attach a structured tag (dimension:value) to an action, memory, or observation for multi-dimensional categorization.",
    inputSchema: {
      type: "object",
      properties: {
        targetId: { type: "string", description: "ID of the target to tag" },
        targetType: {
          type: "string",
          description: "Type: action, memory, or observation",
        },
        dimension: { type: "string", description: "Tag dimension (e.g., priority, team, status)" },
        value: { type: "string", description: "Tag value (e.g., urgent, backend, reviewed)" },
      },
      required: ["targetId", "targetType", "dimension", "value"],
    },
  },
  {
    name: "memory_facet_query",
    description:
      "Query targets by facet tags with AND/OR logic. Find all actions tagged priority:urgent AND team:backend.",
    inputSchema: {
      type: "object",
      properties: {
        matchAll: {
          type: "string",
          description: "Comma-separated dimension:value pairs (AND logic)",
        },
        matchAny: {
          type: "string",
          description: "Comma-separated dimension:value pairs (OR logic)",
        },
        targetType: {
          type: "string",
          description: "Filter by type: action, memory, or observation",
        },
      },
    },
  },
];

export const V061_TOOLS: McpToolDef[] = [
  {
    name: "memory_verify",
    description:
      "Verify a memory or observation by tracing its citation chain back to source observations and session context. Returns provenance information including confidence scores.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description: "Memory ID or observation ID to verify",
        },
      },
      required: ["id"],
    },
  },
];

export const V070_TOOLS: McpToolDef[] = [
  {
    name: "memory_lesson_save",
    description:
      "Save a lesson in the specified project. Resaving the same rule strengthens it once per batch of new evidence or deliberate save without sourceIds. Retrying known sourceIds does not increase confidence.",
    inputSchema: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: "The lesson learned (what worked, what to avoid, when to use X approach)",
        },
        context: {
          type: "string",
          description: "When/where this lesson applies",
        },
        confidence: {
          type: "number",
          description: "Initial confidence 0.0-1.0 (default 0.5)",
        },
        project: { type: "string", description: "Project this lesson is about" },
        tags: { type: "string", description: "Comma-separated tags" },
        sourceIds: {
          type: "array",
          items: { type: "string" },
          description: "Ids of the session, memory, observation or crystal this lesson came from (max 50)",
        },
      },
      required: ["content"],
    },
  },
  {
    name: "memory_lesson_recall",
    description:
      "Search lessons by query. Returns lessons sorted by confidence and recency. Use to check what the agent has learned before making decisions.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        project: { type: "string", description: "Filter by project" },
        minConfidence: {
          type: "number",
          description: "Minimum confidence (default 0). hiddenBelowMinConfidence counts matching lessons below this threshold.",
        },
        limit: { type: "number", description: "Max results (default 10)" },
      },
      required: ["query"],
    },
  },
  {
    name: "memory_lesson_delete",
    description:
      "Soft-delete a lesson by id. Replaying known sourceIds leaves it deleted. An intentional save without sourceIds creates a fresh lesson.",
    inputSchema: {
      type: "object",
      properties: {
        lessonId: { type: "string", description: "The lesson id (lsn_...)" },
      },
      required: ["lessonId"],
    },
  },
  {
    name: "memory_obsidian_export",
    description:
      "Export memories, lessons, and crystals as Obsidian-compatible Markdown files with YAML frontmatter and wikilinks for graph view.",
    inputSchema: {
      type: "object",
      properties: {
        vaultDir: {
          type: "string",
          description: "Output directory (default ~/.agentmemory/vault/)",
        },
        principles: { type: "boolean", description: "Create editable principle notes for one project. Preserve existing edits. Omit types." },
        project: { type: "string", description: "Exact project required for principles only." },
        types: {
          type: "string",
          description: "Comma-separated types to export: memories,lessons,crystals,sessions (default all)",
        },
      },
    },
  },
];

export const V073_TOOLS: McpToolDef[] = [
  {
    name: "memory_reflect",
    description:
      "Traverse the knowledge graph, group related memories by concept clusters, and synthesize higher-order insights via LLM. Returns new and reinforced insights.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Filter by project" },
        maxClusters: {
          type: "number",
          description: "Max concept clusters to process (default 10, max 20)",
        },
      },
    },
  },
  {
    name: "memory_insight_list",
    description:
      "List synthesized insights — higher-order observations derived from patterns across memories, lessons, and crystals.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", description: "Filter by project" },
        minConfidence: {
          type: "number",
          description: "Minimum confidence threshold (default 0)",
        },
        limit: { type: "number", description: "Max results (default 50)" },
      },
    },
  },
];

export const V010_SLOTS_TOOLS: McpToolDef[] = [
  {
    name: "memory_slot_list",
    description:
      "List all memory slots (pinned + project + global). Slots are editable, size-limited memory units the agent can read and modify across sessions.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "memory_slot_get",
    description: "Read a single slot by label.",
    inputSchema: {
      type: "object",
      properties: {
        label: { type: "string", description: "Slot label (e.g. 'persona', 'pending_items')" },
      },
      required: ["label"],
    },
  },
  {
    name: "memory_slot_create",
    description: "Create a new slot. Reject if a slot with the same label already exists.",
    inputSchema: {
      type: "object",
      properties: {
        label: { type: "string", description: "Slot label — lowercase, starts with letter, [a-z0-9_]" },
        content: { type: "string", description: "Initial content (default empty)" },
        sizeLimit: { type: "number", description: "Max chars (default 2000, hard cap 20000)" },
        description: { type: "string", description: "What this slot is for" },
        pinned: { type: "string", description: "'false' to exclude from context injection; default true" },
        scope: { type: "string", description: "'project' (default) or 'global' (shared across projects)" },
      },
      required: ["label"],
    },
  },
  {
    name: "memory_slot_append",
    description:
      "Append text to an existing slot. Fails with 413 if the append would exceed the slot's sizeLimit — agent must compact via memory_slot_replace first.",
    inputSchema: {
      type: "object",
      properties: {
        label: { type: "string", description: "Slot label" },
        text: { type: "string", description: "Text to append" },
      },
      required: ["label", "text"],
    },
  },
  {
    name: "memory_slot_replace",
    description: "Replace slot content in place. Fails if content exceeds sizeLimit.",
    inputSchema: {
      type: "object",
      properties: {
        label: { type: "string", description: "Slot label" },
        content: { type: "string", description: "New full content" },
      },
      required: ["label", "content"],
    },
  },
  {
    name: "memory_slot_delete",
    description: "Delete a slot. Seeded default slots can be deleted unless marked readOnly.",
    inputSchema: {
      type: "object",
      properties: {
        label: { type: "string", description: "Slot label" },
      },
      required: ["label"],
    },
  },
];

export const ESSENTIAL_TOOLS = new Set([
  "memory_save",
  "memory_recall",
  "memory_consolidate",
  "memory_smart_search",
  "memory_sessions",
  "memory_diagnose",
  "memory_lesson_save",
  "memory_lesson_recall",
  "memory_reflect",
]);

export function getAllTools(mode?: "workspace"): McpToolDef[] {
  if (mode === "workspace") return workspaceTools();
  return [
    ...CORE_TOOLS,
    ...V040_TOOLS,
    ...V050_TOOLS,
    ...V051_TOOLS,
    ...V061_TOOLS,
    ...V070_TOOLS,
    ...V073_TOOLS,
    ...V010_SLOTS_TOOLS,
  ].map((tool) => ({ ...tool, annotations: toolAnnotations(tool.name) }));
}

// default switched from "core" (8 essential tools) to "all"
// (full 54-tool surface). README and plugin manifests have always
// advertised 54 tools "in proxy mode"; the old default left OpenCode /
// Claude Code users seeing 8 with no indication the other tools existed.
// Users who want the lean essentials can still set AGENTMEMORY_TOOLS=core.
export function getVisibleTools(): McpToolDef[] {
  const mode = process.env["AGENTMEMORY_TOOLS"] || "all";
  if (mode === "core") return getAllTools().filter((t) => ESSENTIAL_TOOLS.has(t.name));
  return getAllTools();
}
