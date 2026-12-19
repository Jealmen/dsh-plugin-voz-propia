#!/usr/bin/env node
// Prueba sintética de la auditoría del 18-dic-2026 (F1-F7):
//   F1 · no leer un mensaje intermedio (con tool-call) como respuesta final.
//   F2 · el contador «esperando N s» recibe el aviso alTic en cada sondeo.
//   F3 · no enviar el prompt sin una base fiable de /voz/ultima.
//   F4 · tope por petición, vigilante de 30 min y error visible tras varios fallos.
//   F5 · comparar respuestas por id (no por índice) para sobrevivir a compactaciones.
//   F6 · al pasar a sordo se conserva la base del turno para no tragarse la respuesta.
//   F7 · las respuestas tardías se leen una sola vez (también al volver a escuchar).
//   H1-H5 · host sin final, fallo de TTS, ✕ con tardía, detalle sin micro y base inicial.
//   P3 · el reintento de la base inicial no sigue vivo tras el ✕.
//   P4 · ✕ durante el TTS descarta la respuesta en curso y no se relee al reanudar.
//
// Solo lee los archivos del plugin; no habla con el harness ni modifica nada.
// Uso: node pruebas/final.mjs

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../lib/index.js'

const AQUI = dirname(fileURLToPath(import.meta.url))
const RUTA_CLIENTE = join(AQUI, '..', 'cliente', 'index.js')
const fuenteCliente = readFileSync(RUTA_CLIENTE, 'utf8')

// ---------------------------------------------------------------- utilidades

function mensaje(role, id, bloques) {
  return { role, id, content: bloques }
}

const TEXTO = (texto) => ({ type: 'text', text: texto })
const RAZONAMIENTO = (texto) => ({ type: 'reasoning', text: texto })
const LLAMADA = (id, nombre) => ({ type: 'tool-call', id, name: nombre, arguments: '{}' })

const pausa = () => new Promise((r) => setImmediate(r))

function extraerFuncion(nombre) {
  const re = new RegExp('    (?:async )?function ' + nombre + '\\([^\\n]*\\) \\{[\\s\\S]*?\\n    \\}')
  const m = fuenteCliente.match(re)
  assert.ok(m, 'no pude extraer ' + nombre + ' de cliente/index.js')
  return m[0]
}

function extraerInterior(nombre) {
  const re = new RegExp('      (?:async )?function ' + nombre + '\\([^\\n]*\\) \\{[\\s\\S]*?\\n      \\}')
  const m = fuenteCliente.match(re)
  assert.ok(m, 'no pude extraer ' + nombre + ' de cliente/index.js')
  return m[0]
}

function extraerBucle() {
  const m = fuenteCliente.match(/      async function bucle\(miGen\) \{[\s\S]*?\n      \}/)
  assert.ok(m, 'no pude extraer bucle de cliente/index.js')
  return m[0]
}

/** Reloj para esperarRespuesta: los tope largos (30 min) se guardan para dispararlos a mano. */
function crearReloj() {
  let id = 0
  const largos = new Map()
  return {
    largos,
    setTimeout(fn, ms) {
      id += 1
      const miId = id
      if (ms >= 60000) { largos.set(miId, fn); return miId }
      setImmediate(fn)
      return miId
    },
    clearTimeout(miId) { largos.delete(miId) },
  }
}

/** Reloj manual para el vigilante: sus pasos solo corren cuando la prueba lo manda. */
function crearRelojManual() {
  let id = 0
  const cola = new Map()
  return {
    setTimeout(fn) { id += 1; cola.set(id, fn); return id },
    clearTimeout(miId) { cola.delete(miId) },
    ejecutarSiguiente() {
      const primero = cola.entries().next().value
      if (!primero) return false
      cola.delete(primero[0])
      primero[1]()
      return true
    },
    pendientes() { return cola.size },
  }
}

const esRespuestaNueva = new Function('return (' + extraerFuncion('esRespuestaNueva') + ')')()
const marcaDe = new Function('return (' + extraerFuncion('marcaDe') + ')')()
const hostSinFinal = new Function('return (' + extraerFuncion('hostSinFinal') + ')')()
// eslint-disable-next-line no-new-func
const crearFuncion = (fuente, nombres, valores) =>
  new Function(...nombres, 'return (' + fuente + ')')(...nombres.map((n) => valores[n]))

function evaluarEsperarRespuesta(pedir, reloj) {
  return crearFuncion(extraerFuncion('esperarRespuesta'),
    ['pedirUltima', 'setTimeout', 'clearTimeout', 'esRespuestaNueva', 'hostSinFinal'],
    { pedirUltima: pedir, setTimeout: reloj.setTimeout, clearTimeout: reloj.clearTimeout, esRespuestaNueva, hostSinFinal })
}

function evaluarVigilarRespuestas(pedir, reloj, ctx) {
  return crearFuncion(extraerInterior('vigilarRespuestas'),
    ['pedirUltima', 'setTimeout', 'clearTimeout', 'esRespuestaNueva', 'hostSinFinal', 'activo', 'generacion',
      'respuestaTardiaRef', 'ultimoIdLeidoRef', 'grabandoRef', 'setEstado', 'ponerDetalle'],
    {
      pedirUltima: pedir, setTimeout: reloj.setTimeout, clearTimeout: reloj.clearTimeout,
      esRespuestaNueva, hostSinFinal, activo: ctx.activo, generacion: ctx.generacion,
      respuestaTardiaRef: ctx.respuestaTardiaRef, ultimoIdLeidoRef: ctx.ultimoIdLeidoRef,
      grabandoRef: ctx.grabandoRef,
      setEstado: ctx.setEstado || (() => {}), ponerDetalle: ctx.ponerDetalle || (() => {}),
    })
}

