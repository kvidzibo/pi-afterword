# Pi Afterword

Save one durable lesson from a Pi conversation on `/new`, quit, or successful Pinote Done.
Browse saved notes across projects with **`/pi-afterword`**. Notes are local, not
automatically injected into future conversations.

[GitHub](https://github.com/kvidzibo/pi-afterword) ·
[Pi package gallery](https://pi.dev/packages)

## Install

Requires **Pi 1.5.0+** and **Node 22.19+**. Pinote is optional; its Done trigger
requires pi-note 0.35.0+.

Before the first npm release, install from GitHub after the package PR is merged:

```sh
pi install git:github.com/kvidzibo/pi-afterword
```

The npm package name is `@kvidzibo/pi-afterword`. Once published:

```sh
pi install npm:@kvidzibo/pi-afterword
```

Run `/reload` in existing sessions. If migrating from the standalone
`pi-afterword.ts`, remove its old `extensions` entry first: do not load both.
Existing notes stay in the same database; schema upgrades are automatic.

## Use

At interactive startup, `Afterwords: N` shows the saved-note count without adding
model context. `/pi-afterword` opens the list, newest first; notes themselves are never edited. Arrows select,
Page Up/Down scroll, Enter shows details, and Escape returns or closes. Browsing
makes no model requests and does not inject notes into the conversation. Each note's
header shows its generating model (with `fallback for <session model>` when a
[fallback model](#fallback-model) wrote it), the session's thinking level and Pi's cost
estimate for all requests behind the note. Older notes without a saved thinking
level or cost show `unknown`; notes from before 0.11.0 show the level of their
separate generation request.

Generation requires **10 assistant turns on the active branch**, including
tool-call responses and compacted turns. Eligible interactive quit (including
handled SIGTERM/SIGHUP), `/new` (outgoing session), and successful Pinote Done ask
the session's own model what it learned: Pi's next request for the session (same
system prompt, tools, history, session ID and thinking level) plus one question.
Providers can therefore reuse the session's prompt cache. The question and answer
are never added to the session. The lesson aims for 25 words, never more than 30. It
prefers verified causes/fixes, surprising constraints or failed approaches;
otherwise it records an important decision and its rationale. Done during a running
agent turn is skipped (`agent busy`), and a turn that starts during generation
interrupts it: a request with the session's ID could disturb that turn.

When a request starts, Pi shows `Generating afterword…`. The terminal tab shows
progress during generation in Kitty or when Pi's `terminal.showTerminalProgress`
is enabled. Set it to `false` to disable tab progress even in Kitty.
After SQLite commits a new note, Pi prints `Afterword saved (cost $…):` followed
by the exact note. On `/new`, the confirmation appears in the new session; on quit
it prints to the terminal.
Skipped or already-saved conversations produce neither message.

The request carries the whole session context, including thinking and images
(unless Pi blocks images). Request-time changes Pi makes for other extensions are
not applied: `context` and provider-payload hooks (including any redaction) and
hidden tool declarations; they can also cost a cache miss. A system prompt an
extension replaces for each run is sent like Pi does once a run has been seen since
the extension loaded or the last `/tree` navigation; before that, the recorded
system messages are sent.

A note over 30 words is never cut: the same conversation continues with the note and
a request to shorten it to at most 20 words, then 15 if it is still over 30. All
requests share one 20-second deadline. Empty, incomplete or still-oversized responses
are rejected.
Identical conversation text in the same session is recorded once, including Done
followed by `/new` or quit.

Reload, resuming or forking a session, delegated/review children, short conversations
and noninteractive runs do not generate notes. Crashes, SIGKILL, power loss or
terminal failure may prevent saving. Provider and database failures are not
retried; synchronous filesystem calls cannot be preempted by JavaScript timers.
Requests may incur provider charges outside Pi's main-turn usage totals.

### Fallback model

One session model can be excluded from writing afterwords. Press `s` in the list,
or run `/pi-afterword settings`, and pick an **Excluded model** and a **Fallback
model** from the models Pi has credentials for; `none` clears either. A virtual,
routed model can be excluded but cannot be the fallback. Both are
stored in the database's `settings` table and apply to all sessions.

When the session's model is the excluded one (exact `provider/id`), the fallback
model answers the same request instead. Pi shows `Generating afterword with
fallback model …`, and the saved note, its list entry and the session-file
diagnostics name the fallback. If no fallback is set, or it has no credentials or
fails, no note is saved (`fallback model unavailable` or `model error`): the
excluded model is never used.

The fallback receives the **whole session context** at its own provider. It cannot
reuse the excluded model's prompt cache, so expect to pay for the full input unless
the fallback has cached the same session itself. The session's thinking level
is requested; Pi maps it onto the levels the fallback supports, which can be higher
or lower.

### Reviewed marker

The database remembers the highest note ID already reviewed, so a later review can
skip older notes. The list footer shows the marker and how many notes are newer;
notes at or below it are labelled `reviewed`. Press `r` in the list and enter a
note ID to move the marker, or `0` to start fresh.

Scripts and agents read or set the same value in the `state` table:

```sql
SELECT * FROM afterwords WHERE id > COALESCE(
  (SELECT value FROM state WHERE key = 'reviewed_through'), 0);
INSERT INTO state (key, value) VALUES ('reviewed_through', 236)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value;
```

Databases from before 0.13.0 gain the table on the next save or `/pi-afterword`.

### Diagnostics

A failed save names its category, such as `note too long`, `timed out`,
`model error` or `database error`. Each generation also appends a `pi-afterword`
custom entry to the session file: outcome, trigger, task ID, session model, fallback model if used, total duration,
per-request duration, stop reason, word count and token usage with Pi's cost
estimate (including cache reads and writes), plus the failure category and up
to 200 characters of the database error or of a provider error on the first
request. Shortening requests carry the note, so their provider errors are logged by
category only. Entries never contain note text and are not sent to the model.

```sh
jq -c 'select(.customType == "pi-afterword") | .data' <session.jsonl>
```

## Storage and privacy

Notes live in `<Pi agent directory>/afterword/afterword.db`, normally
`~/.pi/agent/afterword/afterword.db`, using Node's built-in SQLite. No additional
service or runtime dependency is required. The directory and database use
owner-only permissions. Stop Pi sessions before backing up or moving the database.

The database is **local and unencrypted**. Notes and metadata (session ID,
conversation hash, project directory, model, excluded session model, thinking level, cost estimate, timestamp, trigger
and optional task ID) can contain sensitive project information despite the no-secrets instruction.
Session-file diagnostics can contain provider or database error text.
Generation sends the session's full context to its model provider again, as a
normal turn would; with a fallback model, to that model's provider instead.

## Development

```sh
npm ci --ignore-scripts
npm test
npm pack --dry-run --ignore-scripts
pi -e ./index.ts
```

Tests use the pinned Pi dev dependencies, temporary storage and a fake model;
no globally installed Pi, credentials, live services or model calls are required.
CI runs on Node 22.19 and 24. For running UI checks, use Xvfb, a private D-Bus
session and temporary app data; check regular/fullscreen modes, narrow terminals,
scrolling, details/back, resizing and `/reload`.

## Publishing

Merges to `main` run the test matrix, then publish new versions publicly with npm
provenance using trusted publishing (OIDC). Already-published versions are skipped;
registry/auth failures stop publication. Bump `package.json`, `package-lock.json`
and `CHANGELOG.md` together. No tag or npm token secret is required.

One-time setup:

1. After review and merge, authenticate with npm, run `npm ci --ignore-scripts`
   and `npm publish --access public` once to create the package.
2. In the npm package's **Settings → Trusted publishing**, configure GitHub
   Actions: owner `kvidzibo`, repository `pi-afterword`, workflow `publish.yml`,
   no environment, allowing direct `npm publish`.
3. Merge a version bump to exercise the trust relationship within npm's two-day
   validation window. Subsequent new-version merges publish automatically.

See [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/).
The `pi-package` keyword enables Pi gallery discovery after npm publication;
there is no separate Pi registry upload.
