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

Only the last `role === 'assistant'` message **with text** is used, and the client
speaks it only once the host marks it `final` (the turn has ended). Verified
against a real session of 697 messages. Submitting still works from the client with
`inputActions.setDraft()` + `submit()`.

## Features

- **Hands-free loop** with energy VAD that adapts to the room noise, so muttering
  to yourself does not trigger it.
- **Configurable sensitivity**: live level meter, in dBFS, with a threshold line and
  a *Suggest* button that sets the threshold above your own noise floor. The sliders
  save themselves 400 ms after you stop moving them; the panel also keeps a
  **Guardar** button.
- **Two independent silences**: mute the **microphone** (it stops listening but keeps
  reading replies) and mute the **voice** (keeps working, answers in writing).
- **Barge-in**: with the microphone on, speak over a playing answer and it stops and listens again. It
  deliberately does **not** listen while the agent is thinking, so a long task is
  never cut in half.
- **Cancellable**: **✕** cuts the sentence that is playing, closes the microphone and
  stops waiting for the reply; pressing the label again starts one loop, not two.
- **Output device selector** (`setSinkId`), so audio goes to your headphones and not
  to the default speakers.
- **Speaks like a person**: times, dates, durations, phone numbers and
  multiplications are turned into words; Markdown and HTML are stripped, tables are
  read by cells, code blocks are announced instead of read, Windows paths become file
  and folder, URLs become "un enlace", and symbols and technical words are spoken
  (`31/31 PASS` → "31 de 31 aprobado") ([details](#numbers-names-and-markdown)).
- **Non-invasive UI**: a small pill you can drag anywhere; the conversation and the
  reasoning stay visible the whole time.
- **Spanish-first, not Spanish-only**: any edge-tts voice and any
  DeepSeek-compatible ASR endpoint can be configured in `config.json` (the ⚙ panel
  only edits the four sensitivity sliders).

## Numbers, names and markdown

The cleaning happens in two stages. The **client** (`limpiarParaVoz`) no longer strips
Markdown: it protects code blocks (fences of ```` ``` ```` or `~~~`, also unclosed),
inline code, images, links and URLs with placeholders, applies the dictionary and the
number/date/phone rules only with a Spanish voice, and restores what it protected. The
**host** runs `paraLeer` in `lib/index.js` inside `/voz/decir`, before synthesis and
before the 4000-character cut: it removes Markdown and HTML, reads tables, announces
code blocks and turns symbols and technical words into speech. With a Spanish voice
(`voz` starting with `es`, the default), figures are turned into words:

| In the reply | Read aloud |
|---|---|
| `15:45` | las quince cuarenta y cinco |
| `9:00` | las nueve en punto |
| `13:05` / `13:10` | las trece y cinco / las trece diez |
| `12:00` / `13:00` | las doce del mediodía / las trece en punto |
| `00:00` / `00:30` | las doce de la noche / las doce y media de la noche |
| `7:30 pm` | las siete y media de la tarde |
| `9:00 am` / `9:00 pm` | las nueve de la mañana / las nueve de la noche |
| `12:00 am` / `12:30 pm` | las doce de la noche / las doce y media de la tarde |
| `00:01:30` | un minuto y medio |
| `01:02:03` | una hora, dos minutos y tres segundos |
| `9/12/2026`, `2026-12-09`, `9-12-2026` | el nueve de diciembre de dos mil veintiséis |
| `9/12/26` | el nueve de diciembre de dos mil veintiséis |
| `9/12/86` | el nueve de diciembre de mil novecientos ochenta y seis |
| `+58 412-1234567` | más cinco ocho. cuatro uno dos. uno dos tres cuatro cinco seis siete |
| `2 * 3` | 2 por 3 |

The rules behind it:

- **Hours**: `HH:MM`, 24-hour or with `am`/`pm` (also `a.m.`/`p.m.`). An exact hour
  says "en punto", `:15` "y cuarto", `:30` "y media"; minutes below 10 take "y" and
  the rest are read straight (`13:10` → "las trece diez"). `00:00` and `24:00` are
  "las doce de la noche", `12:00` is "las doce del mediodía". With `am`/`pm`: morning,
  except 12 am ("de la noche"); with `pm` it is "de la tarde" up to 7 and "de la
  noche" from 8, and 12 pm is "del mediodía" on the hour and "de la tarde" otherwise.
  An impossible time (`24:30`) is left as it is. The full stop of `pm.` is kept, so
  two sentences do not run together.
- **Durations**: `HH:MM:SS` is read as a duration, never as a clock time
  (`00:01:30` → "un minuto y medio"). The rule runs before the hour one.
- **Dates**: `d/m/yyyy`, ISO `yyyy-mm-dd` and `d-m-yyyy`. A two-digit year below 30
  becomes 20xx and from 30 upwards 19xx (`26` → 2026, `86` → 1986). When the second
  number is above 12 the two are swapped (`9/13/2026` → 13 September). An impossible
  date (`32/12/2026`) is left as it is, and the dot is never used as a date
  separator.
- **Phone numbers**: they need the leading `+`. Each group is spelled digit by digit
  and the groups are separated by a **period**, not a comma: measured on the audio, a
  comma leaves ~0.30 s of pause and the groups run together, a period ~0.91 s and
  they are understood. Spaces, dots, hyphens and parentheses separate groups, so
  `+1 (555) 123-4567` works too.
- **Multiplication**: only the asterisk changes; the digits stay digits
  (`2 * 3` → "2 por 3", `2*3` and `2 * 3 * 4` included).
- **Markdown and HTML**: bold, italics, headings, quotes, bullets, numbered lists and
  horizontal rules are removed. `[text](url)` becomes `text`, `![alt](img)` becomes
  `alt`, and a bare URL (`http://`, `https://`, `www.`) or autolink (`<https://…>`,
  `<mailto:…>`, `<a@b.com>`) is read "un enlace". Tables are read row by row: cells
  separated by commas, with a full stop at the end unless the row already ends in
  punctuation; the dash row is skipped and the pipes disappear. HTML tags from a
  whitelist (including `script`, `style`, `html`, `head`, `body`, `meta`, `link`, `svg`
  and `math`), with their attributes (also booleans such as `disabled`, `autofocus` and
  `playsinline`), and `<!-- … -->` comments are removed; the content of `script`,
  `style`, `svg` and `math` is not read when the block is closed (an unclosed opening
  tag is just removed and the text after it is kept). One-letter tags (`a`, `b`, `i`,
  `p`, `q`, `s`, `u`) are removed only when they have a matching closing tag: `List<b>`
  and `List<a>` are kept (a lone `<b>` too), and `<u>hola</u>` or `<s>adiós</s>` are
  cleaned. Basic entities (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&nbsp;`,
  `&#39;`, `&apos;`) are decoded. Generics and expressions that are not tags (`<T>`,
  `List<T>`, `si a <b y c> d`) are kept; a lone `>` becomes "mayor que" (or "greater
  than" with an English voice).
- **Tags glued to an identifier**: a whitelisted tag glued to a letter, digit or `_`
  with no closing tag is kept (`texto<input autofocus> Hola` and `a<br>Hola` keep the
  tag); that is the price of not eating `Promise<Input>` or `List<Data>`. By contrast, a
  generic with a space before `<` (`Promise <Input>`) is cleaned as a tag, leaving
  `Promise`.
- **Code**: a code block (fences of ```` ``` ```` or `~~~`, also unclosed) is announced
  as "bloque de código" (Spanish voice) or "code block" (any other voice) instead of
  being read; inline code keeps its text (including `_`, `[ ]`, `*`, `#` and `<b>`),
  except `|`, which becomes a pause, repeated whitespace, which is collapsed, and
  **every** `/` and `\`, which also become a pause and not only in paths: `a/b` → "a b",
  `https://ejemplo.com/a/b` → "https: ejemplo.com a b", `\d+` → "d+" and `9/12/2026` →
  "9 12 2026". Example: `cliente/index.js` → "cliente index.js".
- **Symbols and technical words (Spanish voice)**: `31/31` → "31 de 31",
  `=` → "igual a", `+` → "más", `×` → "por", `%` → "por ciento", `→` → "a"; `—`, `–`
  and `·` become a comma; `/` and `\` become a pause; a lone `>` becomes "mayor que".
  `PASS` → "aprobado", `FAIL` → "falló", `OK` → "correcto", `INFO` → "información",
  `SKIP` → "omitido", `WARN`/`WARNING` → "aviso", `ERROR` → "error", whole words only
  (`todo` is not touched). Example: `31/31 PASS — U4 incluido` → "31 de 31 aprobado,
  U4 incluido".
- **What is kept**: dates (the host protects `dd/mm/yyyy`; a Spanish client has already
  spoken them in words), times, `N s`, `U4`, quotes and accents. With a non-Spanish
  voice the symbols use English words (`of`, `equals`, `plus`, `times`, `percent`,
  `to`, `greater than`), technical words stay as `PASS`/`FAIL`, and the block label is
  localized: "bloque de código" with a Spanish voice and "code block" with any other
  voice. The comma from `—`, `–` and `·`, and the pauses from `/` and `\`, are the same
  in any voice.
- **Fallback and cut**: if cleaning leaves nothing (for example, a reply that was only
  `<b></b>` or markup) but the original text was not empty, the fallback "Te lo dejo
  escrito en el chat." is read (English: "I left it in the chat."). A body that is
  empty or only whitespace gets 400 from `/voz/decir`. The 4000-character cut is applied
  to the cleaned text.
- **Paths and names**: a Windows path becomes the file and its folder
  (`C:\proyecto\notas\TAREAS.md` → "TAREAS en notas"). A small dictionary turns
  technical names into plain words, outside protected code spans and blocks; it replaces
  whole words only, so `myconfig.json` is not broken and is read as "el archivo
  myconfig".
- **Any other voice**: the dictionary and all the Spanish number, date, time, phone and
  multiplication rules are skipped, so figures stay figures. The host still applies the
  English symbol words above, and `2 * 3` then loses the asterisk ("2 3"). Paths, file
  names and functions are still cleaned.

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
setx DEEPSEEK_API_KEY "sk-..."   # Windows: new processes only, so restart the harness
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

The ⚙ panel writes four of the eight keys: `umbralVoz`, `minVozMs`, `silencioMs` and
`umbralInterrupcion`. `interrupcionMs`, `graciaMs`, `esperaSinVozMs` and `voz` are
also accepted by `POST /voz/config` but have no control in the panel, so in practice
they are edited in the file. The loop re-reads `config.json` every ~4 s (it asks
`GET /voz/config`, which re-reads the file), so a value changed by hand applies to the
next phrase without reloading the page, and without restarting the harness.

| Key | Default | Meaning |
|---|---|---|
| `umbralVoz` | `0.03` | RMS above which you are considered to be talking (slider range 0.005–0.2; *Suggest* clamps to 0.008–0.2) |
| `minVozMs` | `200` | sustained voice before a phrase is accepted; low on purpose, because the transcription — not the duration — decides what is real (slider 200–2000; below 200 only by editing the file) |
| `silencioMs` | `1000` | silence that closes the phrase (slider 400–4000) |
| `umbralInterrupcion` | `0.06` | RMS to interrupt a playing answer (slider 0.02–0.3; the effective one is always ≥ `umbralVoz × 1.1`) |
| `interrupcionMs` | `450` | how long that has to last |
| `graciaMs` | `700` | grace period at the start of playback, so it does not cut itself |
| `esperaSinVozMs` | `12000` | stop waiting for voice, say so, and keep listening |
| `voz` | `es-VE-SebastianNeural` | any edge-tts voice, e.g. `en-US-AvaNeural` |
| `pythonEdge` | `""` | Python interpreter with `edge-tts`; empty = `EDGE_TTS_PYTHON`, then `python` on Windows and `python3` elsewhere |
| `asrUrl` | `https://api.deepseek.com/v1/tools/asr` | any DeepSeek-compatible ASR endpoint |
| `asrClaveEntorno` | `DEEPSEEK_API_KEY` | environment variable holding the key |

`asrUrl`, `pythonEdge` and `asrClaveEntorno` are **file-only**: `POST /voz/config`
ignores them, because letting a local caller repoint `asrUrl` would hand over your
API key. Change them in `config.json`; they are picked up on the next config read
(at most ~4 s while the loop runs, and always before the next phrase), so no restart
is needed.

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
| **🎤 / 🚫** | microphone off: it stops listening (and keeps reading replies). While it reads with the microphone off it does not open the barge-in monitor, so an answer cannot be cut by voice in that state |
| **🔊 / 🔇** | voice off: it keeps working, answers in writing |
| **✕** | ends the loop: cuts the sentence being played, closes the microphone and stops waiting for the reply; it also drops a late reply already detected but not yet read. Starting again runs one loop, not two |
| `Guardar` / `Cerrar` | inside the ⚙ panel: save now / close the panel |

Next to the label there is a small detail line with what is happening ("te escucho",
"transcribiendo…", "no te oí: acerca el micrófono o baja el umbral").

The dot: green listening, red recording, amber thinking, blue speaking, grey
microphone off, bright red error, dim grey stopped.

Drag it anywhere by the background or by the detail text (the label is a button, so
pressing it toggles the loop). The position is remembered in `localStorage`
(`voz-pos`) and the ⚙ panel travels with it. If you lose it:
`localStorage.removeItem('voz-pos')` in the browser console.

With the microphone muted the pill turns grey and keeps polling every 1200 ms: it
reads any final reply that appears **after** you muted it, and does not re-read the
older ones. It compares the message `id` (falling back to `indice`), so two identical
answers in a row are both read and a compaction that moves the index does not confuse
it.

## HTTP routes

Registered on the harness web server. **They are not authenticated.** Each handler
only accepts requests whose remote address is loopback (`127.0.0.1`, `::1` and the
mapped `::ffff:127.0.0.1`) and answers `403` with
`{"error":"solo desde esta maquina"}` to any other address. There is no token and no
`Host` check, so any process on this machine can call them; anything that reaches
them through a local reverse proxy also arrives as loopback. Keep the harness bound
to loopback.

| Route | Method | Body | Returns |
|---|---|---|---|
| `/voz/prueba` | GET | — | diagnostics: sessions, last messages |
| `/voz/ultima` | GET | `?sessionId=` (optional; defaults to the newest session) | `{ sesion, texto, indice, total, id, final }` |
| `/voz/asr` | POST | raw WAV | `{ text, bytes }` |
| `/voz/decir` | POST | `{ text, voz? }` | `audio/mpeg` |
| `/voz/config` | GET | — | `{ config, ruta }` |
| `/voz/config` | POST | the eight editable keys | `{ ok, config, ruta }` (writes `config.json`) |

The `id` identifies the message and `final` marks the end of the turn; the client
only reads replies marked final.

`POST /voz/config` accepts `umbralVoz`, `minVozMs`, `silencioMs`,
`umbralInterrupcion`, `interrupcionMs`, `graciaMs`, `esperaSinVozMs` and `voz`, and
silently ignores any other key; a numeric key given something that is not a number is
dropped, so `NaN` never reaches the file.

Limits and errors: `/voz/asr` answers `400` for a body under 1000 bytes and `500`
when no key is found; `/voz/decir` cleans the text with `paraLeer` and then silently
truncates it to 4000 characters (it answers `400` without `text` or with only
whitespace); `/voz/ultima` answers `404` with
`{"error":"sin sesion"}` when there is no session; any method other than GET or POST
on `/voz/config` gets `405`. Request bodies over 32 MiB (ASR), 1 MiB (`decir`) or
64 KiB (`config`) are refused with `500`.

The client polls every 500 ms (800 ms after a failed poll), compares the message
`id` (falling back to `indice`) rather than the text — so an answer identical to the
previous one is still detected and a compaction that moves the index does not confuse
it — and accepts it once the host marks it `final` and the same id and text come back
in four polls (the first sets the mark and the next three confirm it; about 1.5 s from
the first). At startup it reads a base; if it cannot, it shows `Error` with
`base pendiente: …` and retries every 1.5 s instead of listening or watching for replies.
Before submitting it reads a reliable base from `/voz/ultima` (up to three tries); if it
cannot, it sends nothing and shows the error. It gives up the wait after 1800 s (30 min),
shows `Error` with `sin respuesta`, and returns to listening, but it keeps watching and reads a late
final response once when it arrives. If the host does not return `final` at all (an old
host that was not restarted), it does not wait 30 min: it shows `host sin reiniciar:
/voz/ultima no devuelve final` and keeps retrying. Each `/voz/ultima` request has a 5 s
timeout; after five consecutive failures it shows the reason and returns to listening.

## Troubleshooting

**The pill does not appear.** The client bundle is cached aggressively: the harness
serves it with `Cache-Control: public, max-age=31536000, immutable` and a `rev` that
only changes when the harness restarts. Restart the harness; if it still does not
show, clear the cache *and close the tab* (the installed Chrome app also keeps a
service worker).

**It appears but never answers.** Check `GET /voz/ultima`: it must return a
non-empty `texto` with `final: true`; text without `final` is not read. A 404 with
`{"error":"sin sesion"}` only means there is no session yet; if the answer is HTML
instead of JSON, the host half did not load — the host `.js` is only read at startup,
so restart the harness. A missing `final` field means the host was not restarted: the
pill says `host sin reiniciar: /voz/ultima no devuelve final`.

**It answers but you hear nothing.** `POST /voz/decir` with `{"text":"hello"}`. If it
fails, `python -m edge_tts` is not installed in the interpreter the harness uses, or
`pythonEdge` points nowhere. When `/voz/decir` fails, the reply is not marked as read:
the client shows `Error` with the reason and retries it on the next loop (listening again
or with the microphone muted).

**It talks to itself / cuts the answer.** Raise `umbralInterrupcion`, or `graciaMs`:
with speakers instead of headphones this is the usual cause. Remember that the
effective threshold is `max(umbralInterrupcion, umbralVoz × 1.1)`, so once `umbralVoz`
is above `umbralInterrupcion / 1.1` (0.055 with the defaults) it is the voice
threshold that decides, and raising `umbralInterrupcion` alone does nothing.

**It wakes up when I mutter.** Raise `umbralVoz` with the meter in front of you, or
press *Suggest* while speaking softly.

**A phrase is thrown away.** Past 30 s of voice the recording is discarded with "fue
demasiado larga: habla en trozos" instead of being sent in half; below `minVozMs` it
is discarded as "fue muy corto: repite la frase"; after `esperaSinVozMs` (12 s) of
silence it says "no te oí: acerca el micrófono o baja el umbral" and keeps listening,
and an empty transcription shows "no entendí nada". A transcription made only of CJK
characters with no Latin letters (the usual ASR hallucination on silence) is treated
as empty and shows the same message.

### Bluetooth headsets and dictation quality

If the microphone is a Bluetooth headset, Windows drops it to the phone profile (HFP):
narrowband, mono, ~16 kHz and less level. That single cause gives two symptoms.
**Quality**: final consonants are the first thing to go — saying **"entiendes"** can
arrive as **"entiende"**, and **"veintiséis"** as **"veintitrés"**. **Level**: phrases
arrive cut in half, so a paragraph cannot be dictated in one go: with less level the
voice detector falls below its threshold, decides you have gone quiet and closes the
phrase early. It is neither the plugin nor the recognizer — the audio already leaves
the headset poor.

**Ten-second check**: say a word that ends in *s* ("entiendes", "sabes") and read the
transcription. If the *s* is missing, the problem is the capture, not the recognition.
With a separate microphone "entiendes" arrived complete.

**Fix**: make the computer's built-in microphone (or a separate, non-Bluetooth one) the
default input — Settings → System → Sound → Input — and keep the Bluetooth headset for
listening only. The plugin always records from the default microphone, so there is
nothing to change inside it.

**If phrases still stop halfway**: in the ⚙ panel, lower `umbralVoz` (more sensitive)
or raise `silencioMs` (wait longer before closing the phrase).

The headset can still be used to hear the answer: the output is chosen in the ⚙ panel.

## Credits

The client-side patterns (composer slot registration, the VAD idea) were learned by
reading [`@gz2016/dsh-plugin-voice-loop`](https://github.com/ZG2017/dsh-plugin-voice-loop)
(MIT). This plugin is an independent implementation with a different design: the host
reads the conversation, the client only captures, submits and plays.

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for the release history.

## License

MIT © Jealmen