function evaluarBucle(m) {
  const nombres = ['activo', 'generacion', 'ultimoRefresco', 'cargarAjustes', 'sordoRef',
    'setEstado', 'ponerDetalle', 'pedirUltima', 'baseSordoRef', 'ultimoIdLeidoRef', 'marcaDe',
    'esRespuestaNueva', 'hostSinFinal', 'leerRespuesta', 'esperar', 'grabandoRef', 'vigilarRespuestas',
    'grabarFrase', 'motivoAborto', 'respuestaTardiaRef', 'abortarAsr', 'pedirAsr', 'props',
    'esperarRespuesta']
  assert.ok(nombres.every((n) => Object.prototype.hasOwnProperty.call(m, n)),
    'faltan dependencias para evaluar el bucle')
  return crearFuncion(extraerBucle(), nombres, m)
}

// ---------------------------------------------------------------- host F1

// Aplicación falsa: captura los handlers que el plugin registra y permite
// controlar los mensajes derivados y el estado del agente.
const rutas = new Map()
const webServer = {
  register(registro) {
    rutas.set(registro.path, registro.handler)
    return () => {}
  },
}

const sesionFalsa = {
  id: 'sesion-final-test',
  mensajes: [],
  deriveMessages() { return this.mensajes },
}

let estadoAgente = 'idle'
const sessions = {
  get(id) { return id === sesionFalsa.id ? sesionFalsa : null },
  list() { return [sesionFalsa] },
}
const agents = {
  get(id) { return id === sesionFalsa.id && estadoAgente ? { status: estadoAgente } : undefined },
}

const ctx = {
  get(nombre) {
    if (nombre === 'webServer') return webServer
    if (nombre === 'sessions') return sessions
    if (nombre === 'agents') return agents
    return undefined
  },
  effect() {},
  logger: { warn() {} },
}

apply(ctx)

async function pedirUltimaHost() {
  let cuerpo = ''
  const res = {
    writeHead() {},
    end(texto) { cuerpo = texto },
  }
  await rutas.get('/voz/ultima')({
    url: '/voz/ultima?sessionId=' + encodeURIComponent(sesionFalsa.id),
    method: 'GET',
    socket: { remoteAddress: '127.0.0.1' },
  }, res)
  return JSON.parse(cuerpo)
}

async function probarHostF1() {
  const preambulo = mensaje('assistant', 'a1', [
    RAZONAMIENTO('Voy a pensar'),
    TEXTO('Voy a revisar los archivos.'),
    LLAMADA('t1', 'read'),
  ])
  const herramienta = mensaje('tool', 't1', [TEXTO('resultado de la herramienta')])
  const final = mensaje('assistant', 'a2', [TEXTO('La respuesta final.')])

  // 1) El primer assistant es un preámbulo con tool-call: no es final.
  sesionFalsa.mensajes = [preambulo]
  estadoAgente = 'running'
  let r = await pedirUltimaHost()
  assert.equal(r.final, false, 'el preámbulo con tool-call no debe ser final')
  assert.equal(r.id, 'a1')
  assert.match(r.texto, /Voy a revisar/)

  // 2) Llega el resultado de la herramienta, pero el turno no terminó.
  sesionFalsa.mensajes = [preambulo, herramienta]
  r = await pedirUltimaHost()
  assert.equal(r.final, false, 'con un tool detrás el turno sigue abierto')

  // 3) Llega la respuesta final, pero el agente aún está running: todavía no.
  sesionFalsa.mensajes = [preambulo, herramienta, final]
  r = await pedirUltimaHost()
  assert.equal(r.final, false, 'running no es fin de turno')
  assert.equal(r.texto, 'La respuesta final.')
  assert.equal(r.id, 'a2')

  // 4) El agente queda idle: ahora sí es final.
  estadoAgente = 'idle'
  r = await pedirUltimaHost()
  assert.equal(r.final, true, 'idle + assistant final = fin de turno')
  assert.equal(r.texto, 'La respuesta final.')
  assert.equal(r.id, 'a2')
  // El índice sigue en la respuesta por compatibilidad (F5).
  assert.equal(typeof r.indice, 'number')

  // 5) Sin registro de agentes (p. ej. tras reiniciar), se usa la forma del
  //    último mensaje derivado: assistant con texto y sin tool-call.
  estadoAgente = null
  r = await pedirUltimaHost()
  assert.equal(r.final, true, 'sin agente, el último assistant con texto es final')
  sesionFalsa.mensajes = [preambulo, herramienta]
  r = await pedirUltimaHost()
  assert.equal(r.final, false, 'sin agente, un tool al final no es final')
}

// ---------------------------------------------------------------- cliente F1/F2

