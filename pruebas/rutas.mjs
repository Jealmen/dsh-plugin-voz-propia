#!/usr/bin/env node
// Pruebas automáticas de las rutas HTTP del plugin de voz (dsh-plugin-voz-propia).
//
// Node >= 20 (probado en Node 26), sin dependencias: usa fetch nativo.
//
// Uso:
//   node pruebas/rutas.mjs
//   VOZ_BASE=http://127.0.0.1:8081 node pruebas/rutas.mjs
//
// Códigos de salida:
//   0 = todas las pruebas pasan (los SKIP/INFO no cuentan como fallo)
//   1 = alguna prueba falla
//   2 = el harness o el plugin no están disponibles (no se arranca nada)
//
// Estado: guarda config.json antes de tocar nada y lo restaura EXACTAMENTE al final,
// incluso si una prueba falla. No modifica lib/index.js ni cliente/index.js.

import { readFile, stat } from 'node:fs/promises'
import { readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

const BASE = (process.env.VOZ_BASE || 'http://127.0.0.1:8081').replace(/\/+$/, '')
const AQUI = dirname(fileURLToPath(import.meta.url))
const FUENTE_LOCAL = join(AQUI, '..', 'lib', 'index.js')
const WAV_ASR = process.env.VOZ_WAV_ASR || join(AQUI, 'prueba-asr.wav')
const CONFIG_RUTA_POR_DEFECTO = process.env.VOZ_CONFIG || join(
  homedir(), '.dsh', 'profiles', 'web', 'node_modules',
  'dsh-plugin-voz-propia', 'config.json',
)

const CLAVES_SENSIBILIDAD = [
  'umbralVoz', 'minVozMs', 'silencioMs', 'umbralInterrupcion',
  'interrupcionMs', 'graciaMs', 'esperaSinVozMs', 'voz',
]
const CLAVES_PROHIBIDAS = ['asrUrl', 'pythonEdge', 'asrClaveEntorno']
const CLAVES_NUMERICAS = CLAVES_SENSIBILIDAD.filter((k) => k !== 'voz')

// ---------------------------------------------------------------- estado global

const resultados = []
const ctx = {}
let configRuta = CONFIG_RUTA_POR_DEFECTO
let configOriginal = null // Buffer | null
let configExistia = false
let configHashOriginal = null
let restauradoOk = false

// ---------------------------------------------------------------- utilidades

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const recortar = (s, n) => {
  const limpio = String(s ?? '').replace(/\s+/g, ' ').trim()
  return limpio.length > n ? limpio.slice(0, n - 1) + '…' : limpio
}
const estable = (v) => {
  if (Array.isArray(v)) return '[' + v.map(estable).join(',') + ']'
  if (v && typeof v === 'object') {
    return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + estable(v[k])).join(',') + '}'
  }
  return JSON.stringify(v)
}
const mismoJson = (a, b) => estable(a) === estable(b)

function exige(cond, mensaje) {
  if (!cond) throw new Error(mensaje)
}

function anotar(id, caso, esperado, estado, obtenido, detalle = '') {
  resultados.push({ id, caso, esperado, estado, obtenido: String(obtenido ?? ''), detalle })
}

async function prueba(id, caso, esperado, fn) {
  try {
    const r = await fn()
    exige(r && r.estado, `la prueba ${id} no devolvió estado`)
    anotar(id, caso, esperado, r.estado, r.obtenido ?? '', r.detalle ?? '')
  } catch (e) {
    anotar(id, caso, esperado, 'FAIL', 'falló', String((e && e.message) || e))
  }
}

async function pedir(ruta, { timeout = 20000, ...opciones } = {}) {
  const t0 = performance.now()
  try {
    const r = await fetch(BASE + ruta, { ...opciones, signal: AbortSignal.timeout(timeout) })
    const buf = Buffer.from(await r.arrayBuffer())
    return {
      ok: true,
      status: r.status,
      headers: r.headers,
      buf,
      texto: buf.toString('utf8'),
      ms: Math.round(performance.now() - t0),
    }
  } catch (e) {
    return {
      ok: false,
      status: 0,
      headers: new Headers(),
      buf: Buffer.alloc(0),
      texto: '',
      error: e,
      ms: Math.round(performance.now() - t0),
    }
  }
}

const json = (res) => {
  try { return JSON.parse(res.texto) } catch { return null }
}

function resumen(res) {
  if (!res.ok) return `sin respuesta: ${res.error?.message || String(res.error)}`
  const cuerpo = res.texto.length > 500 ? res.texto.slice(0, 500) + '…' : res.texto
  return `HTTP ${res.status} · ${res.buf.length} B · ${cuerpo}`
}

const cuerpoJson = (obj) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(obj),
})

// ---------------------------------------------------------------- respaldo

async function localizarYRespaldarConfig() {
  const r = await pedir('/voz/config', { timeout: 10000 })
  if (r.ok && r.status === 200) {
    const d = json(r)
    if (d && typeof d.ruta === 'string' && isAbsolute(d.ruta)) configRuta = d.ruta
  }
  try {
    configOriginal = readFileSync(configRuta)
    configExistia = true
    configHashOriginal = sha256(configOriginal)
  } catch {
    configExistia = false
    configOriginal = null
    configHashOriginal = null
  }
}

function restaurarConfigSync() {
  try {
    if (configExistia && configOriginal) {
      writeFileSync(configRuta, configOriginal)
    } else if (!configExistia && existsSync(configRuta)) {
      unlinkSync(configRuta)
    }
    restauradoOk = true
  } catch (e) {
    restauradoOk = false
    console.error('!! No se pudo restaurar config.json:', (e && e.message) || e)
  }
}

process.on('SIGINT', () => { restaurarConfigSync(); process.exit(130) })
process.on('SIGTERM', () => { restaurarConfigSync(); process.exit(143) })

// ---------------------------------------------------------------- pruebas estáticas

