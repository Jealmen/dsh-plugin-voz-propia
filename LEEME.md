# Plugin de voz propio para DSH

Manos libres en el harness: hablas, se transcribe, el agente responde **y suena**.
Interfaz discreta (una pastilla abajo a la izquierda), sin tapar la conversación.

Probado con JM el 8 de diciembre de 2026 en DSH 0.2.1-rc.2.

## Por qué existe

El plugin de la comunidad `@gz2016/dsh-plugin-voice-loop` está escrito para
`0.2.1-alpha.2`. En `rc.2` la vista del cliente recibe **`props.session = null`**,
así que el plugin puede *enviar* (usa `inputActions`) pero **no puede leer la
respuesta**: se queda en «pensando» para siempre y nunca habla. No es un fallo de
configuración ni de voz; es una incompatibilidad estructural.

La solución: **leer la conversación desde el host**, que sí la tiene.

```js
ctx.get('sessions').get(sessionId).deriveMessages()   // Message[]
// se toma el último con role === 'assistant'
```

Comprobado con una sesión real: 697 mensajes y la última respuesta correcta.

## Piezas

| Fichero | Qué hace |
|---|---|
| `lib/index.js` | Host: rutas de ASR, TTS y lectura de la respuesta |
| `cliente/index.js` | Cliente: pastilla, micrófono, VAD y bucle |
| `cordis.patch.yml` | Capa de bundle: registra el plugin por nombre |
| `package.json` | `main`, `exports['./client']` y `dsh.{client,bundle}` |

## Rutas del host

| Ruta | Método | Entrada | Salida |
|---|---|---|---|
| `/voz/prueba` | GET | — | diagnóstico: sesiones y últimos mensajes |
| `/voz/ultima` | GET | `?sessionId=` (opcional) | `{ sesion, indice, texto, total }` |
| `/voz/asr` | POST | WAV crudo (cuerpo) | `{ text, bytes }` |
| `/voz/decir` | POST | `{ text, voz? }` | `audio/mpeg` |

Sin `sessionId`, `/voz/ultima` usa la última sesión de `sessions.list()`.

| Ruta | Método | Entrada | Salida |
|---|---|---|---|
| `/voz/config` | GET | — | `{ config, ruta }` |
| `/voz/config` | POST | `{ umbralVoz?, minVozMs?, … }` | `{ ok, config }` (escribe `config.json`) |

Los ajustes viven en `config.json`, junto al plugin, y **sobreviven a los reinicios**.

## Sensibilidad (panel ⚙)

En la pastilla, `⚙` abre el panel:

- **Medidor en vivo**: barra verde con tu nivel real y una raya roja en el umbral.
  Debajo, los dBFS del nivel, del umbral y de la media.
- **Sugerir**: pone el umbral tres veces por encima del nivel medio. Habla bajito,
  pulsa, listo.
- **Se guarda solo** (400 ms después de mover un deslizador). No hay que pulsar
  «Guardar»; antes se olvidaba y el ajuste se perdía.
- **Salida**: elige los auriculares o los altavoces. Un `<audio>` normal suena en el
  dispositivo predeterminado de Windows, **no** en el que JM tenga elegido; esto usa
  `setSinkId` y recuerda la elección en `localStorage` (`voz-salida-nombre`).

### La pastilla

```
● Activo   ⚙  🎤  🔊  ✕
```

| Botón | Qué hace |
|---|---|
| Texto (`Activo`, `Escuchando…`) | Enciende o apaga el bucle |
| **⚙** | Panel de sensibilidad y salida de audio |
| **🎤 / 🚫** | Apaga **solo el micrófono**: no oye ni transcribe. Con el micrófono apagado **sigue leyendo** las respuestas que aparezcan (si JM escribe o dicta), que es justo lo que hace falta al hablar con otra persona |
| **🔊 / 🔇** | Apaga **solo la voz**: sigue trabajando, contesta por escrito |
| **✕** | Apaga todo |