async function probarClienteF1F2() {
  let llamadas = 0
  const pedir = async () => {
    llamadas += 1
    if (llamadas <= 4) {
      return { indice: 1, id: 'a1', texto: 'Voy a revisar los archivos.', final: false }
    }
    return { indice: 2, id: 'a2', texto: 'La respuesta final.', final: true }
  }
  const reloj = crearReloj()
  const esperar = evaluarEsperarRespuesta(pedir, reloj)
  const ticks = []
  const respuesta = await esperar({ indice: 0 }, null, (seg) => ticks.push(seg))

  assert.equal(respuesta.texto, 'La respuesta final.', 'esperarRespuesta debe resolver con el mensaje final, no con el preámbulo')
  assert.equal(respuesta.id, 'a2')
  assert.ok(llamadas >= 8, 'debe seguir sondeando tras ver el preámbulo')
  assert.ok(ticks.length > 0, 'alTic debe invocarse durante la espera (F2)')
  assert.ok(ticks.every((v, i, a) => v >= 0 && (i === 0 || v >= a[i - 1])),
    'los segundos del contador no deben retroceder')
  assert.equal(reloj.largos.size, 0, 'al resolver se limpia el vigilante de 30 min')
}

// ---------------------------------------------------------------- cliente F2 (bucle)

function probarBucleF2() {
  // El callback del bucle debe actualizar solo cuando cambia el segundo y
  // desistir si la pastilla se apagó o cambió la generación.
  assert.match(fuenteCliente, /var ultimaSeg = -1[\s\S]*?if \(!activo\.current \|\| miGen !== generacion\.current\) return[\s\S]*?if \(seg === ultimaSeg\) return/,
    'el bucle debe guardar ultimaSeg y filtrar por activo/generación antes de pintar (F2)')
  assert.match(fuenteCliente, /ponerDetalle\('«' \+ texto\.slice\(0, 40\) \+ '» · esperando ' \+ seg \+ ' s'\)/,
    'el detalle «esperando N s» debe seguir existiendo')
}

// ---------------------------------------------------------------- cliente F3

async function probarClienteF3() {
  // 1) No debe quedar el respaldo que convertía un fallo en base -1.
  assert.doesNotMatch(
    fuenteCliente,
    /pedirUltima\(\)\.catch\(function \(\) \{ return \{ texto: '', indice: -1 \} \}\)/,
    'el fallo de /voz/ultima no puede convertirse en una base -1'
  )

  const m = fuenteCliente.match(/            var base = null[\s\S]*?            if \(!base\) throw new Error\('no pude leer la respuesta base: ' \+ \(motivoBase \|\| 'sin conexión'\)\)/)
  assert.ok(m, 'no pude extraer el bloque de reintentos de la base')
  const baseAntesDelEnvio = m.index
  const envio = fuenteCliente.indexOf('acciones.setDraft(texto)')
  assert.ok(baseAntesDelEnvio >= 0 && envio > baseAntesDelEnvio,
    'el bloque de base debe ejecutarse antes de setDraft/submit')

  const crearBase = (pedir, esperar) => new Function('pedirUltima', 'esperar',
    'return (async function () {\n' + m[0] + '\nreturn base\n})')(pedir, esperar)

  // 2) Reintenta y acepta una base válida a la tercera (incluido indice -1, que
  //    es una base legítima de una sesión sin respuestas).
  let intentos = 0
  let esperas = 0
  const base = await crearBase(async () => {
    intentos += 1
    if (intentos < 3) throw new Error('ultima 500')
    return { texto: '', indice: -1, total: 0 }
  }, async () => { esperas += 1 })()
  assert.equal(intentos, 3)
  assert.equal(esperas, 2)
  assert.equal(base.indice, -1, 'indice -1 de una respuesta válida sí es base fiable')

  // 3) Si sigue fallando, lanza el motivo: el bucle lo pinta como Error y no
  //    llega a submit().
  intentos = 0
  await assert.rejects(
    crearBase(async () => { intentos += 1; throw new Error('ultima 500') }, async () => {})(),
    /no pude leer la respuesta base: ultima 500/
  )
  assert.equal(intentos, 3, 'debe agotar los tres intentos')

  // 4) Una respuesta sin índice tampoco vale como base.
  await assert.rejects(
    crearBase(async () => ({ texto: 'sin índice' }), async () => {})(),
    /no pude leer la respuesta base: respuesta de \/voz\/ultima sin índice/
  )
}

// ---------------------------------------------------------------- cliente F4

async function probarTimeoutUltima() {
  let senal = null
  const fetchLento = (url, opciones) => new Promise((resolver, rechazar) => {
    senal = opciones && opciones.signal
    if (senal) senal.addEventListener('abort', () => rechazar(new Error('abortado')), { once: true })
  })
  const pedir = crearFuncion(extraerFuncion('pedirUltima'),
    ['fetch', 'AbortController', 'setTimeout', 'clearTimeout', 'TIMEOUT_ULTIMA_MS', 'sidGlobal', 'RUTA_ULTIMA'],
    {
      fetch: fetchLento, AbortController, setTimeout, clearTimeout,
      TIMEOUT_ULTIMA_MS: 20, sidGlobal: null, RUTA_ULTIMA: '/voz/ultima',
    })
  await assert.rejects(pedir(), /ultima: tiempo de espera agotado/)
  assert.ok(senal && senal.aborted, 'la petición debe abortarse al vencer el tope')
}

