// Plugin de voz propio para DSH (host).
//
// Por que existe: el plugin de la comunidad (dsh-plugin-voice-loop) se escribio para
// DSH 0.2.1-alpha.2 y en rc.2 la vista del cliente recibe `session: null`, asi que no
// puede leer la respuesta del agente ni, por tanto, hablar. Este plugin lee la
// conversacion DESDE EL HOST, que si tiene el servicio `sessions` con `deriveMessages()`
// (comprobado: 697 mensajes de una sesion real).
//
// Rutas (mismo servidor web del harness):
//   GET  /voz/prueba?sessionId=...   diagnostico: sesiones y ultimos mensajes
//   GET  /voz/ultima?sessionId=...   { indice, id, texto, total, final } de la ultima respuesta
//   POST /voz/asr                    WAV crudo -> { text }        (DeepSeek ASR)
//   POST /voz/decir                  { text, voz } -> audio/mpeg  (edge-tts)
//   GET  /voz/config                 ajustes del cliente (umbral, tiempos, voz)
//   POST /voz/config                 guarda ajustes en config.json del plugin

import { spawn } from 'node:child_process'
import { readFile, unlink, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

export const name = 'voz-propia'
export const inject = ['webServer', 'sessions']

// Nada de rutas de esta maquina en el codigo: el interprete de Python se resuelve en
// este orden -> config.json (pythonEdge) > variable de entorno EDGE_TTS_PYTHON > "python".
const ASR_URL_POR_DEFECTO = 'https://api.deepseek.com/v1/tools/asr'

// Ajustes por defecto. Se pueden cambiar desde la pastilla (⚙) y se guardan en
// config.json junto al plugin, asi que sobreviven a los reinicios.
const CONFIG_POR_DEFECTO = {
  umbralVoz: 0.03, // RMS minimo para considerar que le hablas
  minVozMs: 200, // ms de voz sostenida antes de aceptar la frase
  silencioMs: 1000, // silencio que cierra la frase
  umbralInterrupcion: 0.06, // RMS para cortarle cuando habla o piensa
  interrupcionMs: 450,
  graciaMs: 700,
  esperaSinVozMs: 12000,
  voz: 'es-VE-SebastianNeural', // cualquier voz de edge-tts; en ingles, p.ej. en-US-AvaNeural
  pythonEdge: '', // ruta al python con edge-tts instalado; vacio = buscarlo
  asrUrl: ASR_URL_POR_DEFECTO, // endpoint compatible con DeepSeek ASR
  asrClaveEntorno: 'DEEPSEEK_API_KEY', // nombre de la variable con la clave
}

let RUTA_CONFIG = join(process.cwd(), 'config.json')
try { RUTA_CONFIG = join(dirname(fileURLToPath(import.meta.url)), '..', 'config.json') } catch (e) {}

let configActual = { ...CONFIG_POR_DEFECTO }

async function cargarConfig() {
  try {
    const texto = await readFile(RUTA_CONFIG, 'utf8')
    const guardado = JSON.parse(texto)
    configActual = { ...CONFIG_POR_DEFECTO, ...guardado }
  } catch (e) {
    configActual = { ...CONFIG_POR_DEFECTO }
  }
  return configActual
}

// Claves que el cliente puede cambiar por HTTP. asrUrl, pythonEdge y asrClaveEntorno
// quedan FUERA a proposito: con /voz/config sin autenticar, permitirlas dejaba que
// cualquiera apuntara el ASR a su servidor y se llevara la clave en el Bearer.
const CLAVES_EDITABLES_POR_HTTP = [
  'umbralVoz', 'minVozMs', 'silencioMs', 'umbralInterrupcion',
  'interrupcionMs', 'graciaMs', 'esperaSinVozMs', 'voz',
]

async function guardarConfig(cambios) {
  const limpio = {}
  for (const clave of CLAVES_EDITABLES_POR_HTTP) {
    if (cambios[clave] === undefined) continue
    const valor = CONFIG_POR_DEFECTO[clave]
    const convertido = typeof valor === 'number' ? Number(cambios[clave]) : String(cambios[clave])
    if (typeof valor === 'number' && !Number.isFinite(convertido)) continue // nada de NaN en el archivo
    limpio[clave] = convertido
  }
  configActual = { ...configActual, ...limpio }
  await writeFile(RUTA_CONFIG, JSON.stringify(configActual, null, 2), 'utf8')
  return configActual
}

/** Las rutas de voz solo atienden peticiones de la propia maquina. */
function esLocal(req) {
  const direccion = String((req.socket && req.socket.remoteAddress) || '')
  return direccion === '127.0.0.1' || direccion === '::1' || direccion === '::ffff:127.0.0.1'
}

// ---------------------------------------------------------------- utilidades

function json(res, estado, datos) {
  const cuerpo = JSON.stringify(datos)
  res.writeHead(estado, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(cuerpo)
}

async function leerCuerpo(req, limiteBytes = 32 * 1024 * 1024) {
  const trozos = []
  let total = 0
  for await (const t of req) {
    total += t.length
    if (total > limiteBytes) throw new Error('cuerpo demasiado grande')
    trozos.push(t)
  }
  return Buffer.concat(trozos)
}

/** Texto plano de un mensaje del LLM, sea cual sea la forma de su contenido. */
function textoDeMensaje(m) {
  if (!m) return ''
  if (typeof m.content === 'string') return m.content
  const partes = Array.isArray(m.content) ? m.content : []
  let salida = ''
  for (const p of partes) {
    if (!p) continue
    if (typeof p === 'string') { salida += p; continue }
    if ((p.kind === 'text' || p.type === 'text') && typeof p.text === 'string') {
      salida += (salida ? '\n' : '') + p.text
      continue
    }
    if (typeof p.content === 'string') salida += (salida ? '\n' : '') + p.content
  }
  return salida
}

// Palabras tecnicas que suenan raras si se leen tal cual en una tabla o un log.
const PALABRAS_TECNICAS = {
  pass: 'aprobado',
  fail: 'falló',
  ok: 'correcto',
  info: 'información',
  skip: 'omitido',
  warn: 'aviso',
  warning: 'aviso',
  error: 'error',
}

// F1/B1/B2: etiquetas HTML reales. Las de una letra (a, b, i, p, q, s, u) se
// tratan aparte: solo se quitan si hay pareja de apertura/cierre.
const ATRIBUTOS_HTML = "(?:\\s+(?:[A-Za-z_:][\\w:.-]*\\s*=\\s*(?:\"[^\"]*\"|'[^']*'|[^\\s\"'=<>`]+)|(?:disabled|checked|selected|hidden|readonly|multiple|required|open|controls|autoplay|loop|muted|novalidate|async|defer|autofocus|playsinline|allowfullscreen|reversed|default)))*"
const ETIQUETAS_HTML = new RegExp(
  '</?(?:abbr|address|area|article|aside|audio|base|bdi|bdo|blockquote|body|br|button|canvas|caption|cite|code|col|colgroup|data|datalist|dd|del|details|dfn|dialog|div|dl|dt|em|embed|fieldset|figcaption|figure|footer|form|h[1-6]|head|header|hgroup|hr|html|iframe|img|input|ins|kbd|label|legend|li|link|main|map|mark|menu|meta|meter|nav|noscript|object|ol|optgroup|option|output|param|picture|pre|progress|rp|rt|ruby|samp|script|search|section|select|slot|small|source|span|strong|style|sub|summary|sup|svg|math|table|tbody|td|template|textarea|tfoot|th|thead|time|title|tr|track|ul|var|video|wbr)(?![\\w-])' + ATRIBUTOS_HTML + '\\s*\\/?>',
  'gi',
)
/** B1: quita etiquetas de una letra solo si hay pareja; `List<b>` queda intacto. */
function quitarEtiquetasDeUnaLetra(texto) {
  const re = new RegExp(
    '<(/)?([abipqsu])(?![\\w-])' + ATRIBUTOS_HTML + '\\s*(/)?>',
    'gi',
  )
  const pilas = { a: [], b: [], i: [], p: [], q: [], s: [], u: [] }
  const quitar = []
  let m
  while ((m = re.exec(texto)) !== null) {
    const cierre = m[1] === '/'
    const etiqueta = m[2].toLowerCase()
    const autocierre = m[3] === '/'
    if (cierre) {
      const abre = pilas[etiqueta].pop()
      if (abre) {
        quitar.push([abre.inicio, abre.fin])
        quitar.push([m.index, re.lastIndex])
      }
    } else if (!autocierre) {
      pilas[etiqueta].push({ inicio: m.index, fin: re.lastIndex })
    }
  }
  if (!quitar.length) return texto
  quitar.sort((x, y) => x[0] - y[0])
  let salida = ''
  let pos = 0
  for (const [inicio, fin] of quitar) {
    if (inicio > pos) salida += texto.slice(pos, inicio)
    if (fin > pos) pos = fin
  }
  return salida + texto.slice(pos)
}

/**
 * B2/F1: el contenido de script/style/svg/math no se lee cuando hay cierre.
 * Si no hay cierre, NO se consume el resto: la etiqueta de apertura se quita
 * después por la whitelist y el texto siguiente se conserva.
 */
function quitarBloquesMudos(texto) {
  let t = texto
  for (const etiqueta of ['script', 'style', 'svg', 'math']) {
    const cerrado = new RegExp('<' + etiqueta + '(?![\\w-])' + ATRIBUTOS_HTML + '\\s*/?>[\\s\\S]*?<\\/' + etiqueta + '\\s*>', 'gi')
    t = t.replace(cerrado, ' ')
  }
  return t
}

/**
 * P2: la whitelist no se come genéricos como Promise<Input>. Si el "<" está
 * pegado a un identificador, solo se trata como HTML si hay un cierre </tag>;
 * si no, se conserva. Un tag real suelto (<br>, <input>) sí se limpia.
 */
function quitarEtiquetasHtml(texto) {
  return texto.replace(ETIQUETAS_HTML, (m, offset) => {
    if (m.startsWith('</')) return ' '
    if (offset > 0 && /[A-Za-z0-9_]/.test(texto[offset - 1])) {
      const nombre = (m.match(/^<([A-Za-z][\w-]*)/) || [])[1]
      if (nombre) {
        const cierre = new RegExp('</' + nombre + '\\s*>', 'i')
        if (!cierre.test(texto.slice(offset + m.length))) return m
      }
    }
    return ' '
  })
}

/**
 * Texto listo para leer en voz alta: quita Markdown y traduce simbolos y palabras
 * tecnicas. Las tablas se leen como filas de celdas separadas por comas (sin los
 * separadores |---|) y los bloques de codigo se sustituyen por "bloque de codigo".
 */
/**
 * Quita enlaces e imágenes Markdown conservando su texto. El parser aguanta
 * corchetes anidados en el texto y paréntesis anidados en la URL; un regex
 * ingenuo dejaba restos de URL.
 */
function quitarEnlacesMarkdown(texto) {
  let salida = ''
  let i = 0
  while (i < texto.length) {
    const imagen = texto[i] === '!' && texto[i + 1] === '['
    const abre = imagen ? i + 1 : i
    if (texto[abre] === '[') {
      let j = abre + 1
      let nivel = 1
      while (j < texto.length && nivel > 0) {
        if (texto[j] === '\\') { j += 2; continue }
        if (texto[j] === '[') nivel += 1
        else if (texto[j] === ']') nivel -= 1
        if (nivel > 0) j += 1
      }
      if (nivel === 0 && texto[j + 1] === '(') {
        let k = j + 2
        let nivelP = 1
        while (k < texto.length && nivelP > 0) {
          if (texto[k] === '\\') { k += 2; continue }
          if (texto[k] === '(') nivelP += 1
          else if (texto[k] === ')') nivelP -= 1
          if (nivelP > 0) k += 1
        }
        if (nivelP === 0) {
          salida += texto.slice(abre + 1, j)
          i = k + 1
          continue
        }
      }
    }
    salida += texto[i]
    i += 1
  }
  return salida
}

/**
 * Texto listo para leer en voz alta: quita Markdown y traduce simbolos y palabras
 * tecnicas. Las tablas se leen como filas de celdas separadas por comas (sin los
 * separadores |---|) y los bloques de codigo se sustituyen por "bloque de codigo".
 * `voz` decide el idioma: las sustituciones españolas solo se aplican si empieza
 * por "es"; para el resto se usan equivalentes ingleses (en-US, etc.).
 */
export function paraLeer(texto, voz) {
  const original = String(texto == null ? '' : texto)
  let t = original
  const vozNorm = String(voz || '').trim().toLowerCase()
  const es = !vozNorm || vozNorm.startsWith('es')
  const marcaCodigo = es ? 'bloque de código' : 'code block'

  // Bloques de codigo: no se lee el codigo, solo una marca breve (idioma de la voz).
  t = t.replace(/```[\s\S]*?```/g, ' ' + marcaCodigo + ' ')
  t = t.replace(/~~~[\s\S]*?~~~/g, ' ' + marcaCodigo + ' ')
  t = t.replace(/```[\s\S]*$/g, ' ' + marcaCodigo + ' ')
  t = t.replace(/~~~[\s\S]*$/g, ' ' + marcaCodigo + ' ')

  // F2: codigo en linea ANTES de HTML/entidades/markdown. Se guarda sin pipes
  // (pausa) ni barras, para no decir «barra» al leer rutas; se restaura al final.
  const codigos = []
  t = t.replace(/`([^`\n]*)`/g, (m, contenido) => {
    codigos.push(
      contenido
        .replace(/\\\|/g, ' ')
        .replace(/\|/g, ' ')
        .replace(/[\\/]/g, ' '),
    )
    return `\u0001I${codigos.length - 1}\u0001`
  })

  // Fechas protegidas: 9/12/2026 no es "9 de 12/2026". Se restauran al final.
  const fechas = []
  t = t.replace(/\b\d{1,4}\/\d{1,2}\/\d{1,4}\b/g, (m) => {
    fechas.push(m)
    return `\u0001F${fechas.length - 1}\u0001`
  })

  // B2: quitar bloques mudos antes de decodificar entidades (un &lt;/script&gt;
  // dentro del codigo no debe cerrar antes de tiempo).
  t = quitarBloquesMudos(t)

  // F3: entidades basicas antes de autolinks/etiquetas, y una sola vez.
  t = t.replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/gi, (m, entidad) => {
    const e = entidad.toLowerCase()
    if (e === 'nbsp') return ' '
    if (e === 'amp') return '&'
    if (e === 'lt') return '<'
    if (e === 'gt') return '>'
    if (e === 'quot') return '"'
    if (e === '#39' || e === 'apos') return "'"
    return m
  })

  // F1: autolinks antes de HTML; no se leen como etiquetas.
  t = t.replace(/<https?:\/\/[^>\s]+>/gi, ' un enlace ')
  t = t.replace(/<mailto:[^>\s]+>/gi, ' un enlace ')
  t = t.replace(/<[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}>/g, ' un enlace ')

  // HTML real: primero bloques mudos (script/style/svg/math), comentarios,
  // etiquetas de una letra solo si hay pareja, y la lista blanca con atributos.
  t = quitarBloquesMudos(t)
  t = t.replace(/<!--[\s\S]*?-->/g, ' ')
  t = quitarEtiquetasDeUnaLetra(t)
  t = quitarEtiquetasHtml(t)

  // Pipes escapados: tampoco son separadores de celda.
  t = t.replace(/\\\|/g, '\u0003')

  // Enlaces e imagenes de Markdown; una URL suelta no se lee.
  t = quitarEnlacesMarkdown(t)
  t = t.replace(/https?:\/\/\S+/g, ' un enlace ')
  t = t.replace(/\bwww\.\S+/g, ' un enlace ')

  // Por lineas: tablas, separadores, titulos, citas y viñetas.
  const lineas = t.split(/\r?\n/)
  const salida = []
  for (const linea of lineas) {
    if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(linea)) continue // --- / *** / ___
    const recortada = linea.trim()
    // Solo es tabla si empieza y acaba en |, o si es una fila separadora.
    // Una prosa con un | suelto no se trata como tabla.
    const esTabla = recortada.includes('|') && (
      (recortada.startsWith('|') && recortada.endsWith('|')) ||
      (/^[\s|:-]+$/.test(recortada) && /-/.test(recortada))
    )
    if (esTabla) {
      const celdas = linea.split('|')
        .map((c) => c.trim())
        .filter((c) => c && !/^:?-{2,}:?$/.test(c))
      if (celdas.length) {
        const fila = celdas.join(', ')
        salida.push(/[.!?;:]$/.test(fila) ? fila : fila + '.')
      }
      continue
    }
    let l = linea
    l = l.replace(/^\s{0,3}#{1,6}\s*/, '') // titulos
    l = l.replace(/^\s*(?:>\s?)+/, '') // citas
    l = l.replace(/^\s*[-*+]\s+/, '') // viñetas
    l = l.replace(/^\s*\d+[.)]\s+/, '') // listas numeradas
    salida.push(l)
  }
  t = salida.join(' ')
  t = t.replace(/\u0003/g, ' ')

  // Marcas de Markdown que quedan (el codigo en linea sigue protegido).
  t = t.replace(/`/g, '')
  t = t.replace(/\*\*|__/g, '')
  t = t.replace(/\*/g, '')
  t = t.replace(/_/g, ' ')
  t = t.replace(/#/g, ' ')
  t = t.replace(/\|/g, ' ')
  t = t.replace(/\[|\]/g, ' ')

  // Simbolos: primero la proporcion digito/digito; las fechas siguen protegidas.
  t = t.replace(/[—–]/g, ', ')
  t = t.replace(/·/g, ', ')
  // Un ">" dentro de <...> no es una etiqueta HTML: se conserva (Promise<void>,
  // List<T>, si a <b y c> d). Solo se convierte un ">" suelto.
  const mayor = es ? ' mayor que ' : ' greater than '
  t = t.replace(/<[^>\n]*>|>/g, (m) => m === '>' ? mayor : m)
  if (es) {
    t = t.replace(/(\d)\s*\/\s*(\d)/g, '$1 de $2')
    t = t.replace(/→/g, ' a ')
    t = t.replace(/=+/g, ' igual a ')
    t = t.replace(/\+/g, ' más ')
    t = t.replace(/×/g, ' por ')
    t = t.replace(/%/g, ' por ciento ')
  } else {
    t = t.replace(/(\d)\s*\/\s*(\d)/g, '$1 of $2')
    t = t.replace(/→/g, ' to ')
    t = t.replace(/=+/g, ' equals ')
    t = t.replace(/\+/g, ' plus ')
    t = t.replace(/×/g, ' times ')
    t = t.replace(/%/g, ' percent ')
  }
  // Barra o contrabarra sueltas son separadores de ruta: se leen como pausa.
  t = t.replace(/[\\/]/g, ' ')

  // Se devuelven las fechas ya sin tocarlas.
  t = t.replace(/\u0001F(\d+)\u0001/g, (m, i) => fechas[Number(i)] || '')

  // Palabras tecnicas (PASS/FAIL/...), solo con voz española.
  if (es) {
    t = t.replace(/\b(PASS|FAIL|OK|INFO|SKIP|WARN|WARNING|ERROR)\b/gi, (m) => {
      return PALABRAS_TECNICAS[m.toLowerCase()] || m
    })
  }

  // F2: se restaura el codigo en linea despues de HTML, Markdown y simbolos.
  t = t.replace(/\u0001I(\d+)\u0001/g, (m, i) => codigos[Number(i)] || '')

  // Frase legible: espacios y saltos de linea colapsados.
  t = t.replace(/\s+/g, ' ')
  t = t.replace(/\s+,/g, ',')
  t = t.replace(/,{2,}/g, ',')
  t = t.trim()

  // H6: si no queda nada, se avisa en vez de devolver vacio y provocar reintentos.
  if (!t) return original.trim() ? (es ? 'Te lo dejo escrito en el chat.' : 'I left it in the chat.') : ''
  return t
}

/** ¿El mensaje pide una herramienta? Entonces no es la respuesta final del turno. */
function tieneLlamadaHerramienta(m) {
  const partes = m && Array.isArray(m.content) ? m.content : []
  for (const p of partes) {
    if (p && (p.type === 'tool-call' || p.kind === 'tool-call')) return true
  }
  return false
}

/** Ultimo mensaje del asistente con texto y si ya es el final del turno. */
function ultimaRespuesta(sesion, estadoAgente) {
  const vacia = { texto: '', indice: -1, total: 0, id: null, final: false }
  if (!sesion || typeof sesion.deriveMessages !== 'function') return vacia
  let mensajes = []
  try { mensajes = sesion.deriveMessages() || [] } catch (e) {
    return { ...vacia, error: String((e && e.message) || e) }
  }
  let ultimoAssistant = -1
  let hallado = null
  for (let i = mensajes.length - 1; i >= 0; i--) {
    const m = mensajes[i]
    if (!m || m.role !== 'assistant') continue
    if (ultimoAssistant < 0) ultimoAssistant = i
    const texto = textoDeMensaje(m).trim()
    if (texto) { hallado = { m, i, texto }; break }
  }
  if (!hallado) return { ...vacia, total: mensajes.length }

  // El turno termina con un assistant de texto sin llamadas a herramientas. Si el
  // registro de agentes está disponible, su estado (idle/running) es la señal fiable
  // de que ya cerró; si no, se exige que sea el último mensaje derivado.
  const sinHerramientas = !tieneLlamadaHerramienta(hallado.m)
  const esUltimoAssistant = hallado.i === ultimoAssistant
  const esUltimoMensaje = hallado.i === mensajes.length - 1
  const final = sinHerramientas && esUltimoAssistant &&
    (estadoAgente === 'idle' || (estadoAgente !== 'running' && esUltimoMensaje))
  return {
    texto: hallado.texto,
    indice: hallado.i,
    total: mensajes.length,
    id: hallado.m.id != null ? String(hallado.m.id) : null,
    final,
  }
}

/** Interprete de Python con edge-tts: config, luego entorno, luego el PATH. */
function pythonDeEdge() {
  const deConfig = String(configActual.pythonEdge || '').trim()
  if (deConfig) return deConfig
  const deEntorno = String(process.env.EDGE_TTS_PYTHON || '').trim()
  if (deEntorno) return deEntorno
  return process.platform === 'win32' ? 'python' : 'python3'
}

/** Sintetiza con edge-tts de Python (el Edge TTS por websocket falla en algunas redes). */
function sintetizar(texto, voz) {
  return new Promise((resolver, rechazar) => {
    const destino = join(tmpdir(), `voz-${randomUUID()}.mp3`)
    const args = ['-m', 'edge_tts', '--voice', voz, '--text', texto, '--write-media', destino]
    const p = spawn(pythonDeEdge(), args, { windowsHide: true })
    let err = ''
    p.stderr.on('data', (d) => { err += d.toString() })
    p.on('error', (e) => rechazar(new Error(
      `no se pudo ejecutar "${pythonDeEdge()}" (${e.message}). ` +
      'Instala edge-tts y/o indica el interprete en config.json -> pythonEdge, ' +
      'o en la variable EDGE_TTS_PYTHON.',
    )))
    p.on('close', async (codigo) => {
      try {
        if (codigo !== 0) return rechazar(new Error(`edge-tts salio con ${codigo}: ${err.slice(0, 300)}`))
        const bytes = await readFile(destino)
        await unlink(destino).catch(() => {})
        resolver(bytes)
      } catch (e) { rechazar(e) }
    })
  })
}

/** Transcribe un WAV con una API compatible con DeepSeek ASR. */
async function transcribir(bytesWav, clave) {
  const formulario = new FormData()
  formulario.append('file', new Blob([bytesWav], { type: 'audio/wav' }), 'audio.wav')
  const r = await fetch(String(configActual.asrUrl || ASR_URL_POR_DEFECTO), {
    method: 'POST',
    headers: { authorization: `Bearer ${clave}` },
    body: formulario,
  })
  const texto = await r.text()
  if (!r.ok) throw new Error(`ASR ${r.status}: ${texto.slice(0, 300)}`)
  let datos = {}
  try { datos = JSON.parse(texto) } catch (e) {}
  const limpio = String(datos.text || '').trim()
  // La API de DeepSeek no admite idioma: lo detecta sola. Con audio casi vacío
  // o ruido devuelve texto basura en chino/coreano (alucinación típica). Si la
  // transcripción no trae ni una letra latina y sí caracteres CJK, se descarta:
  // el cliente dirá «no entendí nada» y pedirá repetir.
  const cjk = (limpio.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g) || []).length
  const latinas = (limpio.match(/[A-Za-zÁÉÍÓÚáéíóúÑñÜü]/g) || []).length
  if (cjk > 0 && latinas === 0) return ''
  return limpio
}

// ---------------------------------------------------------------- plugin

export function apply(ctx, config = {}) {
  const webServer = ctx.get('webServer')
  const sessions = ctx.get('sessions')
  if (!webServer) {
    ctx.logger?.warn?.('voz-propia: no hay webServer; el plugin queda inactivo')
    return
  }

  const rutas = []

  const sesionDe = (url) => {
    if (!sessions) return null
    const pedida = url.searchParams.get('sessionId')
    if (pedida) return sessions.get(pedida) || null
    const lista = sessions.list()
    return lista.length ? lista[lista.length - 1] : null
  }

  // Estado fiable del agente que atiende la sesión ('idle' | 'running'), si existe.
  const estadoDeAgente = (sesion) => {
    try {
      const agentes = ctx.get('agents')
      const agente = agentes && typeof agentes.get === 'function' ? agentes.get(sesion && sesion.id) : null
      return agente && typeof agente.status === 'string' ? agente.status : null
    } catch (e) { return null }
  }

  // --- diagnostico -------------------------------------------------------
  rutas.push(webServer.register({
    kind: 'exact',
    path: '/voz/prueba',
    async handler(req, res) {
      if (!esLocal(req)) return json(res, 403, { error: 'solo desde esta maquina' })
      try {
        const url = new URL(req.url, 'http://127.0.0.1')
        const lista = sessions ? sessions.list() : []
        const sesion = sesionDe(url)
        const mensajes = sesion && typeof sesion.deriveMessages === 'function' ? sesion.deriveMessages() : []
        const ultima = ultimaRespuesta(sesion, estadoDeAgente(sesion))
        json(res, 200, {
          tieneSessions: !!sessions,
          sesiones: lista.length,
          ids: lista.slice(-5).map((s) => (s && s.id ? s.id : null)),
          sesionUsada: sesion && sesion.id ? sesion.id : null,
          totalMensajes: mensajes.length,
          ultimos: mensajes.slice(-4).map((m) => ({ role: m && m.role, texto: textoDeMensaje(m).slice(0, 120) })),
          // /voz/prueba conserva su forma histórica; final e id son de /voz/ultima.
          ultimaRespuesta: { texto: ultima.texto, indice: ultima.indice, total: ultima.total },
        })
      } catch (e) { json(res, 500, { error: String((e && e.message) || e) }) }
    },
  }))

  // --- ultima respuesta (para que el cliente sepa cuando hay algo nuevo) --
  rutas.push(webServer.register({
    kind: 'exact',
    path: '/voz/ultima',
    async handler(req, res) {
      if (!esLocal(req)) return json(res, 403, { error: 'solo desde esta maquina' })
      try {
        const url = new URL(req.url, 'http://127.0.0.1')
        const sesion = sesionDe(url)
        if (!sesion) return json(res, 404, { error: 'sin sesion' })
        json(res, 200, { sesion: sesion.id, ...ultimaRespuesta(sesion, estadoDeAgente(sesion)) })
      } catch (e) { json(res, 500, { error: String((e && e.message) || e) }) }
    },
  }))

  // --- ajustes (umbral, tiempos, voz) ------------------------------------
  rutas.push(webServer.register({
    kind: 'exact',
    path: '/voz/config',
    async handler(req, res) {
      if (!esLocal(req)) return json(res, 403, { error: 'solo desde esta maquina' })
      try {
        if (req.method === 'GET') return json(res, 200, { config: await cargarConfig(), ruta: RUTA_CONFIG })
        if (req.method === 'POST') {
          const cuerpo = JSON.parse((await leerCuerpo(req, 64 * 1024)).toString('utf8') || '{}')
          const config = await guardarConfig(cuerpo || {})
          return json(res, 200, { ok: true, config, ruta: RUTA_CONFIG })
        }
        json(res, 405, { error: 'usa GET o POST' })
      } catch (e) { json(res, 500, { error: String((e && e.message) || e) }) }
    },
  }))

  cargarConfig().catch(() => {})

  // --- ASR --------------------------------------------------------------
  rutas.push(webServer.register({
    kind: 'exact',
    path: '/voz/asr',
    async handler(req, res) {
      if (!esLocal(req)) return json(res, 403, { error: 'solo desde esta maquina' })
      try {
        if (req.method !== 'POST') return json(res, 405, { error: 'usa POST' })
        const bytes = await leerCuerpo(req)
        if (bytes.length < 1000) return json(res, 400, { error: 'audio demasiado corto' })
        const nombreClave = String(configActual.asrClaveEntorno || 'DEEPSEEK_API_KEY')
        let clave = process.env[nombreClave] || ''
        if (!clave) {
          try {
            const credenciales = ctx.get('credentials')
            const v = await credenciales?.resolve?.(nombreClave)
            clave = typeof v === 'string' ? v : (v && v.value) || ''
          } catch (e) {}
        }
        if (!clave) return json(res, 500, { error: 'falta DEEPSEEK_API_KEY' })
        const texto = await transcribir(bytes, clave)
        json(res, 200, { text: texto, bytes: bytes.length })
      } catch (e) { json(res, 500, { error: String((e && e.message) || e) }) }
    },
  }))

  // --- TTS --------------------------------------------------------------
  rutas.push(webServer.register({
    kind: 'exact',
    path: '/voz/decir',
    async handler(req, res) {
      if (!esLocal(req)) return json(res, 403, { error: 'solo desde esta maquina' })
      try {
        if (req.method !== 'POST') return json(res, 405, { error: 'usa POST' })
        const cuerpo = JSON.parse((await leerCuerpo(req, 1024 * 1024)).toString('utf8') || '{}')
        const crudo = String(cuerpo.text || '').trim()
        if (!crudo) return json(res, 400, { error: 'falta text' })
        // La voz se decide antes de limpiar: paraLeer cambia símbolos y palabras
        // según el idioma (español si empieza por es; inglés para el resto).
        let voz = String(cuerpo.voz || configActual.voz || '').trim()
        if (!voz) voz = String(configActual.voz || 'es-VE-SebastianNeural')
        const texto = paraLeer(crudo, voz)
        if (!texto) return json(res, 400, { error: 'falta text' })
        const audio = await sintetizar(texto.slice(0, 4000), voz)
        res.writeHead(200, { 'content-type': 'audio/mpeg', 'content-length': audio.length })
        res.end(audio)
      } catch (e) { json(res, 500, { error: String((e && e.message) || e) }) }
    },
  }))

  ctx.effect(() => () => {
    for (const d of rutas) { try { d() } catch (e) {} }
  }, 'voz-propia: rutas')
}
