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

Only the last `role === 'assistant'` message is used. Verified against a real
session of 697 messages. Submitting still works from the client with
`inputActions.setDraft()` + `submit()`.

## Features

- **Hands-free loop** with energy VAD that adapts to the room noise, so muttering
  to yourself does not trigger it.
- **Configurable sensitivity**: live level meter, in dBFS, with a threshold line and
  a *Suggest* button that sets the threshold above your own noise floor.
- **Two independent silences**: mute the **microphone** (it stops listening but keeps
  reading replies) and mute the **voice** (keeps working, answers in writing).
- **Barge-in**: speak over a playing answer and it stops and listens again.
- **Output device selector** (`setSinkId`), so audio goes to your headphones and not
  to the default speakers.
- **Speaks like a person**: markdown, tables, code, Windows paths and URLs are never
  read out loud, and a small dictionary turns technical names into plain words.
- **Non-invasive UI**: a small pill you can drag anywhere; the conversation and the
  reasoning stay visible the whole time.
- **Spanish-first, not Spanish-only**: any edge-tts voice and any
  DeepSeek-compatible ASR endpoint can be configured.

## Requirements

| Thing | Why |
|---|---|
| DSH `0.2.1-rc.2` (web profile) | Uses `sessions.deriveMessages()` and the `conversation.input.left` slot |
| Node 22+ | `fetch`, `FormData`, `Blob` in the host |
| Python 3 with [`edge-tts`](https://pypi.org/project/edge-tts/) | Free TTS, no key |
| A DeepSeek API key | Speech recognition (`ASR`) |

## Install

```bash
# from a local checkout
dsh plugin --profile web add file:/absolute/path/to/dsh-plugin-voz-propia

# or straight from GitHub
dsh plugin --profile web add github:Jealmen/dsh-plugin-voz-propia
```

If the installer refuses because of the version guard, allow it explicitly:

```bash
dsh plugin --profile web allow-version dsh-plugin-voz-propia@1.0.0 \
  --dsh-version 0.2.1-rc.2 --accept-risk
```

The package declares `dsh.bundle.patch`, so it is installed as a profile layer; make
sure `dsh-plugin-voz-propia` ends up in `dsh.profile.bundles` of
`~/.dsh/profiles/web/package.json`.

Then **restart the harness** and reload the page. A pill appears at the bottom left.

## Configure

Settings live in `config.json`, next to the plugin, and are created on first save.
The panel (`⚙`) writes the sensitivity ones for you.

| Key | Default | Meaning |
|---|---|---|
| `umbralVoz` | `0.03` | RMS above which you are considered to be talking (0.008–0.2) |
| `minVozMs` | `200` | sustained voice before a phrase is accepted; deliberately low, because the transcription — not the duration — decides what is real |
| `silencioMs` | `1000` | silence that closes the phrase |
| `umbralInterrupcion` | `0.06` | RMS to interrupt a playing answer (always ≥ `umbralVoz × 1.1`) |
| `interrupcionMs` | `450` | how long that has to last |
| `graciaMs` | `700` | grace period at the start of playback, so it does not cut itself |
| `esperaSinVozMs` | `12000` | give up waiting for voice and keep listening |
| `voz` | `es-VE-SebastianNeural` | any edge-tts voice, e.g. `en-US-AvaNeural` |
| `pythonEdge` | `""` | Python interpreter with `edge-tts`; empty = `EDGE_TTS_PYTHON`, then `python` |
| `asrUrl` | `https://api.deepseek.com/v1/tools/asr` | any DeepSeek-compatible ASR endpoint |
| `asrClaveEntorno` | `DEEPSEEK_API_KEY` | environment variable holding the key |

The API key is **never** stored by the plugin: it is read from the environment (or
from DSH's own `credentials` service).

## The pill

```
● Activo   ⚙  🎤  🔊  ✕
```

| Control | What it does |
|---|---|
| label | starts / stops the loop |
| **⚙** | sensitivity, live meter, output device |
| **🎤 / 🚫** | microphone off: it stops listening (and keeps reading replies) |
| **🔊 / 🔇** | voice off: it keeps working, answers in writing |
| **✕** | stop everything |

Drag it anywhere by its body; the position is remembered. If you lose it:
`localStorage.removeItem('voz-pos')` in the browser console.

## HTTP routes

Registered on the harness web server, so they need the harness token like any
other route.

| Route | Method | Body | Returns |
|---|---|---|---|
| `/voz/prueba` | GET | — | diagnostics: sessions, last messages |
| `/voz/ultima` | GET | `?sessionId=` | `{ sesion, indice, texto, total }` |
| `/voz/asr` | POST | raw WAV | `{ text, bytes }` |
| `/voz/decir` | POST | `{ text, voz? }` | `audio/mpeg` |
| `/voz/config` | GET / POST | settings | `{ config, ruta }` |

## Troubleshooting

**The pill does not appear.** The client bundle is cached aggressively: the harness
serves it with `Cache-Control: public, max-age=31536000, immutable` and a `rev` that
only changes when the harness restarts. Restart the harness; if it still does not
show, clear the cache *and close the tab* (the installed Chrome app also keeps a
service worker).

**It appears but never answers.** Check `GET /voz/ultima`: it must return a
non-empty `texto`. If it returns 404, the host half did not load — the host `.js` is
only read at startup, so restart the harness.

**It answers but you hear nothing.** `POST /voz/decir` with `{"text":"hello"}`. If it
fails, `python -m edge_tts` is not installed or `pythonEdge` points nowhere.

**It talks to itself / cuts the answer.** Raise `umbralInterrupcion` or `graciaMs`;
with speakers instead of headphones this is the usual cause.

**It wakes up when I mutter.** Raise `umbralVoz` with the meter in front of you, or
press *Suggest* while speaking softly.

## Credits

The client-side patterns (composer slot registration, the audio worklet/VAD
approach) were learned by reading
[`@gz2016/dsh-plugin-voice-loop`](https://github.com/ZG2017/dsh-plugin-voice-loop)
(MIT). This plugin is an independent implementation with a different design: the
host reads the conversation, the client only captures, submits and plays.

## License

MIT © Jealmen