async function probarErroresConsecutivos() {
  let llamadas = 0
  const reloj = crearReloj()
  const esperar = evaluarEsperarRespuesta(async () => {
    llamadas += 1
    throw new Error('ultima 500')
  }, reloj)
  await assert.rejects(esperar({ indice: 0 }, null, null), /no pude leer \/voz\/ultima: ultima 500/)
  assert.equal(llamadas, 5, 'debe rendirse tras 5 fallos consecutivos, no esperar 30 min')
  assert.equal(reloj.largos.size, 0, 'al rendirse se limpia el vigilante de 30 min')
}

async function probarVigilante30Min() {
  const reloj = crearReloj()
  const esperar = evaluarEsperarRespuesta(() => new Promise(() => {}), reloj)
  const pendiente = esperar({ indice: 0 }, null, null)
  await pausa() // deja que arranque el primer latido (la petición queda en vuelo)
  assert.equal(reloj.largos.size, 1, 'debe haber un vigilante independiente')
  const [id, disparar] = reloj.largos.entries().next().value
  reloj.largos.delete(id)
  disparar()
  await assert.rejects(pendiente, /sin respuesta/)
}

async function probarErrorVisibleEnBucle() {
  const activo = { current: true }
  const generacion = { current: 1 }
  const sordoRef = { current: false }
  const baseSordoRef = { current: null }
  const ultimoIdLeidoRef = { current: { id: 'a1', indice: 1 } }
  const respuestaTardiaRef = { current: null }
  const grabandoRef = { current: false }
  const abortarAsr = { current: null }
  const estados = []
  const detalles = []
  const bucle = evaluarBucle({
    activo, generacion, ultimoRefresco: Date.now(), cargarAjustes: async () => {},
    sordoRef, setEstado: (e) => estados.push(e), ponerDetalle: (t) => detalles.push(t),
    pedirUltima: async () => ({ id: 'a1', indice: 1, texto: 'Vieja', final: true }),
    baseSordoRef, ultimoIdLeidoRef, marcaDe, esRespuestaNueva, hostSinFinal,
    leerRespuesta: async () => {}, esperar: async (ms) => { if (ms === 2500) activo.current = false },
    grabandoRef, vigilarRespuestas: () => () => {},
    grabarFrase: async () => ({ wav: 'wav', segundos: 1 }),
    motivoAborto: () => null, respuestaTardiaRef, abortarAsr,
    pedirAsr: async () => 'hola',
    props: { inputActions: { setDraft: () => {}, submit: () => {} } },
    esperarRespuesta: async () => { throw new Error('no pude leer /voz/ultima: ultima 500') },
  })
  await bucle(1)
  assert.ok(estados.includes('error'), 'el fallo debe poner la pastilla en Error')
  assert.ok(detalles.some((d) => /ultima 500/.test(d)), 'el motivo debe verse en el detalle')
}

// ---------------------------------------------------------------- cliente F5

async function probarClienteF5() {
  // La base tiene id a1 e índice 10. Durante 4 sondeos llega el MISMO id a1 con
  // índice 11 (como si una compactación hubiera movido el array): no se debe leer.
  // Después llega a2 con índice 2 (más bajo): sí se debe leer.
  let llamadas = 0
  const pedir = async () => {
    llamadas += 1
    if (llamadas <= 4) return { id: 'a1', indice: 11, texto: 'Respuesta vieja', final: true }
    return { id: 'a2', indice: 2, texto: 'Respuesta nueva', final: true }
  }
  const reloj = crearReloj()
  const esperar = evaluarEsperarRespuesta(pedir, reloj)
  const respuesta = await esperar({ id: 'a1', indice: 10 }, null, null)
  assert.equal(respuesta.id, 'a2', 'debe decidir por id, no por índice')
  assert.equal(respuesta.texto, 'Respuesta nueva')
  assert.ok(llamadas >= 7)
}

// ---------------------------------------------------------------- cliente F6

async function probarBucleF6() {
  const activo = { current: true }
  const generacion = { current: 1 }
  const sordoRef = { current: false }
  const baseSordoRef = { current: null }
  const ultimoIdLeidoRef = { current: { id: 'a1', indice: 1 } }
  const respuestaTardiaRef = { current: null }
  const grabandoRef = { current: false }
  const abortarAsr = { current: null }
  const leidas = []
  let peticiones = 0

  const pedirUltima = async () => {
    peticiones += 1
    if (peticiones === 1) return { id: 'a1', indice: 1, texto: 'Vieja', final: true }
    return { id: 'a2', indice: 2, texto: 'Nueva', final: true }
  }
  const leerRespuesta = async (j) => {
    leidas.push(j.id)
    ultimoIdLeidoRef.current = marcaDe(j)
    baseSordoRef.current = marcaDe(j)
    respuestaTardiaRef.current = null
  }
  const esperar = async (ms) => {
    if (ms === 1200 && leidas.length > 0) activo.current = false
  }
  const bucle = evaluarBucle({
    activo, generacion, ultimoRefresco: Date.now(), cargarAjustes: async () => {},
    sordoRef, setEstado: () => {}, ponerDetalle: () => {},
    pedirUltima, baseSordoRef, ultimoIdLeidoRef, marcaDe, esRespuestaNueva, hostSinFinal,
    leerRespuesta, esperar, grabandoRef, vigilarRespuestas: () => () => {},
    grabarFrase: async () => ({ wav: 'wav', segundos: 1 }),
    motivoAborto: () => (sordoRef.current ? 'sordo' : null),
    respuestaTardiaRef, abortarAsr,
    pedirAsr: async () => 'hola',
    props: { inputActions: { setDraft: () => {}, submit: () => {} } },
    esperarRespuesta: async () => { sordoRef.current = true; throw new Error('sordo') },
  })
  await bucle(1)
  assert.deepEqual(leidas, ['a2'], 'la rama sordo debe leer la respuesta posterior a la base del turno')
  assert.equal(baseSordoRef.current.id, 'a2')
}