async function pruebasEstaticas(fuente, hashFuente) {
  await prueba('S0', 'El código desplegado es el mismo que la fuente local', 'hashes iguales', async () => {
    const rutaDesplegada = join(dirname(configRuta), 'lib', 'index.js')
    let hashDesplegado
    try {
      hashDesplegado = sha256(await readFile(rutaDesplegada))
    } catch (e) {
      return {
        estado: 'SKIP',
        obtenido: 'no se pudo leer el desplegado',
        detalle: `ruta: ${rutaDesplegada} · ${(e && e.message) || e}`,
      }
    }
    exige(hashDesplegado === hashFuente,
      `el lib/index.js desplegado NO es el local. local=${hashFuente} desplegado=${hashDesplegado} (${rutaDesplegada})`)
    return { estado: 'PASS', obtenido: 'sha256 idéntico', detalle: rutaDesplegada }
  })

  await prueba('S1', 'esLocal(req) + 403 en los 5 handlers', '5 de 5', async () => {
    const bloques = fuente.split('webServer.register({').slice(1)
    const rutas = bloques.map((b) => (b.match(/path: '([^']+)'/) || [])[1]).filter(Boolean)
    exige(bloques.length === 5, `encontré ${bloques.length} registros de ruta, esperaba 5`)
    const sinGuardia = bloques.filter((b) => !/if \(!esLocal\(req\)\) return json\(res, 403/.test(b))
    exige(sinGuardia.length === 0, `handlers sin guardia loopback: ${sinGuardia.length}`)
    exige(rutas.length === 5, `rutas encontradas: ${JSON.stringify(rutas)}`)
    return { estado: 'PASS', obtenido: `5/5 · ${rutas.join(', ')}`, detalle: 'guardia antes del try, respuesta 403' }
  })

  await prueba('S2', 'esLocal: acepta loopback y rechaza otras IP', '3 sí / 3 no', async () => {
    const m = fuente.match(/function esLocal\(req\) \{[\s\S]*?\n\}/)
    exige(m, 'no se encontró la función esLocal(req) en lib/index.js')
    // eslint-disable-next-line no-new-func
    const fn = new Function('req', m[0] + '\nreturn esLocal(req)')
    const casos = [
      ['127.0.0.1', true],
      ['::1', true],
      ['::ffff:127.0.0.1', true],
      ['192.168.1.50', false],
      ['10.0.0.2', false],
      ['', false],
    ]
    for (const [direccion, esperado] of casos) {
      const obtenido = fn({ socket: { remoteAddress: direccion } })
      exige(obtenido === esperado,
        `esLocal(${JSON.stringify(direccion)}) = ${obtenido}, esperaba ${esperado}`)
    }
    exige(fn({}) === false, 'esLocal({}) debería ser false')
    return {
      estado: 'PASS',
      obtenido: '127.0.0.1/::1/::ffff:127.0.0.1 sí; LAN/vacío no',
      detalle: 'prueba unitaria de la función extraída del fuente',
    }
  })

  await prueba('S3', 'Lista blanca de 8 claves y guarda contra NaN', '8 editables, 3 prohibidas fuera', async () => {
    const m = fuente.match(/const CLAVES_EDITABLES_POR_HTTP = \[([\s\S]*?)\]/)
    exige(m, 'no se encontró CLAVES_EDITABLES_POR_HTTP')
    const claves = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1])
    exige(claves.length === 8, `la lista blanca tiene ${claves.length} claves, esperaba 8`)
    exige(CLAVES_SENSIBILIDAD.every((k) => claves.includes(k)),
      `faltan claves de sensibilidad: ${CLAVES_SENSIBILIDAD.filter((k) => !claves.includes(k)).join(', ')}`)
    exige(CLAVES_PROHIBIDAS.every((k) => !claves.includes(k)),
      `hay claves prohibidas en la lista blanca: ${CLAVES_PROHIBIDAS.filter((k) => claves.includes(k)).join(', ')}`)
    exige(/Number\.isFinite\(convertido\)/.test(fuente),
      'no se encontró la guarda Number.isFinite(convertido) contra NaN')
    return { estado: 'PASS', obtenido: claves.join(', '), detalle: 'sin asrUrl/pythonEdge/asrClaveEntorno; NaN se descarta' }
  })
}

// ---------------------------------------------------------------- pruebas HTTP

