"""
agentmemory memory provider for Hermes Agent.

Install the packaged provider with agentmemory connect hermes.

Requires a running AgentMemory server.
"""

from __future__ import annotations

import hashlib
from contextvars import ContextVar
import ipaddress
import tempfile
import json
import os
import sys
import threading
import subprocess
import time
from pathlib import Path, PurePath
from typing import Any
from urllib.parse import urlencode, urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener
from urllib.error import HTTPError, URLError


def _resolve_project(cwd: str) -> str:
    """Canonical project scope, matching the hooks' resolveProject order:
    AGENTMEMORY_PROJECT_NAME env override, git repository basename, cwd basename.
    Keeps Hermes sessions in the same project bucket as every other agent."""
    explicit = (_environment_value("AGENTMEMORY_PROJECT_NAME") or "").strip()
    if explicit:
        return explicit
    try:
        out = subprocess.run(
            ["git", "rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"],
            cwd=cwd,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=5,
        ).stdout.strip()
        top, git_dir, common_dir = (out.splitlines() + ["", "", ""])[:3]
        if top:
            return PurePath(_repository_root(cwd, top, git_dir, common_dir)).name
    except Exception:
        pass
    return PurePath(cwd).name or cwd


def _workspace(cwd: str | Path | None, *, local: bool, home: Path) -> tuple[str, bool]:
    """Return the default workspace and whether the gateway's fallback is ambiguous."""
    if cwd:
        return str(cwd), False

    from agent.runtime_cwd import resolve_agent_cwd
    resolved = resolve_agent_cwd()
    if local or resolved.absolute() != Path.cwd():
        return str(resolved), False

    # The public resolver also returns the launch directory when no scope is set.
    from hermes_cli.config import load_config_readonly
    terminal = load_config_readonly().get("terminal")
    configured = terminal.get("cwd") if isinstance(terminal, dict) else None
    if isinstance(configured, str) and Path(configured).is_absolute():
        return configured, Path(configured) != resolved
    # Hermes maps the local terminal's default cwd to the user's home. Keep that
    # workspace even when the gateway happens to have launched there.
    if isinstance(terminal, dict) and terminal.get("backend") == "local" and resolved == Path(os.path.expanduser("~")):
        return str(resolved), True
    return str(home), True


def _compression_lineage(home: Path, session_id: str) -> tuple[str, ...]:
    """Only compression ancestors belong to this conversation, never forks or later continuations."""
    db = home / "state.db"
    try:
        db.stat()
    except FileNotFoundError:
        return (session_id,)
    try:
        from persistence_assembly import open_persistence_reader
    except ModuleNotFoundError as error:
        if error.name != "persistence_assembly":
            raise
        # Hermes 0.21 predates the persistence interface.
        from hermes_state import SessionDB
        with SessionDB(db_path=db, read_only=True) as store:
            chain = store.get_compression_lineage(session_id)
    else:
        with open_persistence_reader(home) as store:
            chain = store.lineage.lineage(session_id)
    if not chain:
        return (session_id,)
    return tuple(chain[:chain.index(session_id) + 1])


def _repository_root(cwd: str, top: str, git_dir: str, common_dir: str) -> str:
    """A linked worktree is named by the main checkout owning the shared .git;
    bare repos and submodules keep the toplevel."""
    if not git_dir or not common_dir:
        return top
    physical = os.path.realpath(cwd)
    common = os.path.normpath(os.path.join(physical, common_dir))
    if os.path.normpath(os.path.join(physical, git_dir)) == common:
        return top
    if os.path.basename(common) != ".git":
        return top
    return os.path.dirname(common)


try:
    from agent.memory_provider import MemoryProvider