// ---------------------------------------------------------------- cliente F7

async function probarVigilanteRespuestas() {
  const activo = { current: true }
  const generacion = { current: 1 }
  const respuestaTardiaRef = { current: null }
  const ultimoIdLeidoRef = { current: { id: 'a1', indice: 1 } }
  const grabandoRef = { current: false }
  const tarda = { id: 'a2', indice: 2, texto: 'Respuesta tardía', final: true }
  const pedir = async () => tarda

  // Primera vez: la respuesta tardía es nueva y el vigilante la entrega.
  const reloj1 = crearRelojManual()
  const vigilar1 = evaluarVigilarRespuestas(pedir, reloj1, {
    activo, generacion, respuestaTardiaRef, ultimoIdLeidoRef, grabandoRef,
  })
  const parar1 = vigilar1(1)
  assert.equal(reloj1.ejecutarSiguiente(), true)
  await pausa()
  assert.equal(respuestaTardiaRef.current && respuestaTardiaRef.current.id, 'a2')
  parar1()

  // Ya leída: con el mismo id no se vuelve a entregar.
  ultimoIdLeidoRef.current = marcaDe(tarda)
  respuestaTardiaRef.current = null
  const reloj2 = crearRelojManual()
  const vigilar2 = evaluarVigilarRespuestas(pedir, reloj2, {
    activo, generacion, respuestaTardiaRef, ultimoIdLeidoRef, grabandoRef,
  })
  const parar2 = vigilar2(1)
  assert.equal(reloj2.ejecutarSiguiente(), true)
  await pausa()
  assert.equal(respuestaTardiaRef.current, null, 'el mismo id no se relee')
  parar2()
}

async function probarBucleF7() {
  const activo = { current: true }
  const generacion = { current: 1 }
  const sordoRef = { current: false }
  const baseSordoRef = { current: null }
  const ultimoIdLeidoRef = { current: { id: 'a1', indice: 1 } }
  const respuestaTardiaRef = { current: null }
  const grabandoRef = { current: false }
  const abortarAsr = { current: null }
  const leidas = []
  let vueltas = 0
  const tarda = { id: 'a2', indice: 2, texto: 'Respuesta tardía', final: true }

  const vigilarRespuestas = () => {
    if (esRespuestaNueva(tarda, ultimoIdLeidoRef.current)) respuestaTardiaRef.current = tarda
    return () => {}
  }
  const grabarFrase = async () => {
    vueltas += 1
    if (vueltas === 1) {
      if (respuestaTardiaRef.current) throw new Error('tardia')
    }
    activo.current = false
    throw new Error('cancelado')
  }
  const leerRespuesta = async (j) => {
    leidas.push(j.id)
    ultimoIdLeidoRef.current = marcaDe(j)
    baseSordoRef.current = marcaDe(j)
    respuestaTardiaRef.current = null
  }
  const bucle = evaluarBucle({
    activo, generacion, ultimoRefresco: Date.now(), cargarAjustes: async () => {},
    sordoRef, setEstado: () => {}, ponerDetalle: () => {},
    pedirUltima: async () => tarda, baseSordoRef, ultimoIdLeidoRef, marcaDe, esRespuestaNueva, hostSinFinal,
    leerRespuesta, esperar: async () => {}, grabandoRef, vigilarRespuestas,
    grabarFrase, motivoAborto: () => null, respuestaTardiaRef, abortarAsr,
    pedirAsr: async () => 'hola',
    props: { inputActions: { setDraft: () => {}, submit: () => {} } },
    esperarRespuesta: async () => { throw new Error('no debería llegar a esperar la respuesta') },
  })
  await bucle(1)
  assert.deepEqual(leidas, ['a2'], 'la respuesta tardía se lee una sola vez')
  assert.equal(respuestaTardiaRef.current, null)
  assert.equal(vueltas, 2, 'se escucha otra vez sin volver a leer la misma')
}

// ---------------------------------------------------------------- H1-H5

async function probarHostSinFinalEspera() {
  const reloj = crearReloj()
  const esperar = evaluarEsperarRespuesta(async () => ({ indice: 2, texto: 'Respuesta' }), reloj)
  await assert.rejects(esperar({ indice: 0 }, null, null),
    /host sin reiniciar: \/voz\/ultima no devuelve final/)
  assert.equal(reloj.largos.size, 0)
}

