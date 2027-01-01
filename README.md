# Pi Afterword

Save one durable lesson from a Pi conversation on `/new`, quit, or successful Pinote Done.
Browse saved notes across projects with **`/pi-afterword`**. Notes are local, not
automatically injected into future conversations.

[GitHub](https://github.com/kvidzibo/pi-afterword) ·
[Pi package gallery](https://pi.dev/packages)

## Install

Requires **Pi 1.5.0+** and **Node 22.19+**. Use Pi 1.6.0+ for built-in GPT-6.2
Sol support. Pinote is optional; its Done trigger requires pi-note 0.35.0+.

**Eligible sessions send their full context to the lesson model's provider**,
which by default is the chat's own. A fixed lesson model, or a cheaper model used when
the [prompt cache has expired](#expired-cache), can be on another provider.
Browsing saved lessons does not require credentials.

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
header shows the generating model, requested thinking level and Pi's cost
estimate for all requests behind the note. Older notes retain any fallback
labels and show `unknown` for missing thinking levels or costs.

Generation requires **10 assistant turns on the active branch**, including
tool-call responses and compacted turns, and 10 more after each saved note. Only
turns made since Pi started count, so a resumed chat needs 10 new ones. Eligible interactive quit (including
SIGTERM and closing the terminal), `/new` (outgoing session), and successful Pinote Done
ask the configured model (default: **GPT-6.2 Sol Medium for Codex chats, otherwise
the chat's own model and thinking level**) for a lesson. The request uses the
session's system prompt, tools, history and session ID plus one question.
The question and answer
are never added to the session. The lesson aims for 25 words, never more than 30. It
prefers verified causes/fixes, surprising constraints or failed approaches;
otherwise it records an important decision and its rationale. Done during a running
agent turn is skipped (`agent busy`), and a turn that starts during generation
interrupts it: a request with the session's ID could disturb that turn. `/tree`
navigation also interrupts it, so a lesson never counts for another branch.

When a request starts, Pi shows the lesson model and thinking level, except after SIGTERM or
closing the terminal: a failed write would make Pi exit before the lesson is saved. The terminal tab shows
progress during generation in Kitty or when Pi's `terminal.showTerminalProgress`
is enabled. Set it to `false` to disable tab progress even in Kitty.
After SQLite commits a new note, Pi prints `Afterword saved (cost $…):` followed
by the exact note. On `/new`, the confirmation appears in the new session; on quit
it prints to the terminal.
A lesson skipped for an expired cache or with `/pi-afterword skip` says
`Afterword skipped:` and why in the same place, once per response. Other skipped and
already-saved conversations show nothing.

`/pi-afterword skip` turns the lesson off for the current session, also after reloading
or resuming it, and stops one being written. Run it again to turn the lesson back on.

The request carries the whole session context, including thinking and images
(unless Pi blocks images). It repeats the last chat request as other extensions'
`context` hooks left it, without the tool declarations Pi hides, plus any newer
messages, so the chat's prompt cache still matches. Before the first request since
the extension loaded, compaction or `/tree` navigation, it uses the recorded session
instead. Provider-payload hooks (including any redaction they make) are not applied. A system prompt an
extension replaces for each run is sent like Pi does once a run has been seen since
the extension loaded or the last `/tree` navigation; before that, the recorded
system messages are sent.

A note over 30 words is never cut: the same conversation continues with the note and
a request to shorten it to at most 20 words, then 15 if it is still over 30. All
requests share one 20-second deadline, which starts after the expired-cache question if there is
one. On Pinote Done, which waits at most 25 seconds, the question and the requests together get 24. Empty, incomplete or still-oversized responses
are rejected.
Done followed by `/new` or quit records one note: another needs 10 more assistant
turns. A failed attempt does not count, so the next trigger tries again while Pi
stays open.

Reload, resuming or forking a session, delegated/review children, short conversations
and noninteractive runs do not generate notes. Crashes, SIGKILL, power loss or
terminal failure may prevent saving. Provider and database failures are not
retried; synchronous filesystem calls cannot be preempted by JavaScript timers.
Requests may incur provider charges outside Pi's main-turn usage totals.

### Lesson settings

Press `s` in the list or run `/pi-afterword settings`. Changes save immediately
for all projects and sessions in this Pi agent directory. They never change
your chat model or thinking level.

- **Model → Auto (default):** Use GPT-6.2 Sol Medium for OpenAI Codex chats and
  Current for all others. Codex lessons often miss their chat's prompt cache, and
  Sol costs less without it.
- **Model → Current:** Follow each chat's model and thinking level, so
  lessons can reuse the chat's prompt cache. The menu
  shows both current values. Afterword captures them when a lesson starts,
  so shortening uses the same pair even if you switch models in the meantime.
- **Fixed model:** Type to filter models with configured credentials. Changing
  models keeps the previous fixed thinking level if supported, otherwise it
  selects medium or the first supported level.
- **Thinking:** Choose a level supported by the fixed model. Non-reasoning
  models use `off`. In Auto and Current modes this row is set automatically.
- **Expired cache**, **Cheaper models** and **Default cheaper model:** See
  [Expired cache](#expired-cache).
- **Reset to defaults:** Restore Auto, and Ask with the initial cheaper models.

Pi virtual models and known OpenRouter routing aliases are excluded in every
mode. If the model, credentials or level are unavailable, Afterword skips
the lesson rather than switching models.
Old excluded and fallback model settings are ignored. A different chat model's
prompt cache cannot be reused; expect the full input cost unless the lesson model
has cached the same context.

When a lesson uses the chat's own model and thinking level but less than half of its first request
was cached, the save message ends with `Cache miss: only 2,000 of 100,002 tokens
were cached.` The lesson has been paid for by then; choose a fixed model if this keeps
happening. The line is left out when the cache was known to have expired. See [Diagnostics](#diagnostics) for the log.

### Expired cache

A lesson resends the whole chat, at the full input price once the prompt cache has
expired. Afterword assumes that when the chat's own model would write the lesson
and the last completed response is over 1 hour old. Pi's cache warming counts as use. The hour is fixed: Pi's
own cache lifetime setting is often shorter than what providers keep. **Expired cache** sets what happens then:

- **Ask (default):** Choose between skipping, each cheaper model and the chat's own model,
  with Pi's price for reading the context once. Lesson output and shortening add to that.
  Escape or 10 seconds without an answer skips. After Ctrl+D or `/quit` the question appears
  in the terminal, below Pi's closed screen. Closing the terminal or SIGTERM skips.
- **Skip:** Never write these lessons.
- **Use cheaper model:** Use the default cheaper model without asking, also when the
  terminal closes. If it is unavailable, the lesson is skipped.

**Cheaper models** are the ones Ask offers, initially Claude Sonnet 5.6 (Claude Bridge, or Anthropic
without it) and GPT-6.2 Sol. They use medium thinking, or the first level they support;
the chat's own model is listed once, with the lesson's thinking level.
**Default cheaper model** comes first in the question. Auto picks the first one from
the chat's provider, counting Claude Bridge and Anthropic as one.

Chats whose lesson another model writes, such as a fixed one, are never asked about. A skip
holds until the chat's next response: Done followed by quit does not ask again. An answer
covers one lesson; if that fails, the next trigger asks again.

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
custom entry to the session file: outcome, trigger, task ID, session model, requested writer and thinking level, total duration,
per-request duration, stop reason, word count and token usage with Pi's cost
estimate (including cache reads and writes), the reason for a skip, the idle time, setting and answer
for an expired cache, plus the failure category and up
to 200 characters of the database error or of a provider error on the first
request. Shortening requests carry the note, so their provider errors are logged by
category only. Entries never contain note text and are not sent to the model.

Lessons written with the chat's own model and thinking level also add one line, hit or miss, to
`~/.local/state/pi-afterword/cache-YYYY-MM.jsonl` (or under `$XDG_STATE_HOME`):
session ID, trigger, model, thinking level, cached and total input tokens, and cost.

```sh
jq -c 'select(.customType == "pi-afterword") | .data' <session.jsonl>
```

## Storage and privacy

Notes live in `<Pi agent directory>/afterword/afterword.db`, normally
`~/.pi/agent/afterword/afterword.db`, using Node's built-in SQLite. No additional
service or runtime dependency is required. The directory and database use
owner-only permissions. Stop Pi sessions before backing up or moving the database.

The database is **local and unencrypted**. Notes and metadata (session ID,
conversation hash, project directory, model, thinking level, cost estimate, timestamp, trigger
and optional task ID) can contain sensitive project information despite the no-secrets instruction.
Session-file diagnostics can contain provider or database error text.
Generation sends the full context to the selected lesson provider, even when
the chat runs locally or uses a different provider.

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