except ImportError:
    from abc import ABC, abstractmethod

    class MemoryProvider(ABC):
        @property
        @abstractmethod
        def name(self) -> str: ...
        @abstractmethod
        def is_available(self) -> bool: ...
        @abstractmethod
        def initialize(self, session_id: str, **kwargs: Any) -> None: ...
        @abstractmethod
        def get_tool_schemas(self) -> list[dict]: ...
        @abstractmethod
        def handle_tool_call(self, name: str, args: dict) -> str: ...
        def get_config_schema(self) -> list[dict]: return []
        def save_config(self, values: dict, hermes_home: str) -> None: pass
        def system_prompt_block(self) -> str: return ""
        def prefetch(self, query: str, **kwargs: Any) -> str: return ""
        def queue_prefetch(self, query: str, **kwargs: Any) -> None: pass
        def sync_turn(self, user: str, assistant: str, **kwargs: Any) -> None: pass
        def on_session_end(self, messages: list, **kwargs: Any) -> None: pass
        def on_pre_compress(self, messages: list, **kwargs: Any) -> None: pass
        def on_memory_write(self, action: str, target: str, content: str, **kwargs: Any) -> None: pass
        def shutdown(self, **kwargs: Any) -> None: pass


DEFAULT_BASE_URL = "http://localhost:3111"
TIMEOUT = 5
URL_ERROR = "Use HTTPS for a remote AgentMemory server or HTTP on loopback. Omit credentials, query and fragment."


