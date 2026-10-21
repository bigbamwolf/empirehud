# EmpireHUD

**See what Claude Code is doing while it does it.**

A function hooks mod for [Claude Code](https://claude.com/claude-code) that opens a side panel with a live, animated map of the current turn. You watch the prompt reach the model, the model fan out to tools and subagents, and the answer come back. No more reading a wall of tool calls to figure out where the time went.


## What it shows

The panel has three tabs. Switch with the hotkeys `1`, `2`, `3`, and clear the log with `c`.

**Live** (desktop app)
* A flow map: your prompt, the model node, and six tool stations (Shell, Files, Web, Agents, Skills, Connectors). Edges animate while a station is busy. Each station shows its call count, error count, and its last call.
* Subagent cards with the model each one runs on, its tool count, and whether it has returned.
* The last six tool calls as colored chips (running, ok, failed).
* Machine vitals: RAM used, CPU load against core count, free disk. Gauges turn amber, then red, as they cross thresholds.
* Optional job radar: one dot per launchd job matching your label prefixes. Blue is running, green last exited 0, red last exited nonzero, with the failing jobs listed by name.
* Optional heavy task queue: if you run a single slot lock for heavy jobs (browsers, builds), it shows who holds the slot, who is waiting, and any automation browser running outside the queue.

**Router** (watch only by default)
Every subagent spawn is scored by a small rule based router that suggests which model tier the task deserved. It logs what actually ran next to what it would have picked, so you can see how many spawns could have run on a cheaper model. Set `router.live` to `true` and it rewrites the model on spawn instead of only watching. Pinned agents and pinned patterns are never downgraded.

**Log**
A plain text timeline of the session: prompts, model steps, tool calls with durations, subagent spawns and returns, plus running token totals. This is also what the terminal surface shows, since terminal panes cannot draw SVG.

## Requirements

* A Claude Code build with function hooks (the plugin API that exposes `claude-code` to `hooks/*.tsx` modules).
* macOS for vitals and the job radar (`vm_stat`, `sysctl`, `df`, `launchctl`). On other systems, set `vitals.enabled` and `jobs.enabled` to `false` and the flow map, router and log still work.

## Install

Clone it anywhere, then point Claude Code at the folder that holds it.

```bash
git clone https://github.com/bigbamwolf/empirehud.git ~/mods/empirehud
```

Set `CLAUDE_CODE_PLUGIN_DIRS` to the absolute path of the plugin folder in the `env` block of `~/.claude/settings.json` so every new session loads it:

```json
{
  "env": {
    "CLAUDE_CODE_PLUGIN_DIRS": "/Users/bigbamwolf/mods/empirehud"
  }
}
```

Start a new session. The panel opens on its own, or run `/hud` to open it. To check the module without starting a session:

```bash
claude plugin validate ~/mods/empirehud
```

## Configure

Copy the example and edit it. Every key is optional, anything you leave out falls back to the default.

```bash
cp empirehud.config.example.json empirehud.config.json
```

The config is looked up in this order, first match wins:

1. The path in the `EMPIREHUD_CONFIG` environment variable
2. `empirehud.config.json` in the plugin folder
3. `~/.config/empirehud/config.json`

Paths inside the config may start with `~/`.

| Key | Default | What it does |
|---|---|---|
| `title` | `Empire HUD` | Panel title |
| `userLabel` | `You` | Name on the prompt node and in the log |
| `openOnStart` | `true` | Open the panel when a session starts |
| `utcOffsetHours` | `null` | Fixed clock offset for timestamps, `null` uses local time |
| `vitals.enabled` | `true` | RAM, CPU and disk gauges |
| `jobs.enabled` | `false` | launchd job radar |
| `jobs.labelPrefixes` | `["com.example."]` | Only jobs whose label starts with one of these are shown |
| `jobs.fixQueue` | off | JSONL task file to read, so a failing job shows whether a fix is queued, running or blocked |
| `heavyQueue.enabled` | `false` | Heavy task slot view, see below |
| `router.enabled` | `true` | Router tab and spawn scoring |
| `router.live` | `false` | Rewrite the subagent model instead of only watching |
| `router.logFile` | empty | Append every pick as JSONL, empty to keep it in memory only |
| `router.models` | `opus`, `sonnet`, `haiku` | The top, mid and light tiers the router picks between |
| `router.pinnedAgents` | `["Plan"]` | Agents always sent to the top tier |
| `router.lightAgents` | lookup agents | Agents sent to the light tier |
| `router.pinnedPattern` | high stakes words | Regex on the task text that pins it to the top tier |
| `router.heavyPattern` | planning words | Regex that routes to the top tier |
| `router.lookupPattern` | lookup words | Regex that routes short tasks to the light tier |
| `debug.paneDimsFile` | empty | Write the pane size here, handy when tuning the layout |

### Heavy task queue protocol

The queue view is for setups where heavy jobs share one slot through a small lock wrapper. It reads plain files, so any wrapper that writes these formats works:

* `lockFile`: one line, `pid,epoch_seconds,label,priority` where priority is `hi` or `lo`
* `waitFile`: one line per high priority waiter, `pid,epoch_seconds`
* `logFile`: lines like `2026-01-31 14:05:09 pid=123 ACQUIRE label=nightly_sync`, verbs `ACQUIRE`, `RELEASE`, `SKIP`
* `statusCommand`: prints `swap_free=<MB> load=<float> headroom_ok=True|False`
* `wrapperScript`: the wrapper's file name, used to label processes and to tell queued browsers from unqueued ones

## How it works

The module in `hooks/register.tsx` registers function hooks on the session:

```
session.start    load config, register /hud, start two paint timers, open the pane
prompt.submit    reset the turn graph, log the prompt
turn.step        track the model, stream thinking and stop usage into state
tool.call        light the matching station, settle it ok, error or denied
agent.spawn      score the spawn with the router, add a subagent card
turn.complete    mark the turn or the subagent done
ui.render        draw the pane for the current tab
```

All live data sits in plugin state atoms. The flow map and the vitals block are rendered as SVG strings into two cached frames, and the pane only repaints a frame when its text actually changes. The flow frame repaints on a phase change or at most every 2.5 seconds, vitals every 20 seconds, and the launchd list every 5 minutes. Vitals are rounded (RAM to 5 percent, load to 0.5, disk to whole GB) so small jitter does not trigger a repaint. This keeps the panel smooth instead of flickering on every tool call.

The frames use plain image mode on purpose. An interactive SVG frame reloads blank on every source change, so a frame that updates often should never be interactive.

## Files

```
empirehud/
├── .claude-plugin/plugin.json      manifest
├── hooks/hooks.json                module list
├── hooks/register.tsx              the whole mod
├── types/index.d.ts                state types
├── tsconfig.json                   type check config
├── empirehud.config.example.json   copy to empirehud.config.json
└── LICENSE
```

Claude Code writes its API type declarations into `.claude/types/` and `.claude-plugin/types/` when it loads the mod. Both are ignored by git. To type check after a first load:

```bash
npx -p typescript tsc --noEmit -p tsconfig.json
```

## License

MIT, see [LICENSE](LICENSE).
