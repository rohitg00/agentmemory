-- agentmemory for Rex: search, save and hand over the memory your coding
-- agents share, from the command palette, a key or `rex do`.
--
-- `agentmemory connect rex` copies this folder beside Rex's own init.lua, which
-- loads it with require("agentmemory").setup().
--
-- Rex runs these actions on the machine whose init.lua defines them, even for
-- a session on a remote host, so they always reach this machine's server.

local M = {}

local TERMINAL = "com.superlogical.terminal"
local SHELL = "com.superlogical.terminal.shell"
local DEFAULT_URL = "http://localhost:3111"
local DEFAULT_VIEWER_URL = "http://localhost:3113"
local WINDOWS = package.config:sub(1, 1) == "\\"
local HOME = os.getenv("HOME") or os.getenv("USERPROFILE") or ""

local CATEGORY = "agentmemory"
local PASTE_PREFIX = "Context from agentmemory: "
local PASTE_MAX = 4096
local LIST_LIMIT = 20

-- How each agent takes a first prompt: the prompt is added as the last word.
local AGENTS = {
  { name = "claude", title = "Claude Code", command = { "claude" } },
  { name = "codex", title = "Codex", command = { "codex" } },
  { name = "opencode", title = "OpenCode", command = { "opencode", "--prompt" } },
  { name = "agy", title = "Antigravity CLI", command = { "agy", "--prompt-interactive" } },
  { name = "grok", title = "Grok Build", command = { "grok" } },
  { name = "cursor-agent", title = "Cursor Agent", command = { "cursor-agent" } },
  { name = "droid", title = "Droid", command = { "droid" } },
  { name = "pi", title = "Pi", command = { "pi" } },
}

local function fail(message)
  error("agentmemory: " .. message, 0)
end

local function trim(value)
  return (value:match("^%s*(.-)%s*$"))
end

-- nil for anything that isn't a filled-in string, including a "${NAME}"
-- placeholder that a client left unexpanded.
local function filled(value)
  if type(value) ~= "string" then return nil end
  local trimmed = trim(value)
  if trimmed == "" or trimmed:match("^%${.*}$") then return nil end
  return trimmed
end

local function basename(path)
  return path:gsub("[/\\]+$", ""):match("([^/\\]+)$") or path
end

-- One line with no control characters, so pasted text can't press Enter or
-- send an escape sequence to the program in the pane.
local function one_line(text)
  return trim((text:gsub("\194[\128-\159]", " "):gsub("[%c%s]+", " ")))
end

local function shorten(text, max)
  if #text <= max then return text end
  local cut = text:sub(1, max - 3):gsub("[\192-\255][\128-\191]*$", "")
  return cut .. "…"
end

-- The server ----------------------------------------------------------------

local function read_file(path)
  local file = io.open(path, "r")
  if file == nil then return "" end
  local content = file:read("*a")
  file:close()
  return content or ""
end

local function env_file_value(name)
  local found
  for line in read_file(os.getenv("AGENTMEMORY_ENV_FILE") or (HOME .. "/.agentmemory/.env")):gmatch("[^\r\n]+") do
    local key, value = line:match("^%s*([^#=][^=]-)%s*=%s*(.-)%s*$")
    if key ~= nil and key:gsub("^export%s+", "") == name then
      found = value:match('^"([^"]*)"') or value:match("^'([^']*)'") or trim((value:gsub(" #.*$", "")))
    end
  end
  return filled(found)
end

local function authority(url)
  local scheme, rest = url:match("^(%a+)://([^/?#]+)")
  return scheme and scheme:lower(), rest and rest:lower()
end

local function is_loopback(url)
  local _, rest = authority(url)
  if rest == nil then return false end
  local host = rest:match("^%[(.-)%]") or rest:gsub(":%d+$", "")
  return host == "localhost" or host == "::1" or host:match("^127%.%d+%.%d+%.%d+$") ~= nil
end

