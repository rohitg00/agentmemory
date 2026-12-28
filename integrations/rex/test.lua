-- Tests for the agentmemory plugin, run by Rex's own Lua against a stand-in
-- server, Git and palette:
--
--   rex do integrations/rex/test.lua dir="$PWD/integrations/rex"
--
-- They call no real server, open no pane and read none of your files.

local dir = assert(rex.args.dir, "pass dir=, the path of integrations/rex")

local env, files, server, git, asked, answers, actions, sent, calls
local ENV_FILE = "/home/ada/.agentmemory/.env"
local SECRET_FILE = "/home/ada/.agentmemory/secret"

os.getenv = function(name) return env[name] end
io.open = function(path, mode)
  if mode == "w" then error("the test tried to write " .. path) end
  if files[path] == nil then return nil end
  return { read = function() return files[path] end, close = function() end }
end

-- Undoes curl's quoting, so a test sees what the server would.
local function unquote(text)
  return (text:gsub("\\(.)", function(char) return ({ n = "\n", r = "\r" })[char] or char end))
end

rex.exec = function(argv, options)
  if argv[1] == "git" then return git(options.cwd) end
  if argv[1] ~= "curl" then return { ok = true, stdout = "agent:codex\n" } end
  local call = { argv = table.concat(argv, " "), headers = {} }
  for line in options.stdin:gmatch("[^\n]+") do
    local key, value = line:match('^([%w-]+) = "(.*)"$')
    if key == "url" then call.url = unquote(value) end
    if key == "noproxy" then call.noproxy = value end
    if key == "header" then call.headers[#call.headers + 1] = unquote(value) end
    if key == "data-raw" then call.body = rex.json.decode(unquote(value)) end
  end
  calls[#calls + 1] = call
  local status, body = server(call)
  if status == nil then return { ok = false, stdout = "\n000" } end
  return { ok = true, stdout = rex.json.encode(body) .. "\n" .. status }
end

rex.block.call = function(_, method)
  if method == "process" then return { foreground = { name = "zsh", cwd = env.CWD } } end
end
rex.call = function(method, args)
  sent[#sent + 1] = { method = method, args = args }
  return {}
end
rex.session = {
  new_split = function(args)
    sent[#sent + 1] = { method = "split", args = args }
    return { block_ids = { "block:new" } }
  end,
}
rex.action = function(action) actions[action.name] = action end

local function reply(spec)
  asked[#asked + 1] = spec
  local answer = table.remove(answers, 1)
  if answer == nil then return nil, "cancelled" end
  return answer
end
rex.ui = { pick = reply, input = reply }

local function reset(options)
  env = { HOME = "/home/ada", CWD = "/src/app" }
  files = { [SECRET_FILE] = "local-secret\n" }
  asked, answers, actions, sent, calls = {}, {}, {}, {}, {}
  git = function() return { ok = true, stdout = "/src/app\n/src/app/.git\n" } end
  server = function() return 200, {} end
  dofile(dir .. "/agentmemory/init.lua").setup(options)
end

local function run(name, args, ctx)
  ctx = ctx or {}
  return actions["agentmemory_" .. name].run({
    session_id = "session:1", block_id = "block:1", origin = ctx.origin or "palette", server = ctx.server,
  }, args or {})
end

local function equal(got, want, what)
  if got ~= want then
    error(string.format("%s: expected %s, got %s", what, tostring(want), tostring(got)), 2)
  end
end

local function fails(text, fn)
  local ok, err = pcall(fn)
  if ok or not tostring(err):find(text, 1, true) then
    error("expected an error with '" .. text .. "', got " .. tostring(err), 2)
  end
end

local tests = {}

tests["a script's search returns the full text of this project's matches"] = function()
  server = function(call)
    if call.body.query then return 200, { results = { { obsId = "mem_1", title = "Short", type = "fact" } } } end
    return 200, { results = { { obsId = "mem_1", observation = { id = "mem_1", title = "Full", narrative = "All of it" } } } }
  end
  local result = run("search", { query = "retries" }, { origin = "api" })
  equal(result.project, "app", "project")
  equal(result.memories[1].text, "All of it", "text")
  equal(calls[1].body.project, "app", "searched project")
  equal(calls[2].body.expandIds[1].obsId, "mem_1", "expanded id")
end

tests["a captured prompt is listed by its text"] = function()
  server = function() return 200, { results = { { obsId = "obs_1", title = "prompt_submit", narrative = "Fix the login" } } } end
  equal(run("search", { query = "login" }, { origin = "api" }).memories[1].title, "Fix the login", "title")
end

tests["the secret goes to curl's input and never to its arguments"] = function()
  run("search", { query = "retries" }, { origin = "api" })
  equal(calls[1].headers[1], "Authorization: Bearer local-secret", "header")
  equal(calls[1].argv:find("local-secret", 1, true), nil, "secret in arguments")
  equal(calls[1].noproxy, "*", "proxy for a loopback server")
end

tests["a typed search, then a paste that can't press Return"] = function()
  local text = "line one\nmake deploy\r\27[201~ caf\195\169 \194\155done"
  server = function(call)
    if call.body == nil then return 200, { memories = { { id = "mem_0", content = "older" } } } end
    if call.body.query then return 200, { results = { { obsId = "mem_1", title = "Hit" } } } end
    return 200, { results = { { obsId = "mem_1", observation = { id = "mem_1", title = "Hit", narrative = text } } } }
  end
  answers = { { text = "deploy" }, "1", "paste" }
  run("search")
  equal(asked[1].title, "Recent memories · app", "first list")
  equal(asked[2].title, "Memories for deploy · app", "second list")
  equal(sent[1].method, "block.event", "call")
  equal(sent[1].args.event.payload.text,
    "Context from agentmemory: line one make deploy [201~ caf\195\169 done", "pasted text")
end

tests["the list switches between this project and all of them"] = function()
  server = function() return 200, { memories = {} } end
  answers = { "scope", "scope" }
  run("search")
  equal(calls[1].url:find("project=app", 1, true) ~= nil, true, "first list is the project's")
  equal(calls[2].url:find("project=", 1, true), nil, "second list is everything")
  equal(calls[3].url:find("project=app", 1, true) ~= nil, true, "third list is the project's again")
end

tests["a saved memory arrives exactly as written"] = function()
  server = function() return 201, { success = true, memory = { id = "mem_9" } } end
  local text = 'run "npm test" in C:\\app\nthen $HOME 100%'
  equal(run("save", { text = "  " .. text .. "  " }).id, "mem_9", "id")
  equal(calls[1].body.content, text, "content")
  equal(calls[1].body.project, "app", "project")
end

tests["cancelling the question saves nothing"] = function()
  run("save")
  equal(#calls, 0, "requests")
end

tests["a worktree shares its repository's project"] = function()
  local function project() return run("save", { text = "x" }).project end
  git = function() return { ok = true, stdout = "/src/app-fix\n/src/app/.git/worktrees/app-fix\n" } end
  equal(project(), "app", "worktree")
  git = function() return { ok = true, stdout = "/src/app/lib\n/src/app/.git/modules/lib\n" } end
  equal(project(), "lib", "submodule")
  git = function() return { ok = false, stdout = "" } end
  equal(project(), "app", "folder without Git")
  env.AGENTMEMORY_PROJECT_NAME = "named"
  equal(project(), "named", "AGENTMEMORY_PROJECT_NAME")
end

tests["a session on a remote host has no project to guess"] = function()
  equal(run("save", { text = "x" }, { server = "devbox" }).project, nil, "project")
  equal(calls[1].body.project, nil, "project sent")
  fails("remote host", function() run("continue", {}, { server = "devbox" }) end)
end

tests["nothing is sent over plain HTTP to another machine"] = function()
  for _, url in ipairs{ "http://memory.example", "http://127.0.0.1.example", "http://localhost@memory.example", "ftp://localhost" } do
    reset{ url = url }
    fails("agentmemory: ", function() run("save", { text = "x" }) end)
    equal(#calls, 0, "requests to " .. url)
  end
end

tests["this machine's secret stays on this machine"] = function()
  files[ENV_FILE] = "# AGENTMEMORY_URL=old\nexport AGENTMEMORY_URL=\"https://memory.example/\" # team\nAGENTMEMORY_SECRET=local\n"
  run("save", { text = "x" })
  equal(calls[1].url, "https://memory.example/agentmemory/remember", "url")
  equal(calls[1].headers[1], "Content-Type: application/json", "only header")
  reset{ url = "https://memory.example", secret_file = "~/team-secret" }
  files["/home/ada/team-secret"] = "team\n"
  run("save", { text = "x" })
  equal(calls[1].headers[1], "Authorization: Bearer team", "secret_file")
end

tests["continuing a session types a quoted prompt into a new pane"] = function()
  env.AGENTMEMORY_PROJECT_NAME = "ada's app"
  server = function()
    return 200, { sessions = { { id = "ses_1", title = "Fix login", firstPrompt = "status?", observationCount = 4 }, { id = "ses_2" } } }
  end
  answers = { "ses_1", "codex" }
  run("continue")
  equal(#asked[1].items, 1, "sessions offered, without the empty one")
  equal(asked[1].items[1].title, "Fix login", "name of the session")
  server = function() return 200, { sessions = { { id = "ses_3", project = "shop", firstPrompt = "<task-notification> b9", observationCount = 4 } } } end
  answers = {}
  run("continue")
  equal(asked[#asked].items[1].title, "shop", "a session that has only a harness notice")
  server = function() return 200, { sessions = { { id = "ses_4", project = "shop", firstPrompt = "[CI] failing", observationCount = 4 } } } end
  answers = {}
  run("continue")
  equal(asked[#asked].items[1].title, "[CI] failing", "a typed prompt that starts with a bracket")
  equal(asked[2].items[1].id, "codex", "installed agent")
  local options = sent[1].args.layout.block.options
  equal(options.initial_input:match("^codex 'Continue the work from agentmemory session ses_1 in project ada'\\''s app%.") ~= nil,
    true, options.initial_input)
  equal(options.initial_input:sub(-2), "'\r", "ending")
  equal(options.cwd, "/src/app", "folder")
  fails("no agent named", function() run("continue", { session = "ses_1", agent = "nobody" }) end)
end

tests["errors say what to do"] = function()
  server = function() return nil end
  fails("Start the server with", function() run("status") end)
  server = function() return 401, {} end
  fails("Check AGENTMEMORY_SECRET", function() run("status") end)
  server = function() return 400, { error = "content is required" } end
  fails("content is required", function() run("save", { text = "x" }) end)
end

local failed, total = 0, 0
for name, test in pairs(tests) do
  reset()
  total = total + 1
  local ok, err = pcall(test)
  if not ok then
    failed = failed + 1
    print("FAIL " .. name .. "\n     " .. tostring(err))
  end
end
print(string.format("%d of %d tests passed", total - failed, total))
rex.stop(failed == 0 and 0 or 1)
