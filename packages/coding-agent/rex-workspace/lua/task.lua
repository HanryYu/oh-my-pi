local dir = debug.getinfo(1, "S").source:match("^@?(.*/)") or "./"
local ui = dofile(dir .. "ui.lua")
local M = {}

function M.new(send)
    local self = {send = send, task = {}, text = "", scroll = nil, view_height = 20, rendered = {}}
    function self:receive(snapshot)
        local task = type(snapshot.task) == "table" and snapshot.task or {}
        self.task = task
        self.text = ui.sanitize(type(task.text) == "string" and task.text:sub(1, 512 * 1024) or "")
        self.cache = nil
    end
    function self:render(width, height)
        self.view_height = math.max(0, height - 2)
        local task = self.task
        local code = type(task.exitCode) == "number" and tostring(task.exitCode) or "?"
        local state = task.state == "running" and "Running" or task.state == "done" and "Exited 0" or "Exited " .. code
        local pid = type(task.pid) == "number" and tostring(task.pid) or "?"
        local title = ui.field(task, "label", "Task") .. " · PID " .. pid .. " · " .. state
        if self.cache ~= width then
            self.rendered = {}
            local function append(text, style)
                for _, line in ipairs(ui.wrap(text, width)) do
                    self.rendered[#self.rendered + 1] = {line, style or ""}
                end
            end
            append("Command  " .. ui.field(task, "command", "", 16384))
            append("Directory  " .. ui.field(task, "cwd", "", 16384))
            append("Log  " .. ui.field(task, "logFile", "", 16384), "muted")
            if task.truncated then append("[Earlier output omitted · showing recent log tail]", "muted") end
            append("")
            append(self.text == "" and "[No output yet]" or self.text, self.text == "" and "muted" or "")
            if type(task.error) == "string" then append(ui.field(task, "error", "", 2000), "error") end
            self.cache = width
        end
        local maximum = math.max(0, #self.rendered - self.view_height)
        local start = self.scroll == nil and maximum or math.min(self.scroll, maximum)
        if self.scroll ~= nil then self.scroll = start end
        local rows = {{title, "heading"}}
        for i = start + 1, math.min(#self.rendered, start + self.view_height) do rows[#rows + 1] = self.rendered[i] end
        while #rows < height - 1 do rows[#rows + 1] = {""} end
        rows[#rows + 1] = {"↑↓ / PgUp PgDn  scroll · Home  details · End  follow · Esc / q  close", "muted"}
        return rows
    end
    function self:event(event)
        local key = type(event) == "table" and event[1] == "text" and event[2] or event
        if key == "quit" or key == "escape" or key == "q" then
            self.send({type = "close-preview"})
            return false
        end
        if type(event) == "table" and event[1] == "mouse" and not event[5] then
            if event[2] == 64 then key = "up" elseif event[2] == 65 then key = "down" end
        end
        ui.scroll(self, key, #self.rendered)
        return true
    end
    return self
end

if not (rex.args and rex.args.library) then
    local root, module = assert(rex.args.root, "root is required"), assert(rex.args.module, "module is required")
    local task = M.new(function(event) ui.request(module, root, "preview", event) end)
    ui.run(task, {root = root, file = "task.json", mouse = true})
end
if rex.args and rex.args.library then return M end
