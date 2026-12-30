# Changelog

## [Unreleased]

## [0.5.0] - 2026-12-31

### Breaking Changes

- omp-actual-terminal must now be installed, in a release that has the terminal opener, and enabled. If it is not installed or is an older release, omp-remote-build does not load at all; if it is installed but not enabled, `container_exec` is refused with an error that names it. Update both plugins together
- The host setting `bin.km` is removed: container sessions connect with `ssh` and `docker exec` instead of `km`. Delete the `km` line from `remote-build.json` in omp's agent directory; a file that still has it is refused with an error that names the field
- `container_exec` is available to the main agent only. Subagents, the preparer included, run container commands with omp's own `bash`
- `container_exec` opens a terminal of omp-actual-terminal, operated with that plugin's tools: `terminal_steps`, `monitor`, `set_on_exit`, `list_sessions` and `kill_session`
- Removed `container_write_stdin`. Use `terminal_steps` to type, press keys and wait in a container session, and `monitor` to be woken by its output
- Removed the `cterm://` address. Use `read term://` to list container sessions together with local terminals, `read term://<job_id>` to read one, `write term://<job_id>` to send it a line, and `kill_session` or `write term://<job_id>/kill` to end it
- `container_exec` results have the form of omp-actual-terminal's terminal results. `session_id` is replaced by `job_id`, a random string that is never reused, and results carry the session's `terminal_url`
- A container session ends when the main agent's conversation ends, is switched or is branched
- Only the main agent can send a container session input or end it; every agent of the conversation can read it
- The main agent can have 64 terminals open, container sessions and local terminals together; with 64 open, `container_exec` is refused instead of ending an older session
- Every agent has a build container and Komodo Deployment of its own, named `rb-<worktree id>-<agent>-<tag>` instead of `rb-<worktree id>`, and both are deleted when the agent ends: the main agent's when the conversation ends, is switched or is branched, a subagent's when it hands in its result, and containers also when omp quits or crashes. Containers, Komodo records and sync sessions left by older versions are not removed; delete them yourself

### Added

- A subagent in a remote-build worktree, the preparer included, is told once how to run commands in its own container with `bash`: `ssh -o BatchMode=yes <ssh> docker exec -i rb-<id>-<agent>-<tag> <shell> -s` with the commands as a here-document. The commands run in the container's working directory, and `bash` returns their output and real exit code. A command still running after 60 s returns a job ID first and delivers both when it ends; `bash` ends a command after 300 s, also in the background, unless its `timeout` parameter, at most 3600, says otherwise
- `monitor` and the exit wake of `set_on_exit` work for container sessions
- A container session's history and final screen are kept with the conversation and stay readable at its `term://` address after it closes and after the conversation is resumed; without a session file (`--no-session`) they are readable until omp quits
- While the preparer runs, the `remote_env_init` card shows which tool it is running and the elapsed time
- The preparer's conversation is saved with the session: `history://<preparer id>` shows everything it did, also after it ended. When `remote_env_init` fails after the preparer started, the report gives the address as `preparer_history`. Without a session file (`--no-session`) there is none
- The preparer's report lists the commands that did not pass under `not_passed`, each with its exit code and the reason

### Changed

- `container_exec` is shown with the same card as local terminals
- The preparer installs, builds and tests in the container with `bash` instead of container sessions
- When the preparer leaves a usable environment in which some project commands did not pass for a reason outside it (`result: partial`), `remote_env_init` now publishes it and returns `status: ready`, as long as the last image build succeeded. It used to discard the environment. `result: failed`, which means there is no usable environment, still publishes nothing
- A subagent's `remote_env_init` report says to run project commands with `bash`
- A container session closes as soon as its shell exits; its final screen is in the result of the call that saw the exit and at its `term://` address
- A container session reports the exit code of its shell instead of the local client's
- A container starts at its first use instead of when a session starts, from the image that already exists, and a container that is missing is made again. When there is no image yet, the call says to run `remote_env_init`; `/wt` then only syncs the files
- A preparation that failed is tried again at the next use instead of blocking the worktree until restart
- Other tools are no longer blocked while an environment is being prepared or after it failed; only commands for the agent's own container wait
- `remote_env_init` recreates only the calling agent's container, and the preparer works in a container of its own
- After the bootstrap command succeeded for a copy of the worktree and an image, the container of an agent that starts later does not repeat it. Agents that start at the same time before that each run it, and every `remote_env_init` runs it again
- `.omp/remote-build.json` is read again at every preparation
- A subagent with an isolated worktree removes its sync session and remote copy when it ends. When the build host refuses the connection, the removal is tried again for about half a minute
- What can stay behind: after omp crashes, the Komodo record (delete it in Komodo); when omp quits during a deploy, possibly the record; after a dropped network, the container until the build host notices; a subagent that ends its turn without handing in a result gets a new container when it goes on
- Updated the shared copy of `host-stub.ts` to oh-my-omp/shared@c96d107.

### Fixed

- Every `container_exec` starts a shell of its own in the container. Sessions in one container used to share one shell, with its directory, variables, input and screen
- When a container session ends, by `exit`, by a kill, with its conversation or because omp quit or crashed, everything started in it is ended in the container too, also under `nohup`, `setsid` or `sudo`. Only a program whose environment was cleared or overwritten, and whose parents in the session have all ended, keeps running, for example after `env -i server &` followed by `exit`. The shell and its programs used to keep running there
- A `container_exec` call that is cancelled, or whose conversation ends or is switched, while it is still preparing no longer opens a container session
- Several sync sessions created for one worktree at the same moment no longer make every later preparation fail
- An agent started by a subagent with an isolated worktree can use remote builds in that worktree: it is told its container command and gets a container of its own. It used to be refused because the worktree was taken for the project's main checkout