async function probarHostSinFinalVigilante() {
  const activo = { current: true }
  const generacion = { current: 1 }
  const respuestaTardiaRef = { current: null }
  const ultimoIdLeidoRef = { current: { id: 'a1', indice: 1 } }
  const grabandoRef = { current: false }
  const estados = []
  const detalles = []
  const reloj = crearRelojManual()
  const vigilar = evaluarVigilarRespuestas(async () => ({ indice: 2, texto: 'Respuesta' }), reloj, {
    activo, generacion, respuestaTardiaRef, ultimoIdLeidoRef, grabandoRef,
    setEstado: (e) => estados.push(e), ponerDetalle: (t) => detalles.push(t),
  })
  const parar = vigilar(1)
  assert.equal(reloj.ejecutarSiguiente(), true)
  await pausa()
  assert.equal(respuestaTardiaRef.current, null, 'con host viejo no se lee a ciegas')
  assert.ok(estados.includes('error'))
  assert.ok(detalles.some((d) => /host sin reiniciar/.test(d)))
  assert.equal(reloj.pendientes(), 1, 'debe reintentar el sondeo')
  parar()
}

function evaluarLeerRespuesta(ctx) {
  return crearFuncion(extraerInterior('leerRespuesta'),
    ['marcaDe', 'ultimoIdLeidoRef', 'baseSordoRef', 'respuestaTardiaRef', 'respuestaEnCursoRef',
      'vozRef', 'sordoRef', 'activo', 'generacion', 'setEstado', 'ponerDetalle', 'pedirVoz',
      'reproducir', 'cancelarActual', 'esperar'],
    ctx)
}

async function probarLerRespuestaTTS() {
  const activo = { current: true }
  const generacion = { current: 1 }
  const vozRef = { current: true }
  const sordoRef = { current: false }
  const previa = { id: 'a1', indice: 1 }
  const ultimoIdLeidoRef = { current: previa }
  const baseSordoRef = { current: previa }
  const j = { id: 'a2', indice: 2, texto: 'Nueva', final: true }
  const respuestaTardiaRef = { current: j }
  const respuestaEnCursoRef = { current: null }
  let pedidos = 0
  let reproducciones = 0
  const pedirVoz = async () => {
    pedidos += 1
    if (pedidos === 1) throw new Error('TTS 500')
    return 'audio'
  }
  const reproducir = async () => { reproducciones += 1 }
  const ler = evaluarLeerRespuesta({
    marcaDe, ultimoIdLeidoRef, baseSordoRef, respuestaTardiaRef, respuestaEnCursoRef,
    vozRef, sordoRef, activo, generacion, setEstado: () => {}, ponerDetalle: () => {},
    pedirVoz, reproducir, cancelarActual: { current: null }, esperar: async () => {},
  })

  await assert.rejects(ler(j, 1, false), /TTS 500/)
  assert.equal(ultimoIdLeidoRef.current.id, 'a1', 'si el TTS falla no se marca como leída')
  assert.equal(baseSordoRef.current.id, 'a1')
  assert.equal(respuestaTardiaRef.current, j, 'la respuesta tardía sigue pendiente')
  assert.equal(reproducciones, 0)

  await ler(j, 1, false)
  assert.equal(ultimoIdLeidoRef.current.id, 'a2', 'tras el TTS correcto sí se marca')
  assert.equal(baseSordoRef.current.id, 'a2')
  assert.equal(respuestaTardiaRef.current, null)
  assert.equal(reproducciones, 1)
  assert.equal(pedidos, 2)
}

async function probarLerRespuestaSinMicro() {
  const activo = { current: true }
  const generacion = { current: 1 }
  const vozRef = { current: true }
  const sordoRef = { current: true }
  const ultimoIdLeidoRef = { current: { id: 'a1', indice: 1 } }
  const baseSordoRef = { current: { id: 'a1', indice: 1 } }
  const respuestaTardiaRef = { current: null }
  const respuestaEnCursoRef = { current: null }
  const detalles = []
  let microUsado = null
  const ler = evaluarLeerRespuesta({
    marcaDe, ultimoIdLeidoRef, baseSordoRef, respuestaTardiaRef, respuestaEnCursoRef,
    vozRef, sordoRef, activo, generacion, setEstado: () => {}, ponerDetalle: (t) => detalles.push(t),
    pedirVoz: async () => 'audio',
    reproducir: async (blob, motivo, registrar, sinMicro) => { microUsado = sinMicro },
    cancelarActual: { current: null }, esperar: async () => {},
  })
  await ler({ id: 'a2', indice: 2, texto: 'Nueva', final: true }, 1, true)
  assert.ok(detalles.some((d) => /sin micrófono/.test(d)), 'el detalle debe decir que no hay micrófono')
  assert.equal(microUsado, true, 'no debe abrir el micrófono al leer en sordo')
}