local function server_url(opts)
  local url = filled(opts.url) or filled(os.getenv("AGENTMEMORY_URL"))
    or env_file_value("AGENTMEMORY_URL") or DEFAULT_URL
  local scheme, rest = authority(url)
  if rest == nil or (scheme ~= "http" and scheme ~= "https") then
    fail("the server URL isn't an http or https address.")
  end
  if rest:find("@", 1, true) then
    fail("the server URL contains a username or password. Remove it and use AGENTMEMORY_SECRET instead.")
  end
  if scheme == "http" and not is_loopback(url) then
    fail("refusing to send memory data over plain HTTP to a remote host. Use HTTPS or a loopback address.")
  end
  return (url:gsub("/+$", ""))
end

-- The local files are read only for a loopback server, so this machine's
-- secret never goes to another host.
local function secret_for(url, opts)
  if filled(opts.secret_file) then
    return filled(read_file((opts.secret_file:gsub("^~", function() return HOME end))):match("[^\r\n]+"))
  end
  local configured = filled(os.getenv("AGENTMEMORY_SECRET"))
  if configured ~= nil then return configured end
  if os.getenv("AGENTMEMORY_CREDENTIAL_MODE") == "explicit" or not is_loopback(url) then return nil end
  return env_file_value("AGENTMEMORY_SECRET") or filled(read_file(HOME .. "/.agentmemory/secret"))
end

local function curl_quote(value)
  return '"' .. value:gsub('[\\"]', "\\%0"):gsub("\r", "\\r"):gsub("\n", "\\n") .. '"'
end