def _is_loopback(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _validate_url(base: str) -> bool:
    if not isinstance(base, str) or not base or any(char.isspace() for char in base) or "?" in base or "#" in base:
        return False
    try:
        parsed = urlparse(base)
        # .port raises ValueError on a non-numeric or out-of-range port
        _ = parsed.port
    except ValueError:
        return False
    if not parsed.hostname or "@" in parsed.netloc or "\\" in parsed.netloc:
        return False
    return parsed.scheme == "https" or (parsed.scheme == "http" and _is_loopback(parsed.hostname))


def _usable_secret(value: str | None) -> str:
    trimmed = (value or "").strip()
    if not trimmed or (trimmed.startswith("${") and trimmed.endswith("}")):
        return ""
    return trimmed


def _environment_value(name: str) -> str | None:
    try:
        from agent.secret_scope import get_secret
    except ImportError as error:
        raise RuntimeError("Hermes scoped credential access is unavailable. Update Hermes before enabling AgentMemory.") from error
    return get_secret(name)


def _pre_compress_enabled() -> bool:
    value = (_environment_value("AGENTMEMORY_PRE_COMPRESS") or "").strip().lower()
    return value not in {"0", "false", "no", "off"}


def _active_home() -> Path:
    try:
        from hermes_constants import get_hermes_home
    except ImportError as error:
        raise RuntimeError("Hermes profile home access is unavailable. Update Hermes before enabling AgentMemory.") from error
    return Path(get_hermes_home())


def _profile_home() -> Path:
    home = _active_home().expanduser().resolve()
    try:
        from agent.secret_scope import current_secret_scope_home, current_secret_scope, serves_routed_profile
    except ImportError:
        return home
    if serves_routed_profile() and current_secret_scope() is None:
        raise RuntimeError("AgentMemory requires the active Hermes profile secret scope.")
    scoped_home = current_secret_scope_home()
    if scoped_home and Path(scoped_home).expanduser().resolve() != home:
        raise RuntimeError("AgentMemory profile home does not match the active secret scope.")
    return home


def _configuration(hermes_home: str | None = None) -> tuple[str, str]:
    home = _profile_home()
    if hermes_home and Path(hermes_home).expanduser().resolve() != home:
        raise RuntimeError("AgentMemory profile changed. Restart this Hermes session before sending memory requests.")
    try:
        saved = json.loads((home / "agentmemory.json").read_text(encoding="utf-8"))
        if not isinstance(saved, dict):
            saved = {}
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        saved = {}
    saved_url = saved.get("url")
    if not isinstance(saved_url, str):
        saved_url = ""
    base = (_environment_value("AGENTMEMORY_URL") or saved_url or DEFAULT_BASE_URL).rstrip("/")
    return base, _usable_secret(_environment_value("AGENTMEMORY_SECRET"))


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise HTTPError(req.full_url, code, "redirect refused", headers, fp)


urlopen = build_opener(_NoRedirect()).open


def _api(base: str, path: str, body: dict | None = None, method: str = "POST", secret: str | None = None) -> dict:
    if not _validate_url(base):
        return {"success": False, "errorCode": "invalid_url", "error": URL_ERROR}
    headers = {"Content-Type": "application/json"}
    auth = _usable_secret(_environment_value("AGENTMEMORY_SECRET")) if secret is None else _usable_secret(secret)
    if auth:
        headers["Authorization"] = f"Bearer {auth}"
    data = json.dumps(body).encode() if body is not None else None
    req = Request(f"{base.rstrip('/')}/agentmemory/{path}", data=data, headers=headers, method=method)
    try:
        with urlopen(req, timeout=TIMEOUT) as resp:
            result = json.loads(resp.read().decode())
            if not isinstance(result, dict):
                raise ValueError("expected an object")
            return result
    except HTTPError as error:
        error.close()
        if error.code in (401, 403):
            return {"success": False, "errorCode": "authentication", "error": "AgentMemory rejected authentication. Check AGENTMEMORY_SECRET for the configured endpoint."}
        return {"success": False, "errorCode": "http_error", "error": f"AgentMemory returned HTTP {error.code}. Check the configured endpoint; redirects are not followed."}
    except (URLError, TimeoutError, OSError):
        return {"success": False, "errorCode": "unavailable", "error": "AgentMemory is unavailable. Start the server and check AGENTMEMORY_URL."}
    except (ValueError, UnicodeDecodeError):
        return {"success": False, "errorCode": "invalid_response", "error": "AgentMemory returned an invalid JSON object."}


class AgentMemoryProvider(MemoryProvider):

    @property
    def name(self) -> str:
        return "agentmemory"

    def is_available(self) -> bool:
        try:
            return _validate_url(_configuration()[0])
        except RuntimeError:
            return False

    def unavailable_reason(self) -> str:
        try:
            _configuration()
        except RuntimeError as error:
            return str(error)
        return URL_ERROR

    def initialize(self, session_id: str, **kwargs: Any) -> None:
        if not isinstance(session_id, str) or not session_id.strip():
            raise ValueError("AgentMemory requires a non-empty Hermes session ID.")
        self._hermes_home = _profile_home()
        self._base, _ = _configuration(kwargs.get("hermes_home"))
        if not _validate_url(self._base):
            raise ValueError(URL_ERROR)
        self._session_id = session_id.strip()
        self._platform = kwargs.get("platform") or "cli"
        self._local = self._platform in ("cli", "oneshot", "tui", "desktop", "acp")
        cwd, ambiguous = _workspace(kwargs.get("cwd"), local=self._local, home=self._hermes_home)
        self._default_workspace = (cwd, _resolve_project(cwd))
        self._check_resume = ambiguous and not (_environment_value("AGENTMEMORY_PROJECT_NAME") or "").strip()
        self._session_defaults: dict[str, tuple[str, str]] = {}
        if kwargs.get("resumed") is False:
            self._session_defaults[self._session_id] = self._default_workspace
        self._saved_workspaces: dict[str, tuple[str, str]] = {}
        self._compression_parents: dict[str, str] = {}
        self._explicit_agent = (_environment_value("AGENTMEMORY_AGENT_ID") or "").strip()
        if self._explicit_agent == "*" or len(self._explicit_agent) > 128:
            raise ValueError("AGENTMEMORY_AGENT_ID must be at most 128 characters and cannot be a wildcard.")
        author = kwargs.get("user_id")
        self._author = ContextVar("agentmemory_author", default=author.strip() if isinstance(author, str) else "")
        self._writes_enabled = kwargs.get("agent_context", "primary") == "primary"
        self._write_lock = threading.RLock()
        self._sessions: dict[str, tuple[str, str, str]] = {}
        self._ended: set[str] = set()
        self._stopped = False
        self._prefetched: tuple[str, str, str, str] | None = None
        if self._agent_id and self._writes_enabled:
            self._start_session()

    @property
    def _agent_id(self) -> str:
        if self._explicit_agent:
            return self._explicit_agent
        author = self._author.get()
        if not author and not self._local:
            return ""
        identity = [str(self._hermes_home), self._platform if author else "local", author]
        return "hermes-" + hashlib.sha256(json.dumps(identity).encode()).hexdigest()[:32]

    def _scoped_session_id(self, session_id: str | None = None) -> str:
        identity = [str(self._hermes_home), self._agent_id, session_id or self._session_id]
        return "hermes-" + hashlib.sha256(json.dumps(identity).encode()).hexdigest()

    def _load_workspaces(self, candidates: dict[str, tuple[str, str] | None]) -> None:
        base, secret = self._bound_configuration()
        query = {"agentId": self._agent_id}
        if len(candidates) == 1:
            query["q"] = next(iter(candidates))

        # A concurrent session/start changes the sort key. Read one snapshot
        # so a returning session cannot move behind an already-consumed cursor.
        result = _api(base, f"sessions?{urlencode(query)}", method="GET", secret=secret)
        rows = result.get("sessions")
        error = "AgentMemory could not verify the gateway session workspace. Check the server and retry."
        if result.get("success") is False or result.get("error") or not isinstance(rows, list) or result.get("nextCursor") is not None:
            raise RuntimeError(error)
        for row in rows:
            if not isinstance(row, dict) or row.get("agentId") != self._agent_id or not isinstance(row.get("id"), str):
                raise RuntimeError(error)
            key = row["id"]
            if not key.strip():
                raise RuntimeError(error)
            # The server also searches prompt text, paths and project names.
            if key not in candidates:
                continue
            if candidates[key] is not None or not all(isinstance(row.get(k), str) and row[k].strip() for k in ("cwd", "project")):
                raise RuntimeError(error)
            candidates[key] = (row["cwd"], row["project"])

    def _workspace_for(self, session_id: str) -> tuple[str, str]:
        if not self._check_resume or not self._agent_id:
            return self._session_defaults.get(session_id, self._default_workspace)

        # A returning author may have no records for several compressed sessions.
        # Verify the chain before session/start overwrites the workspace.
        with self._write_lock:
            pending: dict[str, tuple[str, str] | None] = {}
            workspace = self._default_workspace
            while session_id:
                if session_id in self._session_defaults:
                    workspace = self._session_defaults[session_id]
                    break
                scoped_id = self._scoped_session_id(session_id)
                if scoped_id in self._saved_workspaces:
                    workspace = self._saved_workspaces[scoped_id]
                    break
                if scoped_id in pending:
                    raise RuntimeError("AgentMemory cannot resolve a cycle in the gateway's session history.")
                pending[scoped_id] = None
                if session_id not in self._compression_parents:
                    self._bound_configuration()
                    try:
                        chain = _compression_lineage(self._hermes_home, session_id)
                    except Exception as error:
                        raise RuntimeError("AgentMemory could not read Hermes compression history. Retry this turn.") from error
                    self._compression_parents.setdefault(chain[0], "")
                    for parent, child in zip(chain, chain[1:]):
                        self._compression_parents.setdefault(child, parent)
                session_id = self._compression_parents[session_id]
            if pending:
                self._load_workspaces(pending)
                # Apply older bindings first so each child's own workspace wins.
                for scoped_id in reversed(pending):
                    workspace = pending[scoped_id] or workspace
                    self._saved_workspaces[scoped_id] = workspace
            return workspace

    @property
    def _project(self) -> str:
        return self._workspace_for(self._session_id)[1]

    def _session_payload(self, session_id: str | None = None) -> dict:
        cwd, project = self._workspace_for(session_id or self._session_id)
        return {"sessionId": self._scoped_session_id(session_id), "project": project, "cwd": cwd, "agentId": self._agent_id}

    def _start_session(self, session_id: str | None = None) -> None:
        raw_id = session_id or self._session_id
        scoped_id = self._scoped_session_id(raw_id)
        if scoped_id in self._sessions and scoped_id not in self._ended:
            return
        payload = self._session_payload(raw_id)
        result = self._request("session/start", payload)
        session = result.get("session")
        if isinstance(session, dict) and session.get("id") == scoped_id:
            self._sessions[scoped_id] = (raw_id, payload["project"], payload["agentId"])
            self._ended.discard(scoped_id)

    def _bound_configuration(self) -> tuple[str, str]:
        base, secret = _configuration(str(self._hermes_home))
        explicit_agent = (_environment_value("AGENTMEMORY_AGENT_ID") or "").strip()
        if base != self._base or explicit_agent != self._explicit_agent:
            raise RuntimeError("AgentMemory endpoint or identity changed. Restart this Hermes session before sending memory requests.")
        if not self._agent_id:
            raise RuntimeError("AgentMemory requires a message author for this gateway turn.")
        return base, secret

    def _request(self, path: str, body: dict) -> dict:
        writing = path in ("remember", "evolve", "observe", "session/start", "session/end")
        if writing:
            self._prefetched = None
        try:
            _, secret = self._bound_configuration()
            if writing and (not self._writes_enabled or self._stopped):
                return {"success": False, "errorCode": "read_only_context", "error": "AgentMemory writes are disabled outside the primary active session."}
            result = _api(self._base, path, body, secret=secret)
        except RuntimeError as error:
            result = {"success": False, "errorCode": "configuration_changed", "error": str(error)}
        if result.get("error"):
            print(f"agentmemory: {result['error']}", file=sys.stderr)
        return result

    def on_turn_start(self, turn_number: int, message: str, **kwargs: Any) -> None:
        author = kwargs.get("author_id")
        self._author.set(author.strip() if isinstance(author, str) else "")
        self._prefetched = None

    def get_config_schema(self) -> list[dict]:
        return [
            {
                "key": "url",
                "description": "agentmemory server URL",
                "default": DEFAULT_BASE_URL,
                "env_var": "AGENTMEMORY_URL",
            },
            {
                "key": "project",
                "description": "Project name (optional; defaults to the active workspace)",
                "required": False,
                "env_var": "AGENTMEMORY_PROJECT_NAME",
            },
            {
                "key": "secret",
                "description": "agentmemory auth secret (optional)",
                "secret": True,
                "required": False,
                "env_var": "AGENTMEMORY_SECRET",
            },
        ]

    def save_config(self, values: dict, hermes_home: str) -> None:
        saved = {"url": values["url"].rstrip("/")} if isinstance(values.get("url"), str) else {}
        if "url" in saved and not _validate_url(saved["url"]):
            raise ValueError(URL_ERROR)
        config_path = Path(hermes_home) / "agentmemory.json"
        config_path.parent.mkdir(parents=True, exist_ok=True)
        config_path.write_text(json.dumps(saved, indent=2))

    def system_prompt_block(self) -> str:
        return "Use memory_recall to retrieve relevant saved context and memory_save to retain durable facts. Memory is scoped to this Hermes profile and author by default."

    def prefetch(self, query: str, **kwargs: Any) -> str:
        session_id = kwargs.get("session_id") or self._session_id
        cached = self._prefetched
        self._prefetched = None
        if cached and cached[:3] == (session_id, self._agent_id, query):
            try:
                self._bound_configuration()
                return cached[3]
            except RuntimeError:
                return ""
        try:
            _, project = self._workspace_for(session_id)
        except RuntimeError:
            return ""
        result = self._request("smart-search", {"query": query, "limit": 5, "project": project, "agentId": self._agent_id, "includeLessons": False})
        rows = result.get("results", [])
        if not isinstance(rows, list):
            return ""
        ids = []
        for item in rows[:5]:
            if not isinstance(item, dict) or not isinstance(item.get("obsId"), str) or not item["obsId"]:
                continue
            reference = {"obsId": item["obsId"]}
            if isinstance(item.get("sessionId"), str) and item["sessionId"]:
                reference["sessionId"] = item["sessionId"]
            if reference not in ids:
                ids.append(reference)
        if ids:
            expanded = self._request("smart-search", {"expandIds": ids, "project": project, "agentId": self._agent_id})
            rows = expanded.get("results", [])
        if not isinstance(rows, list):
            return ""
        lines = []
        for item in rows[:5]:
            if not isinstance(item, dict):
                continue
            obs = item.get("observation")
            if not isinstance(obs, dict):
                continue
            title, narrative = obs.get("title"), obs.get("narrative")
            if isinstance(title, str) and isinstance(narrative, str):
                lines.append(f"- {title[:200]}: {narrative[:1000]}")
        return "\n".join(lines)[:6000]

    def queue_prefetch(self, query: str, **kwargs: Any) -> None:
        session_id = kwargs.get("session_id") or self._session_id
        context = self.prefetch(query, session_id=session_id)
        self._prefetched = (session_id, self._agent_id, query, context)

    def get_tool_schemas(self) -> list[dict]:
        return [
            {
                "name": "memory_recall",
                "description": "Search agentmemory for past observations by keyword",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string", "description": "Search query"},
                        "project": {"type": "string", "description": "Project scope; defaults to the current project"},
                        "agentId": {"type": "string", "description": "Agent identity filter"},
                        "targetLayer": {"type": "string", "enum": ["all", "memory", "observation"]},
                        "limit": {"type": "integer", "description": "Max results", "default": 10},
                    },
                    "required": ["query"],
                },
            },
            {
                "name": "memory_save",
                "description": "Save an insight, decision, or pattern to long-term memory",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "content": {"type": "string", "description": "What to remember"},
                        "concepts": {"type": "string", "description": "Comma-separated concepts"},
                        "files": {"type": "string", "description": "Comma-separated relevant file paths"},
                        "project": {"type": "string", "description": "Project scope; defaults to the current project"},
                        "agentId": {"type": "string", "description": "Agent identity owning the memory"},
                        "type": {
                            "type": "string",
                            "enum": ["pattern", "preference", "architecture", "bug", "workflow", "fact"],
                            "description": "Memory type",
                        },
                    },
                    "required": ["content"],
                },
            },
            {
                "name": "memory_search",
                "description": "Hybrid semantic + keyword search across all memories",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": {"type": "string"},
                        "project": {"type": "string", "description": "Project scope; defaults to the current project"},
                        "agentId": {"type": "string", "description": "Agent identity filter"},
                        "targetLayer": {"type": "string", "enum": ["all", "memory", "observation"]},
                        "limit": {"type": "integer", "default": 5},
                    },
                    "required": ["query"],
                },
            },
        ]

    def handle_tool_call(self, name: str, args: dict, **kwargs: Any) -> str:
        if name not in ("memory_recall", "memory_search", "memory_save"):
            return json.dumps({"success": False, "error": f"Unknown tool: {name}"})
        if not isinstance(args, dict):
            return json.dumps({"success": False, "error": "Tool arguments must be an object."})
        key = "content" if name == "memory_save" else "query"
        if not isinstance(args.get(key), str) or not args[key].strip():
            return json.dumps({"success": False, "error": f"{key} must be a non-empty string."})
        payload = {key: args[key], "agentId": self._agent_id}
        for field in ("project", "agentId"):
            if field in args:
                if not isinstance(args[field], str) or not args[field].strip():
                    return json.dumps({"success": False, "error": f"{field} must be a non-empty string."})
                payload[field] = args[field].strip()
                if field == "agentId" and (payload[field] == "*" or len(payload[field]) > 128):
                    return json.dumps({"success": False, "error": "agentId must be at most 128 characters and cannot be a wildcard."})
        if name == "memory_save":
            kind = args.get("type", "fact")
            if kind not in ("pattern", "preference", "architecture", "bug", "workflow", "fact"):
                return json.dumps({"success": False, "error": "Invalid memory type."})
            payload["type"] = kind
            for field in ("concepts", "files"):
                value = args.get(field, [])
                if isinstance(value, str):
                    value = value.split(",")
                if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
                    return json.dumps({"success": False, "error": f"{field} must be CSV text or an array of strings."})
                payload[field] = list(dict.fromkeys(item.strip() for item in value if item.strip()))
            path = "remember"
        else:
            limit = args.get("limit", 10 if name == "memory_recall" else 5)
            if type(limit) is not int or not 1 <= limit <= 100:
                return json.dumps({"success": False, "error": "limit must be an integer between 1 and 100."})
            payload["limit"] = limit
            if "targetLayer" in args:
                if args["targetLayer"] not in ("all", "memory", "observation"):
                    return json.dumps({"success": False, "error": "Invalid targetLayer."})
                payload["targetLayer"] = args["targetLayer"]
            payload["includeLessons"] = False
            path = "search" if name == "memory_recall" else "smart-search"
        if "project" not in payload:
            try:
                payload["project"] = self._project
            except RuntimeError as error:
                return json.dumps({"success": False, "errorCode": "workspace_unavailable", "error": str(error)})
        return json.dumps(self._request(path, payload))

    def sync_turn(self, user: str, assistant: str, **kwargs: Any) -> None:
        # Hermes owns the serialized background worker and its context propagation.
        with self._write_lock:
            if self._stopped or not self._writes_enabled:
                return
            author = kwargs.get("turn_author")
            token = None
            if isinstance(author, dict):
                author_id = author.get("id")
                token = self._author.set(author_id.strip() if isinstance(author_id, str) else "")
            try:
                raw_id = kwargs.get("session_id") or self._session_id
                self._start_session(raw_id)
                self._request("observe", {
                    **self._session_payload(raw_id),
                    "hookType": "post_tool_use",
                    "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                    "data": {"tool_name": "conversation", "tool_input": user[:500], "tool_output": assistant[:2000]},
                })
            finally:
                if token is not None:
                    self._author.reset(token)

    def on_session_end(self, messages: list, **kwargs: Any) -> None:
        with self._write_lock:
            raw_id = kwargs.get("session_id") or self._session_id
            for scoped_id, (session_id, project, agent_id) in list(self._sessions.items()):
                if session_id != raw_id or scoped_id in self._ended:
                    continue
                result = self._request("session/end", {"sessionId": scoped_id, "project": project, "agentId": agent_id})
                if result.get("success"):
                    self._ended.add(scoped_id)

    def on_session_switch(self, new_session_id: str, **kwargs: Any) -> None:
        with self._write_lock:
            self._prefetched = None
            if not isinstance(new_session_id, str) or not new_session_id.strip() or new_session_id.strip() == self._session_id:
                return
            previous = self._session_id
            self.on_session_end([])
            self._session_id = new_session_id.strip()
            if kwargs.get("cwd"):
                cwd = str(kwargs["cwd"])
                self._session_defaults[self._session_id] = (cwd, _resolve_project(cwd))
            elif (kwargs.get("reason") == "compression" and not kwargs.get("reset")
                  and kwargs.get("parent_session_id") == previous):
                if self._check_resume:
                    self._compression_parents[self._session_id] = previous
                elif previous in self._session_defaults:
                    self._session_defaults[self._session_id] = self._session_defaults[previous]
            if self._agent_id and self._writes_enabled:
                self._start_session()

    def on_pre_compress(self, messages: list, **kwargs: Any) -> str:
        # Returning context here makes Hermes disable prepared (background) compaction for the
        # rest of the agent's life, so callers can opt out and keep that optimization.
        if not _pre_compress_enabled():
            return ""
        query = " ".join(message["content"] for message in messages[-5:] if isinstance(message, dict) and isinstance(message.get("content"), str))
        return self.prefetch(query[-2000:], **kwargs) if query.strip() else ""

    def _mirror_key(self, target: str, content: str) -> str:
        scope = [self._base, self._project, self._agent_id, str(self._hermes_home), target, content]
        return hashlib.sha256(json.dumps(scope).encode()).hexdigest()

    def _write_mirrors(self, path: Path, records: dict[str, str]) -> None:
        fd, temporary = tempfile.mkstemp(prefix=".agentmemory-mirrors-", dir=path.parent)
        try:
            with os.fdopen(fd, "w") as handle:
                json.dump(records, handle)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, path)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)

    def on_memory_write(self, action: str, target: str, content: str, metadata: dict | None = None, **kwargs: Any) -> None:
        if action not in ("add", "update", "replace") or not isinstance(content, str) or not content.strip():
            return
        if self._stopped or not self._writes_enabled:
            return
        # Only IDs returned by this provider may be cleaned up after native replacement.
        try:
            self._bound_configuration()
            try:
                import fcntl
            except ImportError:
                fcntl = None
                import msvcrt
            self._hermes_home.mkdir(parents=True, exist_ok=True)
            path = self._hermes_home / "agentmemory-mirrors.json"
            with self._write_lock, (self._hermes_home / "agentmemory-mirrors.lock").open("a") as lock:
                if self._stopped or not self._writes_enabled:
                    return
                deadline = time.monotonic() + TIMEOUT
                while True:
                    try:
                        if fcntl:
                            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        else:
                            lock.seek(0)
                            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
                        break
                    except OSError as busy:
                        if fcntl and not isinstance(busy, BlockingIOError):
                            raise
                        if time.monotonic() >= deadline:
                            raise TimeoutError("native mirror lock deadline reached")
                        time.sleep(0.01)
                try:
                    try:
                        records = json.loads(path.read_text())
                    except FileNotFoundError:
                        records = {}
                    if not isinstance(records, dict) or not all(isinstance(key, str) and isinstance(value, str) for key, value in records.items()):
                        raise ValueError("invalid native mirror ownership file")
                    previous = (metadata or {}).get("previous_content")
                    old_key = self._mirror_key(target, previous) if isinstance(previous, str) and previous else None
                    old_id = records.get(old_key) if old_key else None
                    replacing = action in ("replace", "update")
                    if replacing and old_id:
                        if previous == content:
                            return
                        result = self._request("evolve", {"memoryId": old_id, "newContent": content})
                        if not result.get("success"):
                            print("agentmemory: native replacement could not evolve its previous record; inspect the reported error before retrying.", file=sys.stderr)
                            return
                    else:
                        result = self._request("remember", {"content": content, "type": "fact", "project": self._project, "agentId": self._agent_id})
                    memory = result.get("memory", {})
                    if not result.get("success") or not isinstance(memory, dict):
                        return
                    new_id = memory.get("id")
                    if not isinstance(new_id, str) or not new_id.startswith("mem_") or memory.get("content") != content or memory.get("project") != self._project or memory.get("agentId") != self._agent_id:
                        print("agentmemory: native mirror write did not establish record ownership; replacement tracking was not updated.", file=sys.stderr)
                        return
                    new_key = self._mirror_key(target, content)
                    records[new_key] = new_id
                    if replacing and old_key and old_key != new_key and old_id:
                        records.pop(old_key, None)
                    self._write_mirrors(path, records)
                    if replacing and not old_id:
                        print("agentmemory: native replacement saved; previous record ownership is unavailable, so the previous record could not be superseded.", file=sys.stderr)
                finally:
                    if fcntl:
                        fcntl.flock(lock, fcntl.LOCK_UN)
                    else:
                        lock.seek(0)
                        msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
        except (ImportError, OSError, ValueError, RuntimeError) as error:
            print(f"agentmemory: native memory mirroring could not complete ({type(error).__name__}); check the active Hermes home and retry.", file=sys.stderr)

    def shutdown(self, **kwargs: Any) -> None:
        self._stopped = True
        if self._write_lock.acquire(timeout=TIMEOUT):
            self._write_lock.release()
        else:
            print("agentmemory: shutdown deadline reached while a write is still pending.", file=sys.stderr)


def register(ctx: Any) -> None:
    ctx.register_memory_provider(AgentMemoryProvider())