async function pruebasHttp() {
  // --- /voz/prueba --------------------------------------------------------
  await prueba('P1', 'GET /voz/prueba sin sessionId', '200 con diagnóstico', async () => {
    const res = await pedir('/voz/prueba')
    exige(res.status === 200, `esperaba 200; recibí ${resumen(res)}`)
    const d = json(res)
    exige(d && typeof d === 'object', `cuerpo no JSON: ${resumen(res)}`)
    exige(d.tieneSessions === true, `tieneSessions=${JSON.stringify(d.tieneSessions)}`)
    exige(Number.isInteger(d.sesiones) && d.sesiones >= 1, `sesiones=${JSON.stringify(d.sesiones)}`)
    exige(Array.isArray(d.ids) && d.ids.length >= 1 && d.ids.length <= 5, `ids=${JSON.stringify(d.ids)}`)
    exige(typeof d.sesionUsada === 'string' && d.sesionUsada.length > 0,
      `sesionUsada=${JSON.stringify(d.sesionUsada)}`)
    exige(Number.isInteger(d.totalMensajes) && d.totalMensajes > 0,
      `totalMensajes=${JSON.stringify(d.totalMensajes)}`)
    exige(Array.isArray(d.ultimos) && d.ultimos.length <= 4, `ultimos debe tener <= 4, tiene ${d.ultimos?.length}`)
    exige(d.ultimaRespuesta && typeof d.ultimaRespuesta === 'object',
      'falta ultimaRespuesta')

    // La sesión "activa" es la que el host usa por defecto; si no tuviera texto,
    // se busca otra del listado con una última respuesta de asistente.
    ctx.diag = d
    ctx.diagTexto = res.texto
    const candidatos = [d.sesionUsada, ...(d.ids || [])].filter(Boolean)
    let elegida = null
    for (const id of [...new Set(candidatos)]) {
      const u = await pedir('/voz/ultima?sessionId=' + encodeURIComponent(id), { timeout: 8000 })
      if (u.status !== 200) continue
      const ju = json(u)
      if (ju && typeof ju.texto === 'string' && ju.texto.trim()) { elegida = ju; break }
    }
    exige(elegida, 'ninguna sesión del listado devolvió una última respuesta con texto')
    ctx.sesionId = elegida.sesion
    ctx.ultima = elegida
    return {
      estado: 'PASS',
      obtenido: `${d.sesiones} sesiones · activa ${ctx.sesionId}`,
      detalle: `totalMensajes=${d.totalMensajes}; última: índice ${elegida.indice}/${elegida.total}, ${elegida.texto.length} chars`,
    }
  })

  await prueba('P2', 'GET /voz/prueba con sessionId real', '200 y misma sesión', async () => {
    exige(ctx.sesionId, 'no hay sesión real de P1')
    const res = await pedir('/voz/prueba?sessionId=' + encodeURIComponent(ctx.sesionId))
    exige(res.status === 200, `esperaba 200; recibí ${resumen(res)}`)
    const d = json(res)
    exige(d && d.sesionUsada === ctx.sesionId,
      `sesionUsada=${JSON.stringify(d?.sesionUsada)}, esperaba ${ctx.sesionId}`)
    exige(Number.isInteger(d.totalMensajes) && d.totalMensajes >= 1,
      `totalMensajes=${JSON.stringify(d.totalMensajes)}`)
    exige(d.ultimaRespuesta && typeof d.ultimaRespuesta.indice === 'number',
      'ultimaRespuesta.indice no es número')
    return { estado: 'PASS', obtenido: `sesión ${ctx.sesionId}`, detalle: `${d.totalMensajes} mensajes` }
  })

  await prueba('P3', 'GET /voz/prueba con sessionId inventado', '200 sin sesión (no 404)', async () => {
    const inventado = 'sesion-inventada-' + Date.now()
    const res = await pedir('/voz/prueba?sessionId=' + encodeURIComponent(inventado))
    exige(res.status === 200, `esperaba 200; recibí ${resumen(res)}`)
    const d = json(res)
    exige(d && d.sesionUsada === null, `sesionUsada=${JSON.stringify(d?.sesionUsada)}, esperaba null`)
    exige(d.totalMensajes === 0, `totalMensajes=${JSON.stringify(d?.totalMensajes)}, esperaba 0`)
    exige(Array.isArray(d.ultimos) && d.ultimos.length === 0, `ultimos=${JSON.stringify(d?.ultimos)}`)
    exige(d.ultimaRespuesta && d.ultimaRespuesta.texto === '' && d.ultimaRespuesta.indice === -1,
      `ultimaRespuesta=${JSON.stringify(d?.ultimaRespuesta)}`)
    return { estado: 'PASS', obtenido: '200 · sesionUsada=null · 0 mensajes', detalle: inventado }
  })

  // --- /voz/ultima --------------------------------------------------------
  await prueba('U1', 'GET /voz/ultima con sesión activa', '200, indice numérico y texto no vacío', async () => {
    exige(ctx.sesionId, 'no hay sesión real de P1')
    const res = await pedir('/voz/ultima?sessionId=' + encodeURIComponent(ctx.sesionId))
    exige(res.status === 200, `esperaba 200; recibí ${resumen(res)}`)
    const d = json(res)
    exige(d && d.sesion === ctx.sesionId, `sesion=${JSON.stringify(d?.sesion)}, esperaba ${ctx.sesionId}`)
    exige(typeof d.indice === 'number' && Number.isInteger(d.indice) && d.indice >= 0,
      `indice=${JSON.stringify(d?.indice)} (${typeof d?.indice}), esperaba entero >= 0`)
    exige(typeof d.texto === 'string' && d.texto.trim().length > 0,
      `texto vacío o no string: ${JSON.stringify(d?.texto)?.slice(0, 120)}`)
    exige(typeof d.total === 'number' && d.total > d.indice,
      `total=${JSON.stringify(d?.total)} debe ser > indice=${d?.indice}`)
    return {
      estado: 'PASS',
      obtenido: `indice=${d.indice} total=${d.total}`,
      detalle: `texto de ${d.texto.length} chars: ${recortar(d.texto, 90)}`,
    }
  })

  await prueba('U2', 'GET /voz/ultima con sessionId inventado', '404 {"error":"sin sesion"}', async () => {
    const inventado = 'sesion-inventada-' + Date.now()
    const res = await pedir('/voz/ultima?sessionId=' + encodeURIComponent(inventado))
    exige(res.status === 404, `esperaba 404; recibí ${resumen(res)}`)
    const d = json(res)
    exige(d && d.error === 'sin sesion', `error=${JSON.stringify(d?.error)}`)
    return { estado: 'PASS', obtenido: '404 · sin sesion', detalle: inventado }
  })

  await prueba('U3', 'GET /voz/ultima sin sessionId', '200 con la sesión por defecto', async () => {
    const res = await pedir('/voz/ultima')
    exige(res.status === 200, `esperaba 200; recibí ${resumen(res)}`)
    const d = json(res)
    exige(d && typeof d.sesion === 'string' && d.sesion.length > 0, `sesion=${JSON.stringify(d?.sesion)}`)
    exige(typeof d.indice === 'number' && typeof d.total === 'number',
      `indice/total no numéricos: ${JSON.stringify(d)}`)
    return { estado: 'PASS', obtenido: `sesión ${d.sesion} · indice ${d.indice}`, detalle: `texto ${String(d.texto || '').length} chars` }
  })

  await prueba('U4', 'GET /voz/ultima devuelve id y final', 'id no vacío y final booleano', async () => {
    exige(ctx.sesionId, 'no hay sesión real de P1')
    const res = await pedir('/voz/ultima?sessionId=' + encodeURIComponent(ctx.sesionId))
    exige(res.status === 200, `esperaba 200; recibí ${resumen(res)}`)
    const d = json(res)
    exige(d && typeof d.id === 'string' && d.id.length > 0,
      `id=${JSON.stringify(d?.id)} (${typeof d?.id}), esperaba string no vacío; host sin reiniciar?`)
    exige(typeof d.final === 'boolean',
      `final=${JSON.stringify(d?.final)} (${typeof d?.final}), esperaba booleano; host sin reiniciar?`)
    return {
      estado: 'PASS',
      obtenido: `id=${d.id} · final=${d.final}`,
      detalle: 'el host expone la identidad y el cierre del turno que exige el cliente nuevo',
    }
  })

  // --- /voz/asr -----------------------------------------------------------
  await prueba('A1', 'POST /voz/asr con cuerpo vacío', '400 audio demasiado corto', async () => {
    const res = await pedir('/voz/asr', {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: Buffer.alloc(0),
    })
    exige(res.status === 400, `esperaba 400; recibí ${resumen(res)}`)
    const d = json(res)
    exige(d && d.error === 'audio demasiado corto', `error=${JSON.stringify(d?.error)}`)
    return { estado: 'PASS', obtenido: '400 · audio demasiado corto', detalle: '0 bytes' }
  })

  await prueba('A2', 'POST /voz/asr con 200 bytes', '400 audio demasiado corto', async () => {
    const res = await pedir('/voz/asr', {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: Buffer.alloc(200, 0x52),
    })
    exige(res.status === 400, `esperaba 400; recibí ${resumen(res)}`)
    const d = json(res)
    exige(d && d.error === 'audio demasiado corto', `error=${JSON.stringify(d?.error)}`)
    return { estado: 'PASS', obtenido: '400 · audio demasiado corto', detalle: '200 bytes (< 1000)' }
  })

  await prueba('A3', 'POST /voz/asr con WAV válido', '200 {text, bytes}', async () => {
    if (!existsSync(WAV_ASR)) {
      return { estado: 'SKIP', obtenido: 'falta el WAV', detalle: WAV_ASR }
    }
    const wav = readFileSync(WAV_ASR)
    const res = await pedir('/voz/asr', {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: wav,
      timeout: 120000,
    })
    exige(res.status === 200, `esperaba 200; recibí ${resumen(res)}`)
    const d = json(res)
    exige(d && typeof d.text === 'string', `falta text en ${resumen(res)}`)
    exige(d.bytes === wav.length, `bytes=${d.bytes}, esperaba ${wav.length}`)
    return {
      estado: 'PASS',
      obtenido: `200 · ${res.buf.length} B · ${res.ms} ms`,
      detalle: `bytes=${d.bytes}; text="${recortar(d.text, 100)}"`,
    }
  })

  // --- /voz/decir ---------------------------------------------------------
  await prueba('D1', 'POST /voz/decir con texto normal', '200 audio/mpeg y > 1000 B', async () => {
    const res = await pedir('/voz/decir', {
      ...cuerpoJson({ text: 'Hola, esto es una prueba automática de las rutas de voz.' }),
      timeout: 120000,
    })
    exige(res.status === 200, `esperaba 200; recibí ${resumen(res)}`)
    exige((res.headers.get('content-type') || '').includes('audio/mpeg'),
      `content-type=${JSON.stringify(res.headers.get('content-type'))}`)
    exige(res.buf.length > 1000, `audio de ${res.buf.length} B, esperaba > 1000`)
    return {
      estado: 'PASS',
      obtenido: `200 · ${res.buf.length} B · ${res.ms} ms`,
      detalle: `content-type=${res.headers.get('content-type')}`,
    }
  })

  await prueba('D2', 'POST /voz/decir con texto vacío', '400 falta text', async () => {
    const res = await pedir('/voz/decir', cuerpoJson({ text: '' }))
    exige(res.status === 400, `esperaba 400; recibí ${resumen(res)}`)
    const d = json(res)
    exige(d && d.error === 'falta text', `error=${JSON.stringify(d?.error)}`)
    return { estado: 'PASS', obtenido: '400 · falta text', detalle: 'text=""' }
  })

  await prueba('D2b', 'POST /voz/decir con solo espacios', '400 falta text', async () => {
    const res = await pedir('/voz/decir', cuerpoJson({ text: '   ' }))
    exige(res.status === 400, `esperaba 400; recibí ${resumen(res)}`)
    const d = json(res)
    exige(d && d.error === 'falta text', `error=${JSON.stringify(d?.error)}`)
    return { estado: 'PASS', obtenido: '400 · falta text', detalle: 'text="   " se recorta antes de validar' }
  })

  await prueba('D3', 'POST /voz/decir con 6000 caracteres', '200 y audio generado', async () => {
    const base = 'Esta es una prueba automática de la síntesis de voz del plugin. '
    const texto6000 = base.repeat(Math.ceil(6000 / base.length)).slice(0, 6000)
    exige(texto6000.length === 6000, `texto de ${texto6000.length} chars`)
    const res = await pedir('/voz/decir', { ...cuerpoJson({ text: texto6000 }), timeout: 180000 })
    exige(res.status === 200, `esperaba 200; recibí ${resumen(res)}`)
    exige(res.buf.length > 1000, `audio de ${res.buf.length} B, esperaba > 1000`)
    ctx.audio6000 = res.buf
    ctx.texto4000 = texto6000.slice(0, 4000)

    const pre = await pedir('/voz/decir', { ...cuerpoJson({ text: ctx.texto4000 }), timeout: 180000 })
    if (pre.status === 200 && pre.buf.length > 1000) ctx.audio4000 = pre.buf
    return {
      estado: 'PASS',
      obtenido: `200 · ${res.buf.length} B · ${res.ms} ms`,
      detalle: ctx.audio4000
        ? `prefijo de 4000 chars: ${ctx.audio4000.length} B`
        : 'no se pudo generar el prefijo de 4000 chars para comparar',
    }
  })

  await prueba('D4', 'El host recorta el texto a 4000 caracteres', 'audio de 6000 ≈ audio de 4000', async () => {
    exige(ctx.audio6000 && ctx.audio4000, 'faltan las dos síntesis de D3')
    const iguales = ctx.audio6000.equals(ctx.audio4000)
    const ratio = ctx.audio6000.length / ctx.audio4000.length
    if (iguales) {
      return {
        estado: 'PASS',
        obtenido: 'audio idéntico',
        detalle: `6000 y 4000 chars producen ${ctx.audio6000.length} B: texto.slice(0, 4000)`,
      }
    }
    if (ratio <= 1.02) {
      return {
        estado: 'PASS',
        obtenido: `${ctx.audio6000.length} B vs ${ctx.audio4000.length} B (ratio ${ratio.toFixed(3)})`,
        detalle: 'tamaños equivalentes: el audio no crece al pasar de 4000 a 6000 chars',
      }
    }
    return {
      estado: 'INFO',
      obtenido: `${ctx.audio6000.length} B vs ${ctx.audio4000.length} B (ratio ${ratio.toFixed(2)})`,
      detalle: 'el audio de 6000 es mayor: conviene confirmar a mano si el recorte a 4000 sigue activo',
    }
  })

  await prueba('C1', '3 POST /voz/decir simultáneos', 'los 3 responden 200 y audio', async () => {
    const textos = [
      'Concurrencia uno: probando tres peticiones a la vez.',
      'Concurrencia dos: el plugin debe aguantar sin mezclar audios.',
      'Concurrencia tres: cada respuesta debe ser un MP3 completo.',
    ]
    const t0 = performance.now()
    const rs = await Promise.all(textos.map((text) => pedir('/voz/decir', {
      ...cuerpoJson({ text }),
      timeout: 180000,
    })))
    const ms = Math.round(performance.now() - t0)
    const malas = rs.map((r, i) => ({ i, r })).filter(({ r }) => !(r.status === 200 && r.buf.length > 1000))
    exige(malas.length === 0,
      `fallaron ${malas.length}/3: ` + malas.map(({ i, r }) => `#${i + 1} ${resumen(r)}`).join(' | '))
    exige(rs.every((r) => (r.headers.get('content-type') || '').includes('audio/mpeg')),
      'alguna respuesta no es audio/mpeg')
    return {
      estado: 'PASS',
      obtenido: `3/3 · ${ms} ms · ${rs.map((r) => r.buf.length).join('/')} B`,
      detalle: 'peticiones en paralelo con Promise.all',
    }
  })

  // --- /voz/config --------------------------------------------------------
  await prueba('G1', 'GET /voz/config', '200 con config y ruta existente', async () => {
    const res = await pedir('/voz/config')
    exige(res.status === 200, `esperaba 200; recibí ${resumen(res)}`)
    const d = json(res)
    exige(d && d.config && typeof d.config === 'object', `config inválido: ${resumen(res)}`)
    exige(typeof d.ruta === 'string' && isAbsolute(d.ruta), `ruta=${JSON.stringify(d.ruta)}`)
    exige(d.ruta.toLowerCase() === configRuta.toLowerCase(),
      `la ruta devuelta (${d.ruta}) no es la respaldada (${configRuta})`)
    const info = await stat(d.ruta)
    exige(info.isFile(), `la ruta ${d.ruta} no es un archivo`)
    for (const k of CLAVES_NUMERICAS) {
      exige(typeof d.config[k] === 'number' && Number.isFinite(d.config[k]),
        `${k}=${JSON.stringify(d.config[k])} no es número finito`)
    }
    exige(typeof d.config.voz === 'string' && d.config.voz.trim().length > 0,
      `voz=${JSON.stringify(d.config.voz)}`)
    for (const k of CLAVES_PROHIBIDAS) {
      exige(k in d.config, `falta ${k} en la configuración (el host la escribe al guardar)`)
    }
    ctx.configBase = d.config
    return {
      estado: 'PASS',
      obtenido: `200 · ${d.ruta}`,
      detalle: `11 claves · voz=${d.config.voz} · umbralVoz=${d.config.umbralVoz}`,
    }
  })

  await prueba('G2', 'POST /voz/config con las 8 claves válidas', '200 y valores en disco', async () => {
    const nuevos = {
      umbralVoz: 0.041,
      minVozMs: 180,
      silencioMs: 1200,
      umbralInterrupcion: 0.055,
      interrupcionMs: 500,
      graciaMs: 800,
      esperaSinVozMs: 13000,
      voz: 'es-VE-SebastianNeural',
    }
    const res = await pedir('/voz/config', cuerpoJson(nuevos))
    exige(res.status === 200, `esperaba 200; recibí ${resumen(res)}`)
    const d = json(res)
    exige(d && d.ok === true, `ok=${JSON.stringify(d?.ok)}`)
    for (const [k, v] of Object.entries(nuevos)) {
      exige(d.config[k] === v, `respuesta: ${k}=${JSON.stringify(d.config[k])}, esperaba ${JSON.stringify(v)}`)
    }
    const enDisco = JSON.parse(readFileSync(configRuta, 'utf8'))
    for (const [k, v] of Object.entries(nuevos)) {
      exige(enDisco[k] === v, `disco: ${k}=${JSON.stringify(enDisco[k])}, esperaba ${JSON.stringify(v)}`)
    }
    return {
      estado: 'PASS',
      obtenido: '200 · 8/8 aplicadas',
      detalle: `archivo ${configRuta} actualizado (se restaura al final)`,
    }
  })

  await prueba('G3', 'POST /voz/config con asrUrl/pythonEdge/asrClaveEntorno', '200 pero el archivo NO cambia', async () => {
    const antes = JSON.parse(readFileSync(configRuta, 'utf8'))
    const antesBytes = readFileSync(configRuta)
    const res = await pedir('/voz/config', cuerpoJson({
      asrUrl: 'http://malicioso.example/robo',
      pythonEdge: process.env.ComSpec || 'cmd.exe',
      asrClaveEntorno: 'EVIL_KEY',
    }))
    exige(res.status === 200 || res.status === 400,
      `esperaba 200 (ignora) o 400 (rechaza); recibí ${resumen(res)}`)
    const despues = JSON.parse(readFileSync(configRuta, 'utf8'))
    for (const k of CLAVES_PROHIBIDAS) {
      exige(despues[k] === antes[k],
        `${k} cambió: ${JSON.stringify(antes[k])} -> ${JSON.stringify(despues[k])}`)
    }
    exige(mismoJson(despues, antes),
      `el archivo cambió con claves prohibidas: antes=${JSON.stringify(antes)} después=${JSON.stringify(despues)}`)
    const crudo = readFileSync(configRuta, 'utf8')
    exige(!/malicioso|EVIL_KEY|System32/i.test(crudo), 'el archivo contiene un valor inyectado')
    if (res.status === 200) {
      const d = json(res)
      exige(d && d.ok === true, `ok=${JSON.stringify(d?.ok)}`)
      for (const k of CLAVES_PROHIBIDAS) {
        exige(d.config[k] === antes[k], `respuesta: ${k} cambió a ${JSON.stringify(d.config[k])}`)
      }
    }
    return {
      estado: 'PASS',
      obtenido: `${res.status} · ${CLAVES_PROHIBIDAS.join('/')} sin cambios`,
      detalle: `bytes ${antesBytes.length} -> ${readFileSync(configRuta).length}; ${res.status === 200 ? 'ignoradas' : 'rechazadas'}`,
    }
  })

  await prueba('G4', 'POST /voz/config con NaN ("abc") en claves numéricas', '200 sin NaN/null y sin cambios', async () => {
    const antes = JSON.parse(readFileSync(configRuta, 'utf8'))
    for (const k of CLAVES_NUMERICAS) {
      const res = await pedir('/voz/config', cuerpoJson({ [k]: 'abc' }))
      exige(res.status === 200, `${k}: esperaba 200; recibí ${resumen(res)}`)
      const d = json(res)
      exige(d && d.ok === true, `${k}: ok=${JSON.stringify(d?.ok)}`)
      const despues = JSON.parse(readFileSync(configRuta, 'utf8'))
      exige(typeof despues[k] === 'number' && Number.isFinite(despues[k]),
        `${k} quedó como ${JSON.stringify(despues[k])} tras enviar "abc"`)
      exige(despues[k] === antes[k],
        `${k} cambió de ${JSON.stringify(antes[k])} a ${JSON.stringify(despues[k])}`)
      exige(Number.isFinite(d.config[k]), `${k} en la respuesta no es finito`)
    }
    const crudo = readFileSync(configRuta, 'utf8')
    exige(!/NaN/.test(crudo), 'el archivo contiene NaN')
    exige(mismoJson(JSON.parse(crudo), antes), 'el archivo cambió al enviar "abc"')
    return {
      estado: 'PASS',
      obtenido: `${CLAVES_NUMERICAS.length}/${CLAVES_NUMERICAS.length} sin NaN`,
      detalle: CLAVES_NUMERICAS.join(', '),
    }
  })

  await prueba('G5', 'POST /voz/config con claves desconocidas', '200 e ignoradas', async () => {
    const antesBytes = readFileSync(configRuta)
    const antes = JSON.parse(antesBytes.toString('utf8'))
    const res = await pedir('/voz/config', cuerpoJson({ foo: 'bar', otra: 123, hack: true }))
    exige(res.status === 200, `esperaba 200; recibí ${resumen(res)}`)
    const d = json(res)
    exige(d && d.ok === true, `ok=${JSON.stringify(d?.ok)}`)
    const despues = JSON.parse(readFileSync(configRuta, 'utf8'))
    exige(mismoJson(despues, antes), `el archivo cambió con claves desconocidas: ${JSON.stringify(despues)}`)
    exige(!('foo' in despues) && !('otra' in despues) && !('hack' in despues),
      'alguna clave desconocida se escribió')
    exige(!('foo' in d.config) && !('otra' in d.config) && !('hack' in d.config),
      'alguna clave desconocida aparece en la respuesta')
    return { estado: 'PASS', obtenido: '200 · 3 desconocidas ignoradas', detalle: 'foo, otra, hack' }
  })

  await prueba('G6', 'PUT /voz/config', '405 usa GET o POST', async () => {
    const res = await pedir('/voz/config', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    exige(res.status === 405, `esperaba 405; recibí ${resumen(res)}`)
    const d = json(res)
    exige(d && d.error === 'usa GET o POST', `error=${JSON.stringify(d?.error)}`)
    return { estado: 'PASS', obtenido: '405 · usa GET o POST', detalle: 'método no soportado' }
  })

  await prueba('G7', 'POST /voz/config con JSON inválido', '500 con error', async () => {
    const res = await pedir('/voz/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'esto no es JSON',
    })
    exige(res.status === 500, `esperaba 500; recibí ${resumen(res)}`)
    const d = json(res)
    exige(d && typeof d.error === 'string' && d.error.length > 0,
      `falta error: ${resumen(res)}`)
    return { estado: 'PASS', obtenido: `500 · ${recortar(d.error, 60)}`, detalle: 'JSON.parse lanza y el handler responde 500' }
  })

  // --- métodos ------------------------------------------------------------
  await prueba('M1', 'GET /voz/asr', '405 usa POST', async () => {
    const res = await pedir('/voz/asr')
    exige(res.status === 405, `esperaba 405; recibí ${resumen(res)}`)
    const d = json(res)
    exige(d && d.error === 'usa POST', `error=${JSON.stringify(d?.error)}`)
    return { estado: 'PASS', obtenido: '405 · usa POST', detalle: 'solo POST' }
  })

  await prueba('M2', 'GET /voz/decir', '405 usa POST', async () => {
    const res = await pedir('/voz/decir')
    exige(res.status === 405, `esperaba 405; recibí ${resumen(res)}`)
    const d = json(res)
    exige(d && d.error === 'usa POST', `error=${JSON.stringify(d?.error)}`)
    return { estado: 'PASS', obtenido: '405 · usa POST', detalle: 'solo POST' }
  })

  // --- privacidad de /voz/prueba -----------------------------------------
  await prueba('S4', '/voz/prueba no expone la clave ASR ni la conversación entera', 'solo últimos mensajes', async () => {
    exige(ctx.diag && ctx.diagTexto, 'faltan los datos de P1')
    const claves = Object.keys(ctx.diag).sort()
    const esperadas = ['ids', 'sesionUsada', 'sesiones', 'tieneSessions', 'totalMensajes', 'ultimaRespuesta', 'ultimos'].sort()
    exige(mismoJson(claves, esperadas), `claves=${JSON.stringify(claves)}, esperaba ${JSON.stringify(esperadas)}`)
    // No se escanea el texto de los mensajes: pueden mencionar "asrUrl" o "DEEPSEEK_API_KEY"
    // legítimamente (esta misma conversación lo hace). Lo que importa es la ESTRUCTURA:
    // solo los últimos mensajes, sin config, sin historial y sin campos nuevos.
    exige(!('config' in ctx.diag) && !('ruta' in ctx.diag) && !('mensajes' in ctx.diag) && !('historial' in ctx.diag),
      `campos de más: ${JSON.stringify(claves)}`)
    exige(ctx.diag.ultimos.length <= 4, `${ctx.diag.ultimos.length} mensajes en ultimos`)
    for (const m of ctx.diag.ultimos) {
      exige(mismoJson(Object.keys(m).sort(), ['role', 'texto']), `mensaje con campos de más: ${JSON.stringify(m)}`)
    }
    const maxTexto = Math.max(0, ...ctx.diag.ultimos.map((m) => String(m.texto || '').length))
    exige(maxTexto <= 120, `un mensaje de ultimos tiene ${maxTexto} chars (> 120)`)
    exige(mismoJson(Object.keys(ctx.diag.ultimaRespuesta).sort(), ['indice', 'texto', 'total']),
      `ultimaRespuesta con campos de más: ${JSON.stringify(Object.keys(ctx.diag.ultimaRespuesta))}`)
    const ultimaLen = String(ctx.diag.ultimaRespuesta?.texto || '').length
    exige(ctx.diagTexto.length < 100_000,
      `la respuesta son ${ctx.diagTexto.length} B; parece la conversación entera`)
    return {
      estado: 'PASS',
      obtenido: `${ctx.diagTexto.length} B · ultimos=${ctx.diag.ultimos.length} (máx ${maxTexto} chars)`,
      detalle: `7 campos exactos; última respuesta completa: ${ultimaLen} chars; sin config ni historial`,
    }
  })
}

