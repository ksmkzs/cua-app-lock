# cua-app-lock

[日本語](README.ja.md)

One agent session at a time per app, for agents that share one Mac.
Not an OpenAI or Anthropic product.

macOS Computer Use addresses an app, not a window. Two agent sessions working in System Settings
at the same moment act on the same window and undo each other's work. This repository is

- **a lock** (`app-lock.mjs`): one small JSON file per app in use, in a shared directory. It knows
  nothing about any computer-use runtime, and can be used as a module or from the command line.
- **a filter** for the [cua-context-profile](https://github.com/ksmkzs/cua-context-profile) proxy
  (`cua-filter.mjs`), which makes the Codex desktop app's Computer Use runtime keep to the lock, in
  every client that starts the runtime through the proxy (the Codex desktop app, Claude Code and others).

## What the model sees

| When | What happens |
|---|---|
| The code names a free app plainly, `cua.getApp("…")` | The app is taken before the code runs. Nothing is different for the model. |
| The app is reached some other way (a variable, a name seen for the first time) | A guard inside the runtime refuses the call before anything is sent to the app. The app is taken, and the model is told to run the same code again. |
| Another session has the app | Plainly named: none of the code is run. Otherwise the guard refuses the call. Either way the model is told that nothing was sent, how long the other session has had the app, and when it becomes free. |
| An app object kept from an earlier call, after the lock was lost | Refused in the same way; the model is told to observe first. |

Nothing is retried automatically and nothing waits: a refusal comes back at once.

A session lets go of its apps

- when its turn ends (the client's `turn_ended` notification),
- when the client disconnects, or its process ends,
- after 10 minutes without a Computer Use call (`CUA_APP_LOCK_IDLE_S`).

Every Computer Use call of a session keeps all of its apps, not only the app the call uses.

Safari is left alone when [safari-window-mcp](https://github.com/ksmkzs/safari-window-mcp) is
installed: there every session has a window of its own. Without it, Safari is locked like any other app.

## How it works

The filter adds a few lines to the runtime's start-up code. They wrap the runtime's own app calls
(`cua.computer.*`), which every app object goes through, and read from the request metadata which
apps this session holds. An app is known by the identifier the runtime itself resolved the name to,
so `"System Settings"`, `"システム設定"` and `"com.apple.systempreferences"` are one app. The first
look at a name is therefore let through to the runtime (it reads the app; it does nothing in it),
and is checked before its result is shown or anything else is done. What a name resolved to is kept
in `aliases.json`, so the next plain `cua.getApp("name")` is taken before the code runs.

No vendor file is copied or changed.

## Install

macOS, and for the filter the cua-context-profile proxy (a version whose filters are told when a
turn ends; an older one frees apps on disconnect and after the idle time only).

```sh
sh install.sh            # ~/.local/share/cua-app-lock, and a link in the proxy's filters.d
sh install.sh uninstall
```

Sessions started afterwards use it. Locks are kept in `~/Library/Application Support/cua-app-lock`.

## Settings (environment)

| Variable | Effect |
|---|---|
| `CUA_PROXY_APP_LOCK=off` | The filter is not used for that start |
| `CUA_APP_LOCK_IDLE_S=600` | Seconds without use after which an app is free again |
| `CUA_APP_LOCK_SHARED=com.apple.finder,…` | Bundle identifiers that are never locked |
| `CUA_APP_LOCK_DIR=…` | Where the locks are kept |

## Commands

For tools that are not this filter (a hook of another computer-use tool, a script):

```sh
node app-lock.mjs list
node app-lock.mjs acquire com.apple.systempreferences --session ID [--pid N]   # exit 0: held, 1: in use
node app-lock.mjs release com.apple.systempreferences --session ID [--pid N]
node app-lock.mjs release-all --session ID [--pid N]
```

`--pid` is the process whose end frees the lock (default: the caller of the command).

## Limits

- The lock is an agreement between tools that use it, not a barrier. A tool that does not ask
  (another computer-use server, the person at the keyboard) is not held back.
- Subagents of one client session share that session, and so share its apps.
- The first look at a name the runtime has not resolved before reads an app that another session
  may be using. It does not act in it.
- Checked on macOS only; on other systems the filter stays off.

## Tests

```sh
npm test        # Node 22 or later; no app is opened
```

MIT licence.
