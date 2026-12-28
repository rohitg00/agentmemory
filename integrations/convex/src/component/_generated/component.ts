/* eslint-disable */
/**
 * Generated `ComponentApi` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type { FunctionReference } from "convex/server";

/**
 * A utility for referencing a Convex component's exposed API.
 *
 * Useful when expecting a parameter like `components.myComponent`.
 * Usage:
 * ```ts
 * async function myFunction(ctx: QueryCtx, component: ComponentApi) {
 *   return ctx.runQuery(component.someFile.someQuery, { ...args });
 * }
 * ```
 */
export type ComponentApi<Name extends string | undefined = string | undefined> =
  {
    memories: {
      add: FunctionReference<
        "mutation",
        "internal",
        {
          messages: Array<{
            content: string;
            role: string;
            timestamp?: number;
          }>;
          namespace: string;
          replaces?: string;
          requestId?: string;
          session?: string;
          summary?: string;
          team?: string;
        },
        { deduplicated: boolean; documentId: string },
        Name
      >;
      count: FunctionReference<
        "query",
        "internal",
        { max?: number; namespace: string; team?: string },
        number,
        Name
      >;
      deleteNamespace: FunctionReference<
        "mutation",
        "internal",
        { namespace: string; team?: string },
        null,
        Name
      >;
      deletionStatus: FunctionReference<
        "query",
        "internal",
        { namespace: string; team?: string },
        {
          failed: number;
          pending: number;
          state: "idle" | "deleting" | "failed";
        },
        Name
      >;
      get: FunctionReference<
        "query",
        "internal",
        { documentId: string; namespace: string; team?: string },
        {
          attempts: number;
          createdAt: number;
          documentId: string;
          error?: string;
          messages: Array<{
            content: string;
            role: string;
            timestamp?: number;
          }>;
          namespace: string;
          remoteId?: string;
          savedAt?: number;
          session?: string;
          status: "pending" | "saved" | "failed";
          summary?: string;
        } | null,
        Name
      >;
      list: FunctionReference<
        "query",
        "internal",
        {
          before?: { createdAt: number; documentId: string };
          limit?: number;
          namespace: string;
          session?: string;
          team?: string;
        },
        Array<{
          attempts: number;
          createdAt: number;
          documentId: string;
          error?: string;
          messages: Array<{
            content: string;
            role: string;
            timestamp?: number;
          }>;
          namespace: string;
          remoteId?: string;
          savedAt?: number;
          session?: string;
          status: "pending" | "saved" | "failed";
          summary?: string;
        }>,
        Name
      >;
      remove: FunctionReference<
        "mutation",
        "internal",
        { documentId: string; namespace: string; team?: string },
        boolean,
        Name
      >;
      retry: FunctionReference<
        "mutation",
        "internal",
        { documentId: string; namespace: string; team?: string },
        boolean,
        Name
      >;
      retryDeletes: FunctionReference<
        "mutation",
        "internal",
        { namespace: string; team?: string },
        number,
        Name
      >;
    };
    recall: {
      check: FunctionReference<
        "action",
        "internal",
        { namespace: string; team?: string },
        { message: string; ok: boolean; status: number | null },
        Name
      >;
      search: FunctionReference<
        "action",
        "internal",
        {
          exclude?: Array<string>;
          expand?: boolean;
          from?: number;
          groupBy?: "session";
          limit?: number;
          namespace: string;
          query: string;
          ranking?: "lexical" | "hybrid";
          session?: string;
          team?: string;
          until?: number;
        },
        {
          indexedSessions: number;
          results: Array<{
            author: string;
            content: string;
            date?: string;
            documentId: string | null;
            end: number;
            id: string;
            message: number;
            relation?: "reference" | "neighbor";
            role: string;
            score: number;
            session: string;
            sourceId: string;
            start: number;
            summary?: string;
            via?: string;
          }>;
        },
        Name
      >;
      window: FunctionReference<
        "action",
        "internal",
        {
          after?: number;
          before?: number;
          message: number;
          namespace: string;
          sourceId: string;
          start?: number;
          team?: string;
        },
        {
          anchor: string;
          hasAfter: boolean;
          hasBefore: boolean;
          passages: Array<{
            author: string;
            content: string;
            date?: string;
            documentId: string | null;
            end: number;
            id: string;
            message: number;
            role: string;
            session: string;
            sourceId: string;
            start: number;
            summary?: string;
          }>;
        },
        Name
      >;
    };
  };