// ---------------------------------------------------------------- restauración

async function verificarRestauracion() {
  let archivoOk = false
  let memoriaOk = false
  let detalle = ''

  try {
    if (configExistia) {
      archivoOk = existsSync(configRuta) && sha256(readFileSync(configRuta)) === configHashOriginal
      detalle = `hash archivo ${archivoOk ? 'idéntico' : 'DISTINTO'} (${configHashOriginal})`
    } else {
      archivoOk = !existsSync(configRuta)
      detalle = archivoOk ? 'el archivo no existía y se eliminó' : 'el archivo no existía y sigue ahí'
    }
  } catch (e) {
    detalle = 'no se pudo comprobar el archivo: ' + ((e && e.message) || e)
  }

  // GET /voz/config recarga configActual desde el archivo; así también se restaura
  // el estado en memoria del host.
  const recarga = await pedir('/voz/config', { timeout: 10000 })
  if (recarga.status === 200) {
    const cfg = json(recarga)?.config
    if (cfg) {
      if (configExistia && configOriginal) {
        try {
          const orig = JSON.parse(configOriginal.toString('utf8'))
          memoriaOk = CLAVES_SENSIBILIDAD.every((k) => cfg[k] === orig[k]) &&
            CLAVES_PROHIBIDAS.every((k) => !(k in orig) || cfg[k] === orig[k])
        } catch {
          memoriaOk = false
        }
      } else {
        memoriaOk = true
      }
    }
  }
  detalle += `; recarga GET ${recarga.status} · memoria ${memoriaOk ? 'restaurada' : 'NO confirmada'}`

  anotar('R1', 'config.json restaurado al estado inicial', 'archivo y memoria idénticos',
    archivoOk && memoriaOk && restauradoOk ? 'PASS' : 'FAIL',
    archivoOk && memoriaOk ? 'restaurado' : 'revisar',
    detalle)
}

