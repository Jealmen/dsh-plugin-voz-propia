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
//   GET  /voz/ultima?sessionId=...   { indice, texto, total } de la ultima respuesta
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

/** Ultimo mensaje del asistente con texto. */
function ultimaRespuesta(sesion) {
  if (!sesion || typeof sesion.deriveMessages !== 'function') return { texto: '', indice: -1, total: 0 }
  let mensajes = []
  try { mensajes = sesion.deriveMessages() || [] } catch (e) {
    return { texto: '', indice: -1, total: 0, error: String((e && e.message) || e) }
  }
  for (let i = mensajes.length - 1; i >= 0; i--) {
    const m = mensajes[i]
    if (!m || m.role !== 'assistant') continue
    const texto = textoDeMensaje(m).trim()
    if (texto) return { texto, indice: i, total: mensajes.length }
  }
  return { texto: '', indice: -1, total: mensajes.length }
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
  return String(datos.text || '').trim()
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
        json(res, 200, {
          tieneSessions: !!sessions,
          sesiones: lista.length,
          ids: lista.slice(-5).map((s) => (s && s.id ? s.id : null)),
          sesionUsada: sesion && sesion.id ? sesion.id : null,
          totalMensajes: mensajes.length,
          ultimos: mensajes.slice(-4).map((m) => ({ role: m && m.role, texto: textoDeMensaje(m).slice(0, 120) })),
          ultimaRespuesta: ultimaRespuesta(sesion),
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
        json(res, 200, { sesion: sesion.id, ...ultimaRespuesta(sesion) })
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
        const texto = String(cuerpo.text || '').trim()
        if (!texto) return json(res, 400, { error: 'falta text' })
        let voz = String(cuerpo.voz || configActual.voz || '').trim()
        if (!voz) voz = String(configActual.voz || 'es-VE-SebastianNeural')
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
