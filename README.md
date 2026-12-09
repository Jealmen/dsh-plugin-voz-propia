# dsh-plugin-voz-propia

Hands-free voice mode for **DeepSeek Harness** (`dsh`) on **0.2.1-rc.2**.

Speak, and the agent answers out loud. One click to start; after that it is
talk → answer → listen again, with no buttons in between.

```
mic ──▶ VAD on energy ──▶ POST /voz/asr (DeepSeek) ──▶ setDraft + submit
                                                             │
   speaker ◀── POST /voz/decir (edge-tts) ◀── poll /voz/ultima ◀┘
```

## Why it exists

On DSH `0.2.1-rc.2` the client view loses its session object: the component
registered on the composer receives **`session: null`**
([upstream report](https://github.com/ZG2017/dsh-plugin-voice-loop/issues/2)).
Any plugin that looks for the reply in the browser therefore never speaks — the
UI stays on "thinking" forever.

This plugin takes the opposite road: **the host reads the conversation**, using the
service that still has it.

```js
ctx.get('sessions').get(sessionId).deriveMessages()   // Message[]
```

Only the last `role === 'assistant'` message **with text** is used. Verified
against a real session of 697 messages. Submitting still works from the client with
`inputActions.setDraft()` + `submit()`.

## Features

- **Hands-free loop** with energy VAD that adapts to the room noise, so muttering
  to yourself does not trigger it.
- **Configurable sensitivity**: live level meter, in dBFS, with a threshold line and
  a *Suggest* button that sets the threshold above your own noise floor. The sliders
  save themselves 400 ms after you let go; the panel also keeps a **Guardar** button.
- **Two independent silences**: mute the **microphone** (it stops listening but keeps
  reading replies) and mute the **voice** (keeps working, answers in writing).
- **Barge-in**: speak over a playing answer and it stops and listens again. It
  deliberately does **not** listen while the agent is thinking, so a long task is
  never cut in half.
- **Cancellable**: **✕** cuts the sentence that is playing, closes the microphone and
  stops waiting for the reply.
- **Output device selector** (`setSinkId`), so audio goes to your headphones and not
  to the default speakers.
- **Speaks like a person**: times (`15:45` → "las quince cuarenta y cinco"), dates (`9/12/2026` → "el nueve de diciembre de dos mil veintiséis"), phone numbers in groups, and `2 * 3` as "2 por 3"; markdown, tables, code, Windows paths and URLs are never
  read out loud, and a small dictionary turns technical names into plain words.
  With a non-Spanish voice the dictionary is skipped and only paths, file names and
  functions are cleaned.
- **Non-invasive UI**: a small pill you can drag anywhere; the conversation and the
  reasoning stay visible the whole time.
- **Spanish-first, not Spanish-only**: any edge-tts voice and any
  DeepSeek-compatible ASR endpoint can be configured in `config.json` (the ⚙ panel
  only edits the sensitivity settings).

## Requirements

| Thing | Why |
|---|---|
| DSH `0.2.1-rc.2` (web profile) | Uses `sessions.deriveMessages()` and the `conversation.input.left` slot |
| Node 22+ | It is what `engines` declares; the host is ESM (`import.meta.url`) and uses global `fetch`, `FormData` and `Blob` |
| pnpm | `dsh plugin` shells out to pnpm, and says so if it is missing |
| Python 3 with [`edge-tts`](https://pypi.org/project/edge-tts/) | Free TTS, no key |
| A DeepSeek API key | Speech recognition (`ASR`) |

## Install

### 1. Before installing

```bash
pnpm --version                  # must answer: `dsh plugin` needs pnpm on PATH
python -m pip install edge-tts  # in the interpreter the harness will use
```

Put the key in the **harness** environment: it is read per request, not copied.

```powershell
setx DEEPSEEK_API_KEY "sk-..."   # Windows: applies to new shells
```
```bash
export DEEPSEEK_API_KEY=sk-...   # bash/zsh
```

If you prefer another variable, change `asrClaveEntorno` in `config.json`; DSH's own
`credentials` service is used as a fallback.

### 2. Add the plugin

```bash
# from a local checkout
dsh plugin --profile web add file:/absolute/path/to/dsh-plugin-voz-propia
```

On Windows the spec takes forward slashes: `'file:C:/ruta/al/voz-plugin'`.

Straight from GitHub — **only once the repository is published**. Today
`github:Jealmen/dsh-plugin-voz-propia` does not exist, so this command fails with a
404:

```bash
dsh plugin --profile web add github:Jealmen/dsh-plugin-voz-propia
```

If the installer refuses because of the version guard, allow that exact version:

```bash
dsh plugin --profile web allow-version dsh-plugin-voz-propia@<version> \
  --dsh-version 0.2.1-rc.2 --accept-risk
```

Take `<version>` from what the installer prints. The exemption is granted per exact
package and DSH version, so a hardcoded number goes stale on the next release.

### 3. Check and restart

The package declares `dsh.bundle.patch`, so it is installed as a profile layer; make
sure `dsh-plugin-voz-propia` ends up in `dsh.profile.bundles` of
`~/.dsh/profiles/web/package.json`.

Then **restart the harness** and reload the page. A pill appears at the bottom left,
starting on `Hablar`.

To remove it: delete `dsh-plugin-voz-propia` from `dsh.profile.bundles` and run
`dsh plugin --profile web remove dsh-plugin-voz-propia`; restart afterwards.

## Configure

Settings live in `config.json` **inside the installed package**:

```
~/.dsh/profiles/web/node_modules/dsh-plugin-voz-propia/config.json
%USERPROFILE%\.dsh\profiles\web\node_modules\dsh-plugin-voz-propia\config.json   (Windows)
```

It is created on first save, and `GET /voz/config` returns its path as `ruta`.
Reinstalling the plugin replaces that directory, so keep a copy of the values you
have tuned.

The ⚙ panel writes the sensitivity keys; the rest are file-only. The loop re-reads
`config.json` every ~4 s, so a value changed by hand (or with a slider) applies
without reloading the page.

| Key | Default | Meaning |
|---|---|---|
| `umbralVoz` | `0.03` | RMS above which you are considered to be talking (slider range 0.005–0.2; *Suggest* clamps to 0.008) |
| `minVozMs` | `200` | sustained voice before a phrase is accepted; low on purpose, because the transcription — not the duration — decides what is real (slider 200–2000) |
| `silencioMs` | `1000` | silence that closes the phrase (slider 400–4000) |
| `umbralInterrupcion` | `0.06` | RMS to interrupt a playing answer (slider 0.02–0.3; always ≥ `umbralVoz × 1.1`) |
| `interrupcionMs` | `450` | how long that has to last |
| `graciaMs` | `700` | grace period at the start of playback, so it does not cut itself |
| `esperaSinVozMs` | `12000` | give up waiting for voice and keep listening |
| `voz` | `es-VE-SebastianNeural` | any edge-tts voice, e.g. `en-US-AvaNeural` |
| `pythonEdge` | `""` | Python interpreter with `edge-tts`; empty = `EDGE_TTS_PYTHON`, then `python` on Windows and `python3` elsewhere |
| `asrUrl` | `https://api.deepseek.com/v1/tools/asr` | any DeepSeek-compatible ASR endpoint |
| `asrClaveEntorno` | `DEEPSEEK_API_KEY` | environment variable holding the key |

`asrUrl`, `pythonEdge` and `asrClaveEntorno` are **file-only**: `POST /voz/config`
does not accept them, because letting a local caller repoint `asrUrl` would hand over
your API key. Change them in `config.json` and restart the harness.

The API key is **never** stored by the plugin: it is read from the environment (or
from DSH's own `credentials` service).

## The pill

```
● Activo   ⚙  🎤  🔊  ✕
```

With the loop off only `● Hablar ⚙` is drawn: the 🎤, 🔊 and ✕ buttons appear when
you start it.

| Control | What it does |
|---|---|
| label | starts / stops the loop. It reads `Hablar` when stopped, then `Activo`, `Escuchando…`, `Pensando…`, `Hablando…`, `Sin micrófono` or `Error` |
| **⚙** | sensitivity, live meter, output device |
| **🎤 / 🚫** | microphone off: it stops listening (and keeps reading replies) |
| **🔊 / 🔇** | voice off: it keeps working, answers in writing |
| **✕** | ends the loop **and what it is doing**: cuts the sentence being played, closes the microphone and stops waiting for the reply. Starting again runs one loop, not two |
| `Guardar` / `Cerrar` | inside the ⚙ panel: save now / close the panel |

Under the label there is a small detail line with what is happening ("te escucho",
"transcribiendo…", "no te oí: acerca el micrófono o baja el umbral").

The dot: green listening, red recording, amber thinking, blue speaking, grey
microphone off, bright red error, dim grey stopped.

Drag it anywhere by the background or by the detail text (the label is a button, so
pressing it toggles the loop). The position is remembered in `localStorage`
(`voz-pos`) and the ⚙ panel travels with it. If you lose it:
`localStorage.removeItem('voz-pos')` in the browser console.

With the microphone muted the pill turns grey and keeps polling every 1200 ms: it
reads any reply that appears **after** you muted it, and does not re-read the older
ones.

## HTTP routes

Registered on the harness web server. **They are not authenticated.** Each handler
only accepts requests whose remote address is loopback (`127.0.0.1`, `::1` and the
mapped `::ffff:127.0.0.1`) and answers `403` with `{"error":"solo desde esta maquina"}`
to any other origin. There is
no token. So on a machine where the harness is reachable from the network, so are
these routes: keep the bind address on loopback.

| Route | Method | Body | Returns |
|---|---|---|---|
| `/voz/prueba` | GET | — | diagnostics: sessions, last messages |
| `/voz/ultima` | GET | `?sessionId=` (optional; defaults to the newest session) | `{ sesion, indice, texto, total }` |
| `/voz/asr` | POST | raw WAV | `{ text, bytes }` |
| `/voz/decir` | POST | `{ text, voz? }` | `audio/mpeg` |
| `/voz/config` | GET | — | `{ config, ruta }` |
| `/voz/config` | POST | the eight client settings | `{ ok, config, ruta }` (writes `config.json`) |

Limits and errors: `/voz/asr` answers `400` for a body under 1000 bytes and `500`
when no key is found; `/voz/decir` answers `400` without `text` and silently
truncates it to 4000 characters; `/voz/ultima` answers `404` with
`{"error":"sin sesion"}` when there is no session; any method other than GET or POST
on `/voz/config` gets `405`. Request bodies over 32 MiB (ASR), 1 MiB (`decir`) or
64 KiB (`config`) are refused.

The client polls every 500 ms (800 ms after a failed poll), compares the message
`indice` rather than the text — so an answer identical to the previous one is still
detected — and accepts it after three polls in a row with the same index (about
1.5 s). It gives up after 180 s without a new reply.

## Troubleshooting

**The pill does not appear.** The client bundle is cached aggressively: the harness
serves it with `Cache-Control: public, max-age=31536000, immutable` and a `rev` that
only changes when the harness restarts. Restart the harness; if it still does not
show, clear the cache *and close the tab* (the installed Chrome app also keeps a
service worker).

**It appears but never answers.** Check `GET /voz/ultima`: it must return a
non-empty `texto`. A 404 with `{"error":"sin sesion"}` only means there is no session
yet; if the answer is HTML instead of JSON, the host half did not load — the host
`.js` is only read at startup, so restart the harness.

**It answers but you hear nothing.** `POST /voz/decir` with `{"text":"hello"}`. If it
fails, `python -m edge_tts` is not installed in the interpreter the harness uses, or
`pythonEdge` points nowhere.

**It talks to itself / cuts the answer.** Raise `umbralInterrupcion` or `graciaMs`;
with speakers instead of headphones this is the usual cause.

**It wakes up when I mutter.** Raise `umbralVoz` with the meter in front of you, or
press *Suggest* while speaking softly.

**A phrase is thrown away.** Past 30 s the recording is discarded with "fue demasiado
larga: habla en trozos" instead of being sent in half; below `minVozMs` it is
discarded as "fue muy corto: repite la frase".

## Credits

The client-side patterns (composer slot registration, the VAD idea) were learned by
reading [`@gz2016/dsh-plugin-voice-loop`](https://github.com/ZG2017/dsh-plugin-voice-loop)
(MIT). This plugin is an independent implementation with a different design: the host
reads the conversation, the client only captures, submits and plays.

## License

MIT © Jealmen