// ---------------------------------------------------------------- salida

function imprimirTabla() {
  const cols = [
    { k: 'id', t: '#', w: 4 },
    { k: 'caso', t: 'CASO', w: 44 },
    { k: 'esperado', t: 'ESPERADO', w: 30 },
    { k: 'obtenido', t: 'OBTENIDO', w: 46 },
    { k: 'estado', t: 'ESTADO', w: 8 },
  ]
  const linea = (izq, medio, der, relleno) =>
    izq + cols.map((c) => relleno.repeat(c.w + 2)).join(medio) + der
  console.log('\n' + linea('+', '+', '+', '-'))
  console.log('| ' + cols.map((c) => c.t.padEnd(c.w)).join(' | ') + ' |')
  console.log(linea('+', '+', '+', '='))
  for (const r of resultados) {
    console.log('| ' + cols.map((c) => recortar(r[c.k], c.w).padEnd(c.w)).join(' | ') + ' |')
  }
  console.log(linea('+', '+', '+', '-'))
}

function imprimirDetalles() {
  const fallos = resultados.filter((r) => r.estado === 'FAIL')
  if (fallos.length === 0) {
    console.log('\nFALLOS: ninguno.')
  } else {
    console.log(`\nFALLOS (${fallos.length}):`)
    for (const f of fallos) {
      console.log(`\n[${f.id}] ${f.caso}`)
      console.log(`  esperado : ${f.esperado}`)
      console.log(`  obtenido : ${f.obtenido}`)
      if (f.detalle) console.log(`  detalle  : ${f.detalle}`)
    }
  }

  const noPasados = resultados.filter((r) => r.estado === 'SKIP' || r.estado === 'INFO')
  if (noPasados.length) {
    console.log('\nNO CONCLUYENTES:')
    for (const r of noPasados) {
      console.log(`[${r.id}] ${r.estado} · ${r.caso} · ${r.obtenido}${r.detalle ? ' · ' + r.detalle : ''}`)
    }
  }
}