La pastilla es **arrastrable** (cursor de mano): se agarra por el texto o el fondo y se
suelta donde no estorbe. La posición se guarda en `localStorage` (`voz-pos`) y el panel
`⚙` viaja con ella. Si se pierde: `localStorage.removeItem('voz-pos')` en la consola.

Colores del punto: verde escuchando, rojo grabando, ámbar pensando, azul hablando,
gris micrófono apagado, rojo error.

### Lo que nunca se lee en voz alta

Antes de sintetizar se limpia el texto: negritas, cursivas, código, viñetas, tablas,
títulos y enlaces. Las **rutas de Windows** se convierten en algo natural
(`C:\Users\JM\rea\TAREAS.md` → «TAREAS.md en rea») y las URL en «un enlace». Si tras
limpiar no queda nada (una respuesta que era solo una tabla), dice «te lo dejo
escrito en el chat» en vez de quedarse muda.

Valores de referencia medidos en casa de JM (diciembre de 2026):

| Ajuste | Valor | dBFS | Por qué |
|---|---|---|---|
| `umbralVoz` | 0,083 | −22 | deja pensar en voz alta sin despertarse |
| `minVozMs` | 700 | — | voz sostenida, no un golpe de ruido |
| `silencioMs` | 1600 | — | cierra la frase con comodidad, sin cortar en las pausas |
| `umbralInterrupcion` | 0,090 | −21 | **siempre ≥ umbralVoz × 1,1** (atado en el código) |

Si hay que alzar la voz para que te oiga, baja `umbralVoz` a ~0,05 y sube `minVozMs`
a 900: mismo efecto sin exigir volumen.

## Cómo funciona el bucle

1. **Micrófono**: `getUserMedia` + `ScriptProcessorNode`, PCM a 16 kHz mono.
2. **VAD por energía** (v2, deliberadamente sordo a la voz baja): umbral
   `max(0.02, ruido*4 + 0.006)` — unos −34 dBFS; cierra la frase tras 1,0 s de
   silencio y exige **500 ms de voz sostenida**; tope de 30 s.
3. **Transcribir**: `POST /voz/asr` → DeepSeek ASR (clave desde
   `DEEPSEEK_API_KEY` o el servicio `credentials`).
4. **Enviar**: `inputActions.setDraft(texto)` + `inputActions.submit()`.
5. **Leer la respuesta**: se sondea `/voz/ultima` cada 500 ms; se da por buena
   cuando el texto se repite **dos sondeos seguidos** (así no se lee a medias
   mientras el agente aún escribe).
6. **Hablar**: `POST /voz/decir` → edge-tts (`es-VE-SebastianNeural`) → `Audio`.
7. **Volver a escuchar** automáticamente.

### Barge-in (hablarle encima)

Se abre un segundo micrófono, ligero, durante dos momentos:

- **Mientras piensa**: si hablas 450 ms seguidos, abandona la espera y te escucha.
  Mi respuesta llega igual al chat, pero no se lee.
- **Mientras habla**: si hablas 450 ms, corta el audio (`pause()`) y vuelve a
  escuchar.

Umbral de interrupción `0.055`, con 700 ms de gracia al empezar a reproducir para
no cortarse con su propia voz por los altavoces. Si algún día se corta solo, sube
`UMBRAL_INTERRUPCION`; si no te hace caso al interrumpir, bájalo.

## Instalación y **reinstalación tras un cambio**

El perfil guarda una **copia** del plugin (no un enlace), así que editar el fuente
no basta:

```powershell
$src = 'C:\Users\JM\Documents\Programas\EXE\voz-plugin'
$dst = 'C:\Users\JM\.dsh\profiles\web\node_modules\dsh-plugin-voz-propia'
Copy-Item "$src\cliente\index.js" "$dst\cliente\index.js" -Force   # casi siempre basta
Copy-Item "$src\lib\index.js" "$dst\lib\index.js" -Force           # solo con el harness PARADO
```