async function probarPararYAlternar() {
  const activo = { current: true }
  const generacion = { current: 1 }
  const respuestaTardiaRef = { current: { id: 'a2', indice: 2, texto: 'Tardía', final: true } }
  const respuestaEnCursoRef = { current: null }
  const cancelarActual = { current: null }
  const abortarAsr = { current: null }
  const parar = crearFuncion(extraerInterior('parar'),
    ['activo', 'generacion', 'cancelarActual', 'abortarAsr', 'setEstado', 'ponerDetalle', 'respuestaTardiaRef', 'respuestaEnCursoRef', 'ultimoIdLeidoRef', 'baseSordoRef'],
    {
      activo, generacion, cancelarActual, abortarAsr,
      setEstado: () => {}, ponerDetalle: () => {}, respuestaTardiaRef, respuestaEnCursoRef,
      ultimoIdLeidoRef: { current: null }, baseSordoRef: { current: null },
    })
  parar()
  assert.equal(respuestaTardiaRef.current, null, 'el ✕ limpia la respuesta tardía pendiente')
  assert.equal(activo.current, false)

  respuestaTardiaRef.current = { id: 'a2', indice: 2, texto: 'Tardía', final: true }
  let lanzado = null
  const alternar = crearFuncion(extraerInterior('alternar'),
    ['activo', 'generacion', 'parar', 'bucle', 'respuestaTardiaRef'],
    {
      activo, generacion, parar, respuestaTardiaRef,
      bucle: (g) => { lanzado = g },
    })
  alternar()
  assert.equal(respuestaTardiaRef.current, null, 'al reanudar no queda una tardía de la sesión anterior')
  assert.equal(activo.current, true)
  assert.equal(lanzado, generacion.current, 'arranca el bucle con la generación nueva')
}

async function probarBaseInicialReintenta() {
  const activo = { current: true }
  const generacion = { current: 1 }
  const sordoRef = { current: false }
  const baseSordoRef = { current: null }
  const ultimoIdLeidoRef = { current: null }
  const respuestaTardiaRef = { current: null }
  const grabandoRef = { current: false }
  const abortarAsr = { current: null }
  const estados = []
  const detalles = []
  let llamadas = 0
  let vigilancias = 0
  const pedirUltima = async () => {
    llamadas += 1
    if (llamadas === 1) throw new Error('ultima 500')
    return { id: 'a1', indice: 1, texto: 'Vieja', final: true }
  }
  const esperar = async () => {
    assert.equal(vigilancias, 0, 'no se arranca la vigilancia con base desconocida')
  }
  const bucle = evaluarBucle({
    activo, generacion, ultimoRefresco: Date.now(), cargarAjustes: async () => {},
    sordoRef, setEstado: (e) => estados.push(e), ponerDetalle: (t) => detalles.push(t),
    pedirUltima, baseSordoRef, ultimoIdLeidoRef, marcaDe, esRespuestaNueva, hostSinFinal,
    leerRespuesta: async () => {}, esperar, grabandoRef,
    vigilarRespuestas: () => { vigilancias += 1; return () => {} },
    grabarFrase: async () => { throw new Error('cancelado') },
    motivoAborto: () => null, respuestaTardiaRef, abortarAsr,
    pedirAsr: async () => 'hola',
    props: { inputActions: { setDraft: () => {}, submit: () => {} } },
    esperarRespuesta: async () => { throw new Error('no debería llegar') },
  })
  await bucle(1)
  assert.equal(llamadas, 2, 'reintenta la base inicial')
  assert.ok(estados.includes('error'))
  assert.ok(detalles.some((d) => /base pendiente/.test(d)))
  assert.equal(ultimoIdLeidoRef.current.id, 'a1')
  assert.equal(vigilancias, 1, 'la vigilancia arranca con la base ya conocida')
}

// ---------------------------------------------------------------- P3 y P4

async function probarPararDuranteBaseInicial() {
  for (const desenlace of ['reject', 'resolve']) {
    const activo = { current: true }
    const generacion = { current: 1 }
    const sordoRef = { current: false }
    const baseSordoRef = { current: null }
    const ultimoIdLeidoRef = { current: null }
    const respuestaTardiaRef = { current: null }
    const grabandoRef = { current: false }
    const abortarAsr = { current: null }
    const estados = []
    const detalles = []
    let pendiente = null
    let esperas = 0
    const pedirUltima = () => new Promise((resolve, reject) => {
      pendiente = { resolve, reject }
    })
    const bucle = evaluarBucle({
      activo, generacion, ultimoRefresco: Date.now(), cargarAjustes: async () => {},
      sordoRef, setEstado: (e) => estados.push(e), ponerDetalle: (t) => detalles.push(t),
      pedirUltima, baseSordoRef, ultimoIdLeidoRef, marcaDe, esRespuestaNueva, hostSinFinal,
      leerRespuesta: async () => {}, esperar: async () => { esperas += 1 }, grabandoRef,
      vigilarRespuestas: () => () => {},
      grabarFrase: async () => { throw new Error('cancelado') },
      motivoAborto: () => null, respuestaTardiaRef, abortarAsr,
      pedirAsr: async () => 'hola',
      props: { inputActions: { setDraft: () => {}, submit: () => {} } },
      esperarRespuesta: async () => { throw new Error('no debería llegar') },
    })
    const promesa = bucle(1)
    await pausa() // deja que la petición inicial quede en vuelo
    assert.ok(pendiente, 'la petición inicial debe estar en vuelo')
    activo.current = false
    generacion.current = 2 // como haría parar() con el ✕
    if (desenlace === 'reject') pendiente.reject(new Error('ultima 500'))
    else pendiente.resolve({ id: 'a1', indice: 1, texto: 'Vieja', final: true })
    await promesa
    assert.equal(ultimoIdLeidoRef.current, null, `no debe adoptar la base tras el ✕ (${desenlace})`)
    assert.equal(baseSordoRef.current, null)
    assert.equal(esperas, 0, `no debe programar otro reintento tras el ✕ (${desenlace})`)
    assert.equal(estados.length, 0, `no debe pintar estado tras el ✕ (${desenlace})`)
    assert.equal(detalles.length, 0, `no debe pintar detalle tras el ✕ (${desenlace})`)
  }
}