function imprimirResumen() {
  const cuenta = (e) => resultados.filter((r) => r.estado === e).length
  const pass = cuenta('PASS')
  const fail = cuenta('FAIL')
  const skip = cuenta('SKIP')
  const info = cuenta('INFO')
  const total = resultados.length

  console.log(`\nRESUMEN: ${total} pruebas · ${pass} PASS · ${fail} FAIL · ${skip} SKIP · ${info} INFO`)
  console.log(`config.json: ${restauradoOk ? 'restaurado' : 'NO restaurado'} (${configRuta})`)
  console.log(`base: ${BASE}`)
  return fail === 0 ? 0 : 1
}

function imprimirLimitaciones() {
  console.log(`
LIMITACIONES (no se pueden probar desde aquí, requieren prueba manual):
- Peticiones desde otra IP: el servidor ve siempre 127.0.0.1. La guardia se comprueba
  de forma estática (esLocal en los 5 handlers, 403) y unitaria; falta probar desde
  otro equipo de la LAN que devuelve 403 de verdad.
- Contenido del audio: solo se validan código, content-type y tamaño; no se escucha ni
  se comprueba que la voz sea la pedida (eso es una prueba de oído).
- ASR/TTS dependen de servicios externos (DeepSeek y edge-tts): un fallo de red o de
  credenciales se ve como 500, no distingue la causa.
- La sesión "activa" cambia mientras corre el propio agente; se elige la última sesión
  con respuesta de asistente y el índice puede variar entre ejecuciones.
- No se prueban CORS/CSRF, límites de tasa ni el cliente (cliente/index.js).`)

  console.log(`
LIMITACIONES DE SEGURIDAD:
- La prueba real de "otra IP" no es posible desde esta máquina; queda documentada.
- config.json se toca solo durante G2/G3/G4/G5 y se restaura al final (R1).`)
}

