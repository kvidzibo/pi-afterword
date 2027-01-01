# Changelog

## 0.19.0

- Ask before writing a lesson with the chat's own model when its last response is over 1 hour old. The prompt cache has expired by then, so the lesson costs the full input price: about $0.93 instead of $0.05 for a 116k-token Claude Opus chat. The question offers to skip, to use a cheaper model or to use the chat's own; no answer within 10 seconds skips.
- Add **Expired cache** (Ask, Skip or Use cheaper model), **Cheaper models** and **Default cheaper model** to `/pi-afterword settings`.
- Add `/pi-afterword skip` to turn the lesson off, or back on, for the current session.
- Say why a lesson was skipped.

## 0.18.5

- Make the `/pi-afterword` list respond instantly. Before, every screen update wrapped every saved note again, so with about 3,250 notes an arrow key took 0.2–0.3 seconds, and other screen activity kept a CPU core busy.

## 0.18.4

- Save the lesson when the terminal window closes or the computer shuts down. Before, Pi could exit before asking for it, or 5 seconds later without saving it. Nothing is shown while Pi waits for the lesson after a signal; if the terminal is still open, the saved note is printed as before.

## 0.18.2

- Ask the writer to answer without deliberating. Claude chats at `max` thinking waited a median of 8.6 seconds for a lesson, mostly for reasoning. The thinking level stays the same, so lessons still reuse the chat's prompt cache.

## 0.18.1

- Count only assistant turns made since Pi started. Before, resuming an old chat without a saved note and quitting wrote and paid for a note without any new work. After a crash or a failed note, a resumed chat also needs 10 new turns.

## 0.18.0

- Default to **Auto**: GPT-6.2 Sol Medium writes lessons for OpenAI Codex chats, and each other chat's own model and thinking level write its lessons. Codex lessons often missed their chat's prompt cache, and Sol costs less without it. Saved choices are kept; pick **Current** in `/pi-afterword settings` to follow every chat.
- Require 10 more assistant turns after a saved note before writing another in the same chat. Before, quitting after Pinote Done wrote and paid for a second note without any new work.

## 0.17.0

- Default to **Current**: each chat's own model and thinking level write its lessons, so they can reuse the chat's prompt cache. The default was GPT-6.2 Sol Medium. Saved choices are kept; pick a fixed model in `/pi-afterword settings`. Chats on Pi virtual models or OpenRouter routing aliases get no lesson unless a fixed model is chosen.
- Repeat the last chat request as other extensions' `context` hooks changed it, without hidden tool declarations. Before, extensions that change the prompt or tools could make a lesson miss the chat's prompt cache.
- Say in the save message when a lesson by the chat's own model missed the prompt cache, and log each such lesson's cache use to `~/.local/state/pi-afterword/`.

## 0.16.0

- Generate and shorten lessons with a dedicated model and thinking level, defaulting to GPT-6.2 Sol Medium. Full session context goes to the selected provider (OpenAI Codex by default), even for chats on other providers.
- Choose **Current** to follow each chat's model and thinking level, pick a fixed pair, or reset both defaults in `/pi-afterword settings`. Settings apply across sessions. Unavailable selections skip generation without falling back. Existing notes keep their original metadata.

## 0.15.0

- Show terminal tab progress while generating an afterword in Kitty or when Pi's terminal progress setting is enabled.

## 0.14.0

- Exclude one session model from writing afterwords and let a configurable fallback model write them instead: set both with `s` in `/pi-afterword` or `/pi-afterword settings`. Notes written by the fallback say so in the list, details and save messages; without a usable fallback no note is saved.

## 0.13.0

- Remember which notes have been reviewed: `/pi-afterword` shows the reviewed marker and the number of newer notes, labels reviewed notes, and `r` sets the marker to any note ID or back to 0.

## 0.12.0

- Save each note's cost estimate, including shortening requests, and show it when the note is saved and in `/pi-afterword`; older notes show `unknown`.

## 0.11.0

- Ask the session's own model what it learned, as one more question on the session's request with its thinking level, so providers can reuse the prompt cache; the exchange is never added to the session. Done during a running agent turn is skipped, and a turn starting during generation interrupts it.
- Shorten an overlong note in the same conversation, asking for at most 20 words and then 15; the 30-word limit is unchanged.
- Save the session's thinking level with each note, and log each request's token usage and cost estimate.

## 0.10.0

- Ask the model to shorten a note over 30 words, up to two more times, instead of discarding it; the prompt now aims for 25 words.
- Name the failure category when a note is not saved, and log each generation's outcome, timings and word counts to the session file.

## 0.9.0

- Show when afterword generation starts and print the saved note after a successful write.

## 0.8.0

- Save an afterword from the outgoing conversation on interactive `/new`, with the same eligibility and deduplication as quit.

## 0.7.0

- Show each afterword's generating model and thinking level beside its ID and date, and in details.
- Save generation thinking levels; automatically upgrade existing databases, leaving older levels unknown.

## 0.6.0

- First standalone Pi package, extracted without behavior changes from the local extension.
- Save one lesson of at most 30 words on interactive quit or successful Pinote Done after at least 10 agent turns.
- Browse saved notes with `/pi-afterword`; show the saved-note count at interactive startup.