async function probarPararDuranteTTS() {
  const activo = { current: true }
  const generacion = { current: 1 }
  const vozRef = { current: true }
  const sordoRef = { current: false }
  const previa = { id: 'a1', indice: 1 }
  const ultimoIdLeidoRef = { current: previa }
  const baseSordoRef = { current: previa }
  const respuestaTardiaRef = { current: null }
  const respuestaEnCursoRef = { current: null }
  const j = { id: 'a2', indice: 2, texto: 'Respuesta a medias', final: true }
  let resolverVoz = null
  let pedidos = 0
  let reproducciones = 0
  const pedirVoz = () => {
    pedidos += 1
    return new Promise((resolve) => { resolverVoz = resolve })
  }
  const reproducir = async () => { reproducciones += 1 }
  const ler = evaluarLeerRespuesta({
    marcaDe, ultimoIdLeidoRef, baseSordoRef, respuestaTardiaRef, respuestaEnCursoRef,
    vozRef, sordoRef, activo, generacion, setEstado: () => {}, ponerDetalle: () => {},
    pedirVoz, reproducir, cancelarActual: { current: null }, esperar: async () => {},
  })
  const parar = crearFuncion(extraerInterior('parar'),
    ['activo', 'generacion', 'cancelarActual', 'abortarAsr', 'setEstado', 'ponerDetalle', 'respuestaTardiaRef', 'respuestaEnCursoRef', 'ultimoIdLeidoRef', 'baseSordoRef'],
    {
      activo, generacion, cancelarActual: { current: null }, abortarAsr: { current: null },
      setEstado: () => {}, ponerDetalle: () => {}, respuestaTardiaRef, respuestaEnCursoRef,
      ultimoIdLeidoRef, baseSordoRef,
    })

  const promesa = ler(j, 1, false)
  await pausa()
  assert.equal(pedidos, 1, 'debe estar pidiendo la voz')
  assert.equal(respuestaEnCursoRef.current && respuestaEnCursoRef.current.id, 'a2')
  parar()
  assert.equal(ultimoIdLeidoRef.current.id, 'a2', 'el ✕ descarta la respuesta en curso')
  assert.equal(baseSordoRef.current.id, 'a2')
  assert.equal(respuestaEnCursoRef.current, null)
  resolverVoz('audio')
  await promesa
  assert.equal(reproducciones, 0, 'no debe reproducirla tras el ✕')
  assert.equal(esRespuestaNueva(j, ultimoIdLeidoRef.current), false,
    'al reanudar no debe verse como una respuesta nueva')
}

// ---------------------------------------------------------------- ejecución

const pruebas = [
  ['F1 host · preámbulo, tool, final', probarHostF1],
  ['F1/F2 cliente · esperar solo final y avisar del tiempo', probarClienteF1F2],
  ['F2 bucle · ultimaSeg y guardas', probarBucleF2],
  ['F3 cliente · base fiable con reintentos', probarClienteF3],
  ['F4 cliente · timeout por petición', probarTimeoutUltima],
  ['F4 cliente · error visible tras fallos consecutivos', probarErroresConsecutivos],
  ['F4 cliente · vigilante de 30 min con petición en vuelo', probarVigilante30Min],
  ['F4 bucle · el error se pinta en la pastilla', probarErrorVisibleEnBucle],
  ['F5 cliente · comparación por id, no por índice', probarClienteF5],
  ['F6 bucle · sordo conserva la base del turno', probarBucleF6],
  ['F7 vigilante · respuesta tardía nueva una sola vez', probarVigilanteRespuestas],
  ['F7 bucle · leer la tardía sin repetirla', probarBucleF7],
  ['H1 cliente · host sin final no espera 30 min', probarHostSinFinalEspera],
  ['H1 vigilante · host sin final avisa y reintenta', probarHostSinFinalVigilante],
  ['H2 cliente · TTS que falla no marca leída y se reintenta', probarLerRespuestaTTS],
  ['H3 cliente · ✕/reanudar limpia la tardía', probarPararYAlternar],
  ['H4 cliente · detalle correcto al leer sin micrófono', probarLerRespuestaSinMicro],
  ['H5 bucle · base inicial se reintenta antes de vigilar', probarBaseInicialReintenta],
  ['P3 bucle · ✕ durante la petición inicial', probarPararDuranteBaseInicial],
  ['P4 cliente · ✕ durante el TTS descarta la respuesta', probarPararDuranteTTS],
]

let fallos = 0
for (const [nombre, fn] of pruebas) {
  try {
    await fn()
    console.log('PASS · ' + nombre)
  } catch (e) {
    fallos += 1
    console.log('FAIL · ' + nombre + ' :: ' + ((e && e.message) || e))
  }
}

console.log(fallos === 0 ? `\n${pruebas.length}/${pruebas.length} pruebas pasan.` : `\n${fallos} prueba(s) fallaron.`)
process.exit(fallos === 0 ? 0 : 1)