## [0.4.2] - 2026-12-26

### Changed

- Updated the shared copies of `internal-url.ts`, `tool-entry.ts` to oh-my-omp/shared@afd2c4e.

## [0.4.1] - 2026-12-26

### Changed

- Updated the shared copies of `context-delta.ts`, `internal-url.ts`, `tool-entry.ts` to oh-my-omp/shared@b91d813.

## [0.4.0] - 2026-12-23

### Added

- Added per-tool help:// topic indexes appended to tool descriptions
- Added help topics for exit codes, container exec sessions, container write input, remote env lifecycle and dependencies, and remote env image candidate builds

### Changed

- Updated the shared copy of `tool-entry.ts` to oh-my-omp/shared@cdfac9e.
- Changed container_exec and container_write_stdin schema descriptions to state their per-tool default yield windows

## [0.3.4] - 2026-12-13

### Changed

- Added the shared copy of `ui-e2e.ts` from oh-my-omp/shared@d4eb741 and a dual-backend UI E2E suite, `tests/ui-e2e.suite.ts`, run locally with `bun ../shared/e2e.ts .` against a loopback build host

### Fixed

- In the terminal, a tool card's ✓/✘ outcome glyph and the message of a failed call without a report now show in the success or error colour instead of the plain text colour

## [0.3.3] - 2026-12-10

### Changed

- Changed the container PTY settled screen to collect the current session output instead of returning a pending snapshot
- Updated the shared copy of `context-delta.ts` to oh-my-omp/shared@488ca92.

### Fixed

- The first `container_exec` after `remote_env_init` or `remote_env_build_image` recreates the container now opens a shell instead of failing with `No terminal for Container … at bash`
- A container session that ends now reports its final screen as the job result with omp-actual-terminal releases whose terminal runs on libghostty-vt, instead of failing because the session has no `settledSnapshot`

## [0.3.2] - 2026-12-08

### Changed

- Updated the shared copy of `context-delta.ts` to oh-my-omp/shared@4fdd5fc.

## [0.3.1] - 2026-12-08

### Changed

- Remote environment tool cards (`remote_env_init`, `remote_env_build_image`, `container_exec`, `container_write_stdin`) now render through host native nodes, container PTY sessions register as host jobs, and the status bar uses a single status writer
- Updated the shared copy of `tool-entry.ts` to oh-my-omp/shared@f01c91d.

## [0.3.0] - 2026-11-28

### Breaking Changes

- Changed `remote_env_build_image` so omitting a bootstrap command is expressed explicitly with `no_bootstrap: true` instead of `bootstrap: ""`; `bootstrap` and `no_bootstrap` are mutually exclusive and one of them must be provided

### Changed

- Registered all four plugin tools (`container_exec`, `container_write_stdin`, `remote_env_init`, `remote_env_build_image`) through the shared `omompTool` entry (`omomp-shared/tool-entry.ts` from `oh-my-omp/shared@960ad19`) so blank strings, empty arrays/objects, and `null` are normalized as omitted before validation while `container_exec.input` and `container_write_stdin.text` preserve whitespace verbatim

## [0.2.0] - 2026-11-27

### Breaking Changes

- Komodo credentials now come from the km connection list (`komodo.endpoint` names `<endpointsDir>/<endpoint>.toml` with `host`/`bao_path`/`key_field`/`secret_field`) and OpenBao via `bao-exec run --path <bao_path> -- printenv <field>`; `komodo.profile` and `komodo.cliConfig` are rejected as unknown fields and no `komodo.cli.toml` is read — migrate `<agentDir>/remote-build.json`

### Fixed

- Fixed the plugin failing to load on omp 19.2.0 by importing output truncation (`truncateTail`, `DEFAULT_MAX_BYTES`, `DEFAULT_MAX_LINES`) from `@oh-my-pi/pi-coding-agent/tools/streaming-output`, where 19.2.0 moved it from `@oh-my-pi/pi-tui`; container tool output keeps the same tail and truncation limits

## [0.1.28] - 2026-11-24

### Changed

- Switched the container PTY layer from `omp-unified-exec` to its renamed successor `omp-actual-terminal` (peer dependency and imports); install `https://github.com/oh-my-omp/omp-actual-terminal#release` alongside this plugin

## [0.1.27] - 2026-11-22

### Changed

- Migrated all tool doc topic pointers from `xd://` to `help://` and shortened all six tool descriptions to fit within omp 19.1.0's 200-character external command description cap with their `help://<tool>/usage` link
- Updated the shared copy of `context-delta.ts` to oh-my-omp/shared@3d09cd4.

## [0.1.26] - 2026-11-21

### Changed

- Updated the shared copy of `context-delta.ts` to oh-my-omp/shared@80068ad.

## [0.1.25] - 2026-11-19

### Changed

- Updated the shared copy of `i18n.ts` to oh-my-omp/shared@33dbe00.

## [0.1.24] - 2026-11-15

### Fixed

- Fixed main-checkout detection on Windows when git and worktree paths used different separators
- Fixed environment lookup to match the current directory under either path separator

## [0.1.23] - 2026-11-12

### Changed

- Replaced per-push patch version bumps with a daily scheduled release that tags `vX.Y.Z` and moves the `release` branch