-- curl reads the request from its standard input, so neither the secret nor
-- a memory shows up in the process list.
local function request(opts, path, body)
  local url = server_url(opts)
  local secret = secret_for(url, opts)
  local lines = {
    "silent",
    "max-time = 10",
    "url = " .. curl_quote(url .. "/agentmemory/" .. path),
    'write-out = "\\n%{http_code}"',
  }
  if is_loopback(url) then lines[#lines + 1] = 'noproxy = "*"' end
  if secret ~= nil then lines[#lines + 1] = "header = " .. curl_quote("Authorization: Bearer " .. secret) end
  if body ~= nil then
    lines[#lines + 1] = 'header = "Content-Type: application/json"'
    lines[#lines + 1] = "data-raw = " .. curl_quote(rex.json.encode(body))
  end
  local result = rex.exec({ "curl", "-q", "--config", "-" },
    { stdin = table.concat(lines, "\n") .. "\n", timeout = 12 })
  if result == nil then fail("curl didn't start. Install curl, then try again.") end
  local payload, status = (result.stdout or ""):match("^(.*)\n(%d+)%s*$")
  status = tonumber(status) or 0
  if not result.ok or status == 0 then
    fail("no answer from " .. url .. ". Start the server with: npx -y @agentmemory/agentmemory@latest")
  end
  local answer = rex.json.decode(payload)
  if type(answer) ~= "table" then answer = {} end
  -- A degraded server answers its health check with 503 and a body.
  if (status >= 200 and status < 300) or (status == 503 and path == "health") then return answer, status end
  if status == 401 or status == 403 then
    fail("the server rejected the secret. Check AGENTMEMORY_SECRET or ~/.agentmemory/.env.")
  end
  fail(filled(answer.error) or ("the server answered " .. status .. "."))
end

local function query_string(fields)
  local parts = {}
  for key, value in pairs(fields) do
    parts[#parts + 1] = key .. "=" .. tostring(value):gsub("[^%w%-._~]", function(char)
      return string.format("%%%02X", char:byte())
    end)
  end
  return table.concat(parts, "&")
end

-- The project ---------------------------------------------------------------

-- Where the program in front works, or else what the shell last reported.
local function pane_dir(ctx)
  if ctx.block_id == nil then return nil end
  local info = rex.block.call(TERMINAL, "process", { block_id = ctx.block_id })
  local front = type(info) == "table" and info.foreground or nil
  if type(front) == "table" and filled(front.cwd) then return front.cwd end
  local reported = rex.block.call(TERMINAL, "pwd", { block_id = ctx.block_id })
  local path = type(reported) == "table" and type(reported.pwd) == "string"
    and reported.pwd:match("^file://[^/]*(/.*)$")
  if not path then return nil end
  return (path:gsub("%%(%x%x)", function(hex) return string.char(tonumber(hex, 16)) end))
end

-- The name agentmemory's hooks give the same folder: the Git repository's,
-- shared by its worktrees, or else the folder's own. nil when the folder is
-- on a remote host, where this machine's Git can't look.
local function project_of(ctx)
  local named = filled(os.getenv("AGENTMEMORY_PROJECT_NAME"))
  if named ~= nil then return named end
  if ctx.server ~= nil then return nil end
  local dir = pane_dir(ctx)
  if dir == nil then return nil end
  local git = rex.exec({ "git", "rev-parse", "--show-toplevel", "--git-dir" }, { cwd = dir, timeout = 2 })
  if git ~= nil and git.ok then
    local top, git_dir = git.stdout:match("^([^\r\n]+)\r?\n([^\r\n]+)")
    if top ~= nil then
      return basename(git_dir:match("^(.+)/%.git/worktrees/[^/]+$") or top)
    end
  end
  return basename(dir)
end

-- Memories ------------------------------------------------------------------

local function first(...)
  for i = 1, select("#", ...) do
    local value = filled((select(i, ...)))
    if value ~= nil then return value end
  end
end

local function memory_item(source, hit)
  hit = hit or {}
  local text = first(source.narrative, source.content, source.summary) or ""
  local title = first(source.title, hit.title)
  -- A captured prompt is titled after its hook, prompt_submit. Its text says more.
  if text ~= "" and (title == nil or title == "prompt_submit") then title = shorten(one_line(text), 80) end
  return {
    id = first(source.id, hit.obsId),
    title = title or "Untitled",
    type = first(hit.memoryType, source.memoryType, source.type, hit.type) or "memory",
    text = text,
    files = type(source.files) == "table" and #source.files > 0 and source.files or nil,
    date = (first(source.updatedAt, source.timestamp, source.createdAt, hit.timestamp) or ""):sub(1, 10),
  }
end

local function recent_memories(opts, project)
  local answer = request(opts, "memories?" .. query_string{ latest = "true", limit = LIST_LIMIT, project = project })
  local items = {}
  for _, memory in ipairs(answer.memories or {}) do items[#items + 1] = memory_item(memory) end
  return items
end

-- A search answers with short rows; a second request gets their full text.
local function search_memories(opts, project, query)
  local hits = request(opts, "smart-search", { query = query, limit = LIST_LIMIT, project = project }).results or {}
  local ids, full, items = {}, {}, {}
  for _, hit in ipairs(hits) do
    if filled(hit.obsId) then ids[#ids + 1] = { obsId = hit.obsId, sessionId = filled(hit.sessionId) } end
  end
  if #ids > 0 then
    for _, row in ipairs(request(opts, "smart-search", { expandIds = ids, project = project }).results or {}) do
      if type(row.observation) == "table" then full[row.obsId or row.observation.id or ""] = row.observation end
    end
  end
  for _, hit in ipairs(hits) do items[#items + 1] = memory_item(full[hit.obsId or ""] or hit, hit) end
  return items
end

-- Asking in the palette -----------------------------------------------------

local function ask(kind, spec)
  if type(rex.ui) ~= "table" then fail("this Rex can't ask questions in its palette. Update Rex, then try again.") end
  local answer, reason, detail = rex.ui[kind](spec)
  if answer ~= nil then return answer end
  if reason == "cancelled" or reason == "timeout" then return nil end
  if reason == "busy" then fail("Rex is already asking something else. Answer or close that, then try again.") end
  fail("no Rex app could show the question (" .. tostring(detail or reason) .. "). Pass the answer as an argument instead.")
end

-- Actions on one memory -----------------------------------------------------

local function paste(ctx, item)
  local text = shorten(one_line(PASTE_PREFIX .. (item.text ~= "" and item.text or item.title)), PASTE_MAX)
  local _, err = rex.call("block.event", {
    session_id = ctx.session_id,
    block_id = ctx.block_id,
    event = { type = "paste", payload = { text = text } },
  })
  if err ~= nil then fail("couldn't paste into the pane: " .. tostring(err)) end
end

-- Shows a memory in a pager over the window. The pager opens the file before
-- it is deleted, so nothing is left behind however the pager is closed.
local function read_in_pager(item)
  local path = os.tmpname()
  local file = io.open(path, "w")
  if file == nil then fail("couldn't write a temporary file.") end
  local lines = { item.title, item.type .. "  " .. item.date .. "  " .. (item.id or "") }
  if item.text ~= item.title then lines[#lines + 1] = "\n" .. item.text end
  if item.files ~= nil then
    lines[#lines + 1] = "\nFiles:"
    for _, name in ipairs(item.files) do lines[#lines + 1] = "  " .. tostring(name) end
  end
  file:write((table.concat(lines, "\n"):gsub("\194[\128-\159]", " "):gsub("[%z\1-\8\11-\31\127]", "")), "\n")
  file:close()
  local _, err = rex.session.new_layer{
    bounds = { 0.15, 0.12, 0.7, 0.7 },
    focus = true,
    layout = rex.layout.block{
      flavor = SHELL,
      label = "memory",
      options = { command = { "/bin/sh", "-c", 'exec 3<"$1"; rm -f -- "$1"; LESS= less <&3', "agentmemory", path } },
    },
  }
  if err ~= nil then
    os.remove(path)
    fail("couldn't open the memory: " .. tostring(err))
  end
end

local function use_memory(ctx, item)
  local choices = {}
  if ctx.block_id ~= nil then
    choices[#choices + 1] = { id = "paste", title = "Paste into this pane", icon = "terminal",
      subtitle = "On one line, without pressing Return" }
  end
  if ctx.server == nil and not WINDOWS then
    choices[#choices + 1] = { id = "read", title = "Read it", icon = "document", subtitle = "Press q to close" }
  end
  local choice = ask("pick", { title = item.title, items = choices })
  if choice == "paste" then paste(ctx, item) elseif choice == "read" then read_in_pager(item) end
end

local function list_title(query, found, project)
  local what = "Recent memories"
  if query ~= nil then what = (found > 0 and "Memories for " or "Nothing found for ") .. query end
  return what .. " · " .. (project or "all projects")
end

-- The list: recent memories first, then whatever the person searches for.
-- `home` is this pane's project, or nil when there is none to switch back to.
local function browse(ctx, opts, query, home)
  local project = home
  while true do
    local items = query and search_memories(opts, project, query) or recent_memories(opts, project)
    local rows = {}
    for i, item in ipairs(items) do
      local text = one_line(item.text)
      rows[i] = { id = tostring(i), title = item.title, subtitle = text ~= item.title and shorten(text, 160) or item.date,
        icon = "database", detail = item.type }
    end
    if home ~= nil then
      rows[#rows + 1] = project and { id = "scope", title = "Look in all projects", icon = "globe" }
        or { id = "scope", title = "Look only in " .. home, icon = "folder" }
    end
    local answer = ask("pick", {
      title = list_title(query, #items, project),
      placeholder = "Filter the list, or type a search",
      confirm = "Search agentmemory",
      items = rows,
      allow_other = true,
    })
    if answer == nil then return end
    if type(answer) == "table" then
      query = filled(answer.text)
    elseif answer == "scope" then
      project = project == nil and home or nil
    else
      return use_memory(ctx, items[tonumber(answer)])
    end
  end
end

-- Handing a session over ----------------------------------------------------

-- What an agent's harness writes in the person's turn: tags such as <task-notification> or <pasted_content>, and a few fixed lines.
local HARNESS_PROMPTS = { "^<%a+[-_]", "^%[Request interrupted", "^This session is being continued from", "^Base directory for this skill:" }

local function typed_prompt(session)
  local prompt = filled(session.firstPrompt)
  for _, pattern in ipairs(HARNESS_PROMPTS) do
    if prompt ~= nil and prompt:match(pattern) then return nil end
  end
  return prompt
end

local function session_row(session)
  local summary = type(session.summary) == "table" and session.summary or {}
  local count = tonumber(session.observationCount) or 0
  local title = first(session.title, summary.title, typed_prompt(session), type(session.summary) == "string" and session.summary or nil)
  if title == nil and count == 0 then return nil end
  return {
    id = session.id,
    title = shorten(one_line(title or session.project or session.id), 100),
    subtitle = (filled(session.startedAt) or ""):gsub("^(%d+%-%d+%-%d+)T(%d+:%d+).*$", "%1 %2 UTC")
      .. " · " .. count .. " observations",
    icon = "clock",
    detail = filled(session.status),
  }
end

local function shell_quote(word)
  if word:match("^[%w_./:=@%-]+$") then return word end
  return "'" .. word:gsub("'", WINDOWS and "''" or "'\\''") .. "'"
end

-- The agents found on the login shell's PATH, or all of them when none is.
local function installed_agents()
  if WINDOWS then return AGENTS end
  local names = {}
  for _, agent in ipairs(AGENTS) do names[#names + 1] = agent.name end
  local path = HOME .. "/.local/bin:/opt/homebrew/bin:/usr/local/bin:" .. (os.getenv("PATH") or "/usr/bin:/bin")
  -- The inner sh reads the loop, because a login shell may not be a POSIX one.
  local script = "/bin/sh -c 'for a in " .. table.concat(names, " ")
    .. "; do command -v $a >/dev/null && echo agent:$a; done; true'"
  local result = rex.exec({ os.getenv("SHELL") or "/bin/sh", "-lc", script }, { timeout = 5, env = { PATH = path } })
  local output = result ~= nil and result.stdout or ""
  local installed = {}
  for _, agent in ipairs(AGENTS) do
    if output:find("agent:" .. agent.name .. "\n", 1, true) then installed[#installed + 1] = agent end
  end
  return #installed > 0 and installed or AGENTS
end

local function pick_agent(opts, name)
  local agents = opts.agents or (name and AGENTS) or installed_agents()
  if name == nil then
    local rows = {}
    for i, agent in ipairs(agents) do
      rows[i] = { id = agent.name, title = agent.title or agent.name, icon = "terminal" }
    end
    name = ask("pick", { title = "Continue in", placeholder = "Choose an agent", items = rows })
    if name == nil then return nil end
  end
  for _, agent in ipairs(agents) do
    if agent.name == name then return agent end
  end
  fail("there is no agent named " .. name .. ".")
end

local function pick_session(opts, project)
  local rows = {}
  for _, session in ipairs(request(opts, "sessions?" .. query_string{ project = project, limit = LIST_LIMIT }).sessions or {}) do
    rows[#rows + 1] = session_row(session)
  end
  if #rows == 0 then fail("no sessions are recorded for " .. project .. " yet.") end
  return ask("pick", { title = "Continue a session · " .. project, placeholder = "Filter sessions", items = rows })
end

local function continue_session(ctx, opts, args)
  if ctx.server ~= nil then fail("a session on a remote host can't be continued from here yet.") end
  local project = project_of(ctx)
  if project == nil or ctx.block_id == nil then fail("open this from a terminal pane in the project's folder.") end
  local session = filled(args.session) or pick_session(opts, project)
  if session == nil then return nil end
  local agent = pick_agent(opts, filled(args.agent))
  if agent == nil then return nil end

  local words = {}
  for _, word in ipairs(agent.command) do words[#words + 1] = shell_quote(word) end
  words[#words + 1] = shell_quote(one_line("Continue the work from agentmemory session " .. session .. " in project "
    .. project .. ". Find that session with memory_sessions, read what it did with memory_recall, and check the"
    .. " current files. Then tell me what is finished and what is still open before you change anything."))
  -- Typed into a shell rather than run as the pane's own program, so the
  -- prompt is still there after the agent quits.
  local split, err = rex.session.new_split{
    anchor_id = ctx.block_id,
    direction = "horizontal",
    side = "after",
    focus = true,
    layout = rex.layout.block{
      flavor = SHELL,
      label = agent.name,
      options = { cwd = pane_dir(ctx), initial_input = table.concat(words, " ") .. "\r" },
    },
  }
  if err ~= nil then fail("couldn't open a pane: " .. tostring(err)) end
  return { session = session, agent = agent.name, block_id = split.block_ids[1] }
end

-- Setup ---------------------------------------------------------------------

-- opts, all optional:
--   url          the server, when it isn't AGENTMEMORY_URL or localhost:3111
--   secret_file  a file that holds the server's secret, for a remote server
--   viewer_url   the viewer, when it isn't localhost:3113
--   agents       agents to offer, each { name, title, command }
--   keys         keys to bind, such as { search = "ctrl+cmd+m" }
function M.setup(opts)
  opts = opts or {}

  rex.action{
    name = "agentmemory_search",
    title = "agentmemory: Search Memories…",
    description = "Browse this project's latest memories or search them, then paste one into this pane or read it.",
    category = CATEGORY,
    keywords = "agentmemory memory recall find recent decision context agent",
    args = { query = "string?", project = "string?" },
    run = function(ctx, args)
      local query = filled(args.query)
      local project = filled(args.project) or project_of(ctx)
      -- From a script there is nobody to pick, so a query returns its matches.
      if query ~= nil and ctx.origin == "api" then
        return { project = project, memories = search_memories(opts, project, query) }
      end
      browse(ctx, opts, query, project)
    end,
  }

  rex.action{
    name = "agentmemory_save",
    title = "agentmemory: Save Memory…",
    description = "Save a decision, a command or a lesson to this project, for every connected agent to recall.",
    category = CATEGORY,
    keywords = "agentmemory memory remember note add store decision",
    args = { text = "string?", project = "string?" },
    run = function(ctx, args)
      local project = filled(args.project) or project_of(ctx)
      local text = args.text or ask("input", {
        title = "Save a memory · " .. (project or "no project"),
        placeholder = "Tests run with npm test -- --run",
        confirm = "Save memory",
      })
      text = filled(text)
      if text == nil then return nil end
      local answer = request(opts, "remember", { content = text, project = project })
      if answer.success == false then fail(filled(answer.error) or "the server didn't save the memory.") end
      return { id = type(answer.memory) == "table" and answer.memory.id or nil, project = project }
    end,
  }

  rex.action{
    name = "agentmemory_continue",
    title = "agentmemory: Continue Session in Another Agent…",
    description = "Pick a recorded session of this project and an agent, and open that agent beside this pane to carry on.",
    category = CATEGORY,
    keywords = "agentmemory handoff hand over resume continue session claude codex opencode switch agent",
    args = { session = "string?", agent = "string?" },
    run = function(ctx, args) return continue_session(ctx, opts, args) end,
  }

  rex.action{
    name = "agentmemory_viewer",
    title = "agentmemory: Open Viewer",
    description = "Open the agentmemory viewer in the browser.",
    category = CATEGORY,
    keywords = "agentmemory memory viewer browser dashboard",
    run = function() rex.client.queue("client.url.open", { url = filled(opts.viewer_url) or DEFAULT_VIEWER_URL }) end,
  }

  rex.action{
    name = "agentmemory_status",
    title = "agentmemory: Status",
    description = "Show whether the server answers, its version, and how many memories this project has.",
    category = CATEGORY,
    keywords = "agentmemory memory server health version count",
    run = function(ctx)
      local health, code = request(opts, "health")
      local project = project_of(ctx)
      local function count(name)
        return request(opts, "memories?" .. query_string{ count = "true", project = name }).latestCount
      end
      local status = { url = server_url(opts), version = health.version, degraded = code == 503, project = project,
        project_memories = project and count(project), all_memories = count(nil) }
      if ctx.origin == "api" then return status end
      local rows = { { id = "all", title = tostring(status.all_memories) .. " memories in all projects", icon = "globe" } }
      if project ~= nil then
        table.insert(rows, 1, { id = "project", title = tostring(status.project_memories) .. " memories in " .. project,
          icon = "folder" })
      end
      ask("pick", { title = "agentmemory " .. tostring(status.version) .. (status.degraded and " (degraded)" or "")
        .. " · " .. status.url, items = rows })
    end,
  }

  for action, key in pairs(opts.keys or {}) do rex.bind(key, "agentmemory_" .. action) end
end

return M