`lib/index.js`, `package.json` y `cordis.patch.yml` están **bloqueados** mientras el
harness corre: para copiarlos hay que pararlo antes (o reiniciar y copiar en el
hueco). Después, reiniciar el harness: el `rev` del bundle cambia en cada arranque y
el navegador pide el código nuevo solo.

Para instalarlo desde cero:

```powershell
node "C:\Users\JM\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh\lib\bin.js" `
  plugin --profile web add 'file:C:/Users/JM/Documents/Programas/EXE/voz-plugin'
```

Queda en `dsh.profile.bundles` del perfil web. Para desactivarlo, quítalo de esa
lista (el paquete puede seguir instalado).

## Trampas que costaron horas (leer antes de tocar nada)

1. **El cliente de un plugin no se recarga por sí solo.** El harness sirve los
   bundles con `Cache-Control: public, max-age=31536000, immutable`, aunque el `rev`
   sí cambia en cada arranque del harness: basta **reiniciar** para que el navegador
   pida el código nuevo. Si alguna vez no lo pide, borra la caché **y cierra la
   pestaña**; con la app instalada de Chrome hay además un *service worker*.
2. **El host tampoco se recarga.** El `cordis.patch.yml` sí se relee en caliente,
   pero un `.js` ya importado no: hay que reiniciar el harness de verdad.
3. **No mandes sondas con `content-type: application/json` a otro puerto.** Chrome
   hace una petición previa de CORS que un servidor casero no contesta, y la
   petición real nunca sale. Usa `text/plain` + `mode:'no-cors'` o `sendBeacon`.
4. **PowerShell 5.1 no tiene `? :`** (ternario) y `$t[1..4] = $nuevo` falla por
   tamaño. Usa `if/else` y reconstruye el array completo.

## Pendiente (mejoras, no fallos)

- **Barge-in mientras piensa: descartado a propósito** (decisión de JM, 8/dic/2026).
  Durante el «pensando» el micrófono queda suelto, para no interrumpir la tarea a
  mitad. Solo se puede interrumpir encima de la voz que está sonando.
- **Elegir voz y velocidad** desde Ajustes (hoy fijo en `es-VE-SebastianNeural`).
- **Indicador de nivel** del micrófono en la pastilla.
- El plugin de la comunidad (`@gz2016/dsh-plugin-voice-loop`) se queda **instalado a
  propósito, pero desactivado**: sirve de referencia para estudiar cómo registra el
  botón en el compositor, el AudioWorklet y el barge-in. Quitarlo es quitar
  `@gz2016/dsh-plugin-voice-loop` de `dsh.profile.bundles` en el `package.json` del
  perfil web (ya está quitado) y, si se quiere el paquete fuera, `dsh plugin remove`.
- Carpetas temporales de Chrome usadas para probar (`perfil-dsh`, `perfil-dsh2`,
  `perfil-dsh3`, `perfil-dsh4` en `...\EXE\voz\`): se pueden borrar.
### Nombres técnicos, dichos en llano

Antes de sintetizar hay un **diccionario** que traduce lo que no se debe deletrear:

| Aparece | Se dice |
|---|---|
| `lib/index.js` | la parte del servidor |
| `cliente/index.js` | la parte de la pantalla |
| `sessions.deriveMessages()` | la función que lee la conversación |
| `inputActions` | el envío del mensaje |
| `config.json` | el archivo de ajustes |
| `getUserMedia` / `setSinkId` | el acceso al micrófono / la elección de la salida |
| `host` / `frontend` / `backend` | el servidor / la interfaz / el motor |
| `ASR` / `TTS` / `VAD` | el reconocimiento de voz / la síntesis de voz / la detección de voz |

Además, cualquier `algo.js` se lee como «el archivo algo», cualquier `algo()` como
«la función algo», y los paréntesis cortos se leen como inciso (y se quitan si
repiten algo ya dicho). Para añadir palabras, editar `DICCIONARIO` en
`cliente/index.js` y copiar el archivo al perfil.
