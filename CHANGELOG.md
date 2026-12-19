# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - 2026-12-18

### Added

- **Voice text cleaner (`paraLeer`)**: `/voz/decir` now cleans replies in two stages before synthesis and before the 4000-character cut. The client protects code fences (including unclosed ones), inline code, images, links and URLs; the host removes Markdown and whitelisted HTML tags, reads tables cell by cell, announces code blocks (`bloque de código` in Spanish, `code block` in other voices), keeps link and image text, replaces bare URLs and autolinks with "un enlace", decodes basic entities and drops closed `script`, `style`, `svg` and `math` blocks. Generics such as `List<T>` and `Promise<Input>` are preserved.
- **Spoken forms and symbols**: hours, dates, durations, phone numbers and multiplications are turned into words; phone groups are separated by periods for a longer pause. Ratios (`31/31`), symbols such as `=`, `+`, `×`, `%`, `→`, `—`, `/`, `\` and a lone `>`, and status words (`PASS`, `FAIL`, `OK`, `INFO`, `SKIP`, `WARN`/`WARNING`, `ERROR`) have Spanish readings; other voices use English symbol words and keep the status words. Inline code is protected; `|`, `/` and `\` become pauses, and repeated whitespace is collapsed. Windows paths, file names and function names are simplified for any voice; the Spanish dictionary turns technical names into plain words. If cleaning leaves nothing, a fixed fallback is spoken; empty request bodies get HTTP 400.

### Changed

- **Cancel (`✕`)**: now aborts an in-flight ASR request, discards a reply that was already detected but not yet read, and prevents the canceled phrase from being submitted. Starting again runs a single loop.
- **Muted microphone**: the loop now keeps polling `/voz/ultima` while muted, reads new final replies tracked by message `id` (with the index as fallback), and does not re-read older replies.
- **Barge-in**: no longer listens while the host is thinking, so a long task is not interrupted; it still listens while an answer is playing.
- **Hot configuration reload**: the client re-reads `/voz/config` about every 4 seconds, which re-reads `config.json`; sensitivity and voice changes apply to the next phrase without a page reload or harness restart.
- Default `minVozMs` lowered from 700 to 200 ms.

### Fixed

- The pill no longer stays on "Pensando…" forever: the host marks an assistant reply `final` only when the turn is complete, `/voz/ultima` returns `id` and `final`, and the client reads only final replies, comparing messages by `id` (index fallback) and requiring the text to be stable over several polls. The wait is capped at 30 minutes, each `/voz/ultima` read times out after 5 seconds, failures are shown in the pill, and a final reply that arrives after the cap is still read once. A host that does not return `final` is reported as `host sin reiniciar: /voz/ultima no devuelve final` instead of waiting 30 minutes.
- A silence now always closes the phrase; the loop no longer stays recording when too little voice was captured.
- Recordings longer than 30 seconds are discarded with a message instead of being sent truncated.
- CJK-only ASR hallucinations are now treated as empty and shown as "no entendí nada" instead of being submitted.

### Security

- All `/voz/*` endpoints now accept only loopback clients (`127.0.0.1`, `::1` and `::ffff:127.0.0.1`); other addresses get 403.
- `POST /voz/config` accepts only the eight editable keys. `asrUrl`, `pythonEdge` and `asrClaveEntorno` are file-only and can no longer be changed over HTTP.

## [1.0.0] - 2026-12-09

### Added

- First release: a hands-free voice loop for DSH 0.2.1-rc.2 with energy VAD, host-side conversation reading, DeepSeek ASR, edge-tts playback, configurable sensitivity, independent microphone and voice mute, barge-in, output-device selection and a small Spanish dictionary.