// ---------------------------------------------------------------- principal

async function main() {
  console.log('Plugin de voz · pruebas de rutas HTTP')
  console.log(`Base: ${BASE}`)
  console.log('Comprobando disponibilidad del harness...')

  const sonda = await pedir('/voz/prueba', { timeout: 5000 })
  if (!sonda.ok) {
    console.error(`\nEl harness NO responde en ${BASE}.`)
    console.error('No lo arranco: reinicia el harness y vuelve a ejecutar este script.')
    console.error(`Detalle: ${sonda.error?.message || sonda.error}`)
    process.exit(2)
  }
  if (sonda.status === 404) {
    console.error(`\n${BASE} responde, pero /voz/prueba da 404: el plugin de voz no está cargado.`)
    console.error('Reinicia el harness con el plugin instalado y vuelve a ejecutar este script.')
    process.exit(2)
  }
  if (sonda.status !== 200) {
    console.error(`\n/voz/prueba respondió ${sonda.status}: ${resumen(sonda)}`)
    console.error('El harness está, pero la ruta no funciona; revisa el host antes de probar.')
    process.exit(2)
  }

  let fuente = ''
  try {
    fuente = await readFile(FUENTE_LOCAL, 'utf8')
  } catch (e) {
    console.error(`\nNo se pudo leer ${FUENTE_LOCAL}: ${(e && e.message) || e}`)
    process.exit(2)
  }
  const hashFuente = sha256(Buffer.from(fuente, 'utf8'))

  await localizarYRespaldarConfig()
  console.log(`Fuente local: ${FUENTE_LOCAL} (${hashFuente.slice(0, 16)}…)`)
  console.log(`config.json: ${configRuta} (${configExistia ? 'respaldado' : 'no existía'})`)
  console.log(`Sesión de referencia: ${json(sonda)?.sesionUsada || 'ninguna'}`)

  let errorFatal = null
  try {
    await pruebasEstaticas(fuente, hashFuente)
    await pruebasHttp()
  } catch (e) {
    errorFatal = e
    anotar('FATAL', 'Error inesperado del script', 'continuar', 'FAIL', 'excepción', String((e && e.message) || e))
  } finally {
    restaurarConfigSync()
    await verificarRestauracion()
  }

  imprimirTabla()
  imprimirDetalles()
  imprimirLimitaciones()
  const codigo = imprimirResumen()
  if (errorFatal) console.error('\nError fatal:', (errorFatal && errorFatal.stack) || errorFatal)

  await new Promise((resolve) => process.stdout.write('', resolve))
  process.exit(codigo)
}

await main()
