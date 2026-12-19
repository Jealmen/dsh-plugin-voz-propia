#!/usr/bin/env node
// pruebas/tiempos.mjs — Calidad del limpiador de voz: CITAS, HORAS, FECHAS y CANTIDADES.
//
// Solo LEE cliente/index.js y evalúa DICCIONARIO + humanizar + limpiarParaVoz (mismo patrón
// que pruebas/limpiador.mjs). No modifica el plugin.
//
// Uso:  node pruebas/tiempos.mjs
// Salida: tabla ENTRADA -> SALIDA, marca por caso, resumen por tipo y lista priorizada.
// Código de salida: 0 si no hay ningún caso GRAVE; 1 si hay alguno.
//
// Cómo se juzga cada caso:
//   GRAVE  · se pierde información (un número, una hora, una palabra) o el texto que llega
//            al TTS se leería mal de forma segura (símbolo por símbolo, pegado, absurdo).
//   AVISO  · el TTS puede leerlo bien o mal según el motor (unidades, %, miles, comillas).
//   OK     · el texto llega tal cual y es pronunciable.
//
// Nota sobre "pérdida de dígitos": cuando el limpiador deletrea una cifra (horas, fechas,
// teléfonos) no hay pérdida. Esos casos se marcan con `hablado: ['forma esperada', …]`: se
// salta el detector de pérdida y se EXIGE que la forma hablada aparezca, para que la prueba
// no se convierta en un "pasa siempre" si la regla desaparece o cambia de redacción.
// `vigila: [[regex, explicación, id, arreglo]]` registra un defecto menor conocido como AVISO.
//
// LÍMITE: esto juzga el texto, no el audio. El ritmo y las pausas del TTS no se pueden probar
// por texto: se midieron con ffmpeg sobre el teléfono (coma ~0,30 s → grupos pegados; punto
// ~0,91 s → bien separados). Un texto correcto puede sonar mal por ritmo y esta prueba no lo ve.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { paraLeer } from '../lib/index.js'

const RUTA_PLUGIN = fileURLToPath(new URL('../cliente/index.js', import.meta.url))
const fuente = readFileSync(RUTA_PLUGIN, 'utf8')

const trozos = {
  dic: fuente.match(/var DICCIONARIO = \[[\s\S]*?\n    \]/),
  hum: fuente.match(/function humanizar[\s\S]*?\n    \}/),
  lim: fuente.match(/function limpiarParaVoz[\s\S]*?\n    \}/),
}
for (const [clave, valor] of Object.entries(trozos)) {
  if (!valor) {
    console.error(`No pude extraer "${clave}" de ${RUTA_PLUGIN}. ¿Cambió el formato del archivo?`)
    process.exit(2)
  }
}

/* eslint-disable no-eval */
const DICCIONARIO = eval(trozos.dic[0].replace(/^var DICCIONARIO = /, ''))
const humanizar = eval('(' + trozos.hum[0] + ')')
var ajustes = { voz: 'es-VE-SebastianNeural' }
const limpiarParaVoz = eval('(' + trozos.lim[0] + ')')
/* eslint-enable no-eval */

const VOZ_ES = 'es-VE-SebastianNeural'

// ─────────────────────────────────────────────────────────────────────────────
// Detectores: qué forma del texto de SALIDA el TTS leería mal.
// ─────────────────────────────────────────────────────────────────────────────
const RIESGOS = [
  {
    id: 'hora',
    re: /(?:^|[^\d:])(\d{1,2}):(\d{2})(?::(\d{2}))?(?![\d:])/,
    nivel: 'GRAVE',
    dice: 'hora (o duración) con dos puntos: el TTS la lee dígito a dígito («quince dos puntos cuarenta y cinco»)',
    arreglo: 'regla antes de humanizar: \\b(\\d{1,2}):(\\d{2})\\b -> «las <hora> y <minutos>» (con «en punto» / «y media» / «menos cuarto»); 00:00 -> «las doce de la noche»',
  },
  {
    id: 'fecha-barra',
    re: /\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/,
    nivel: 'GRAVE',
    dice: 'fecha con barras: el TTS lee «nueve barra doce barra dos mil veintiséis» y el orden día/mes queda ambiguo',
    arreglo: '\\b(\\d{1,2})\\/(\\d{1,2})\\/(\\d{2,4})\\b -> «el <día> de <mes> de <año>» (día/mes en convención española)',
  },
  {
    id: 'fecha-iso',
    re: /\b(\d{4})-(\d{2})-(\d{2})\b/,
    nivel: 'GRAVE',
    dice: 'fecha ISO: el TTS lee «dos mil veintiséis menos doce menos nueve»',
    arreglo: '\\b(\\d{4})-(\\d{2})-(\\d{2})\\b -> «el <día> de <mes> de <año>», en la misma regla que las barras',
  },
  {
    id: 'fecha-guion',
    re: /\b(\d{1,2})-(\d{1,2})-(\d{4})\b/,
    nivel: 'GRAVE',
    dice: 'fecha con guiones: el TTS lee «nueve menos doce menos dos mil veintiséis»',
    arreglo: 'misma regla de fechas, aceptando /, - y . como separadores',
  },
  {
    id: 'miles',
    re: /\b\d{1,3}(?:\.\d{3})+\b/,
    nivel: 'AVISO',
    dice: 'separador de miles con punto: el TTS puede decir «uno punto quinientos» en vez de «mil quinientos»',
    arreglo: '\\b(\\d{1,3})((?:\\.\\d{3})+)\\b -> quitar los puntos y escribir la cifra en palabras («mil quinientos»)',
  },
  {
    id: 'porcentaje',
    re: /\b\d[\d.,]*\s?%/,
    nivel: 'AVISO',
    dice: 'porcentaje con signo: según el motor se oye «por ciento» o «tanto por ciento» o se salta el %',
    arreglo: '\\b(\\d+(?:[.,]\\d+)?)\\s?% -> «<cifra> por ciento»',
  },
  {
    id: 'moneda',
    re: /(?:[$€£]\s?\d[\d.,]*)|(?:\b\d[\d.,]*\s?[$€£])|(?:\b\d+(?:[.,]\d+)?\s?(?:USD|EUR|VES|Bs\.?|bolívares|dólares|euros)\b)/i,
    nivel: 'AVISO',
    dice: 'importe con símbolo: el TTS puede leer «diez» y callarse la moneda, o decir «diez símbolo del euro»',
    arreglo: 'símbolo y cifra -> «<cifra> euros / dólares / bolívares», eligiendo la moneda según el símbolo',
  },
  {
    id: 'telefono',
    re: /\+\d[\d\s().\-]{5,}\d/,
    nivel: 'GRAVE',
    dice: 'teléfono con +: el TTS lee «más cincuenta y ocho» y luego la retahíla de dígitos sin pausas',
    arreglo: '\\+\\d[\\d\\s]{6,} -> deletrear por grupos con comas: «más cinco ocho, cuatro uno dos, uno dos tres, cuatro cinco seis siete»',
  },
  {
    id: 'unidad',
    re: /\b\d+(?:[.,]\d+)?\s?(?:km|kg|cm|mm|min|s|V|W|GB|MB|Mbps|Hz)\b/,
    nivel: 'AVISO',
    dice: 'unidad abreviada: el TTS puede decir «ka eme» o «uve» en vez de «kilómetros» o «voltios»',
    arreglo: 'tabla de unidades: km->kilómetros, kg->kilos, cm->centímetros, mm->milímetros, min->minutos, V->voltios, W->vatios, GB->gigabytes, Hz->hercios',
  },
  {
    id: 'hora-h',
    re: /\b\d{1,2}\s?h\b/,
    nivel: 'AVISO',
    dice: '«19 h» deja la abreviatura suelta: el TTS puede decir «diecinueve hache»',
    arreglo: '\\b(\\d{1,2})\\s?h\\b -> «<hora> horas»',
  },
  {
    id: 'version',
    re: /\bv?\d+\.\d+\.\d+\b/,
    nivel: 'AVISO',
    dice: 'número de versión: el TTS lee «uve uno punto dos punto tres» o se salta puntos',
    arreglo: '\\bv?(\\d+)\\.(\\d+)\\.(\\d+)\\b -> «versión <n> punto <n> punto <n>»',
  },
  {
    id: 'medida-x',
    re: /\b\d+\s?[x×]\s?\d+\b/,
    nivel: 'AVISO',
    dice: 'medida con x: el TTS puede leer «cuatro equis cuatro» en vez de «cuatro por cuatro»',
    arreglo: '\\b(\\d+)\\s?[x×]\\s?(\\d+)\\b -> «<n> por <n>»',
  },
  {
    id: 'rango',
    re: /\b\d+\s?[-–]\s?\d+\b/,
    nivel: 'AVISO',
    dice: 'rango con guion: el TTS puede leer «quince menos veinte» o «quince guion veinte»',
    arreglo: '\\b(\\d+)\\s?[-–]\\s?(\\d+)\\b -> «de <n> a <n>»',
  },
  {
    id: 'pm',
    re: /\b\d{1,2}(?::\d{2})?\s?(?:am|pm|a\.\s?m\.|p\.\s?m\.)\b/i,
    nivel: 'GRAVE',
    dice: 'hora con am/pm: en español el TTS lee «siete treinta pe eme»',
    arreglo: '«7:30 pm» -> «siete y media de la tarde» (12 h -> mañana/tarde/noche)',
  },
  {
    id: 'contraccion',
    re: /\b(?:del|al)\s+el\s+[a-záéíóúñ]/i,
    nivel: 'GRAVE',
    dice: 'doble artículo por la contracción: queda «del el motor» / «al el servidor» y al leerlo suena roto',
    arreglo: 'tras el diccionario: \\b(del|al)\\s+el\\s -> "$1 " (del motor, al servidor)',
  },
  {
    id: 'de-el',
    re: /\b(?:de|a)\s+el\s+[a-záéíóúñ]/i,
    nivel: 'AVISO',
    dice: '«de el servicio» en vez de «del servicio»: se entiende, pero suena mal',
    arreglo: '\\bde\\s+el\\b -> del  y  \\ba\\s+el\\b -> al',
  },
  {
    id: 'mes-abrev',
    re: /\b\d{1,2}\s+de\s+(ene|feb|mar|abr|may|jun|jul|ago|sep|set|oct|nov|dic)\.?\b/i,
    nivel: 'AVISO',
    dice: 'mes abreviado: el TTS lee «nueve de dic», no «nueve de diciembre»',
    arreglo: 'tabla de meses abreviados -> nombre completo (dic->diciembre)',
  },
]

const TIPOS = Object.fromEntries(RIESGOS.map(r => [r.id, r]))
const ORDEN_TIPO = RIESGOS.map(r => r.id)

// ─────────────────────────────────────────────────────────────────────────────
// Utilidades de comprobación
// ─────────────────────────────────────────────────────────────────────────────
const escapar = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Tokens numéricos de un texto, con sus separadores internos. */
const tokensNumericos = t => String(t).match(/\d[\d.,:/+-]*\d|\d/g) || []

/** Dígitos presentes en un texto, sin separadores. */
const soloDigitos = t => String(t).replace(/\D+/g, '')

/** Tokens de la ENTRADA cuyos dígitos no aparecen en la SALIDA. */
function numerosPerdidos(entrada, salida) {
  const enSalida = soloDigitos(salida)
  const vistos = new Set()
  const perdidos = []
  for (const tok of tokensNumericos(entrada)) {
    const d = soloDigitos(tok)
    if (!d || vistos.has(tok + '@' + d)) continue
    vistos.add(tok + '@' + d)
    if (!enSalida.includes(d)) perdidos.push(tok)
  }
  return perdidos
}

/** Reemplazos del diccionario, para detectar palabras cortadas por falta de límites. */
const REEMPLAZOS = [...new Set(DICCIONARIO.map(d => d[1]))]
const RE_GLUE_ANTES = new RegExp('(?<=[A-Za-zÁÉÍÓÚÜÑáéíóúüñ])(' + REEMPLAZOS.map(escapar).join('|') + ')', 'i')
const RE_GLUE_DESPUES = new RegExp('(' + REEMPLAZOS.map(escapar).join('|') + ')(?=[A-Za-zÁÉÍÓÚÜÑáéíóúüñ])', 'i')

/** Entradas del diccionario que en la ENTRADA aparecen pegadas a otra palabra. */
function entradasPegadas(texto) {
  const pegadas = []
  for (const [de] of DICCIONARIO) {
    if (/^[A-Za-z0-9]+$/.test(de)) continue // esas ya llevan \b en humanizar
    const e = escapar(de)
    if (new RegExp('[A-Za-z0-9_]' + e + '|' + e + '[A-Za-z0-9_]', 'i').test(texto)) pegadas.push(de)
  }
  return pegadas
}

const cuenta = (t, c) => String(t).split(c).length - 1
const comillasBalanceadas = t => {
  const s = String(t)
  return cuenta(s, '"') % 2 === 0 && cuenta(s, '«') === cuenta(s, '»') && cuenta(s, '“') === cuenta(s, '”')
}

// ─────────────────────────────────────────────────────────────────────────────
// Batería
// ─────────────────────────────────────────────────────────────────────────────
const CASOS = [
  // ── 1. Comillas y diálogo ─────────────────────────────────────────────────
  { cat: 'comillas', t: 'Di exactamente: "funciona"', citas: ['"funciona"'], nota: 'las comillas no deben comerse ni cambiar el contenido' },
  { cat: 'comillas', t: 'Di exactamente: «funciona»', citas: ['«funciona»'] },
  { cat: 'comillas', t: "Él dijo: 'no vengo'", citas: ["'no vengo'"] },
  { cat: 'comillas', t: '«Me dijo "hola" y se fue»', citas: ['"hola"'], nota: 'cita anidada: se deben conservar las dos parejas' },
  { cat: 'comillas', t: '“Texto entre comillas tipográficas”', citas: ['Texto entre comillas tipográficas'] },
  { cat: 'comillas', t: 'Ella preguntó: «¿vienes?»', citas: ['¿vienes?'] },
  { cat: 'comillas', t: 'Di "1.500" y "15:45"', hablado: ['quince cuarenta y cinco'] },
  { cat: 'comillas', t: 'Dijo: "no_quiero_eso"', noDebe: [[/noquieroeso/, 'la regla de cursiva se comió los guiones bajos dentro de la cita: «no_quiero_eso» queda «noquieroeso»', 'cursiva']], nota: 'los guiones bajos activan la regla de cursiva markdown' },
  { cat: 'comillas', t: '**"funciona"**', citas: ['"funciona"'], nota: 'negrita alrededor de una cita' },

  // ── 2. Horas ──────────────────────────────────────────────────────────────
  { cat: 'horas', t: 'La reunión es a las 15:45.', hablado: ['quince cuarenta y cinco'] },
  { cat: 'horas', t: 'Empieza a las 9:00.', hablado: ['nueve en punto'] },
  { cat: 'horas', t: 'Son las 09:05 de la mañana.', hablado: ['nueve y cinco'] },
  { cat: 'horas', t: 'Quedamos a las 7:30 pm.', hablado: ['siete y media de la tarde'] },
  {
    cat: 'horas',
    t: 'Quedamos a las 7:30 pm. Luego cenamos.',
    hablado: ['siete y media de la tarde'],
    vigila: [[/tarde\s+Luego/, 'el «pm.» se come el punto y junta dos frases: queda «…de la tarde Luego cenamos»', 'punto-perdido', 'al sustituir una hora con am/pm, reañadir el punto final si el texto original lo tenía: if (/\\.$/.test(todo)) texto += \'.\'']],
  },
  { cat: 'horas', t: 'Salgo a las 19 h.' },
  { cat: 'horas', t: 'Llego a las tres y media.', estable: true, nota: 'forma ya hablada: no debe tocarse' },
  { cat: 'horas', t: 'El contador marca 00:00.', hablado: ['doce de la noche'] },
  { cat: 'horas', t: 'Cierra a las 24:00.', hablado: ['doce de la noche'] },
  { cat: 'horas', t: 'Almuerzo a las 12:00.', hablado: ['doce del mediodía'] },
  { cat: 'horas', t: 'Desde las 15:45 hasta las 16:30.', hablado: ['quince cuarenta y cinco', 'dieciséis y media'] },

  // ── 3. Fechas ─────────────────────────────────────────────────────────────
  { cat: 'fechas', t: 'La cita es el 9/12/2026.', hablado: ['nueve de diciembre de dos mil veintiséis'] },
  { cat: 'fechas', t: 'Vence el 2026-12-09.', hablado: ['nueve de diciembre de dos mil veintiséis'] },
  { cat: 'fechas', t: 'El 9 de diciembre de 2026 hay reunión.', estable: true, nota: 'fecha ya hablada' },
  { cat: 'fechas', t: 'Es el 9 de dic.', estable: true },
  { cat: 'fechas', t: 'Nací el 12/09/86.', hablado: ['doce de septiembre de mil novecientos ochenta y seis'], nota: 'año de dos cifras: 86 -> 1986' },
  { cat: 'fechas', t: 'Firmamos el 5/6/86.', hablado: ['cinco de junio de mil novecientos ochenta y seis'], nota: 'año de dos cifras: 86 -> 1986' },
  { cat: 'fechas', t: 'Vence el 3/4/26.', hablado: ['tres de abril de dos mil veintiséis'], nota: 'año de dos cifras: 26 -> 2026' },
  { cat: 'fechas', t: 'Nació el 7/8/09.', hablado: ['siete de agosto de dos mil nueve'], nota: 'año de dos cifras: 09 -> 2009' },
  { cat: 'fechas', t: 'El 1/2/29.', hablado: ['uno de febrero de dos mil veintinueve'], nota: 'frontera de la heurística: 29 -> 2029' },
  { cat: 'fechas', t: 'El 1/2/30.', hablado: ['uno de febrero de mil novecientos treinta'], nota: 'frontera de la heurística: 30 -> 1930' },
  { cat: 'fechas', t: '9. El 9 de diciembre hay reunión.', nota: 'una línea que empieza por «9.»' },

  // ── 4. Duraciones y rangos ────────────────────────────────────────────────
  { cat: 'duraciones', t: 'Tarda 2 h 30 min.' },
  { cat: 'duraciones', t: 'El vídeo dura 00:01:30.', hablado: ['un minuto y medio'] },
  { cat: 'duraciones', t: 'Abre de 9 a 11.', estable: true },
  { cat: 'duraciones', t: 'Espera 15-20 minutos.' },
  { cat: 'duraciones', t: 'Cuesta 1,5 h.' },
  { cat: 'duraciones', t: 'De 9:00 a 11:00.', hablado: ['nueve en punto', 'once en punto'] },
  { cat: 'duraciones', t: 'Dura 1 h 05 min.' },

  // ── 5. Cantidades y símbolos ──────────────────────────────────────────────
  { cat: 'cantidades', t: 'Hay 1.500 personas.' },
  { cat: 'cantidades', t: '1.500 personas llegaron.' },
  { cat: 'cantidades', t: 'Pesa 1,5 kg.' },
  { cat: 'cantidades', t: 'Sube un 45%.' },
  { cat: 'cantidades', t: 'Recorrí 3 km.' },
  { cat: 'cantidades', t: 'La red es de 220 V.' },
  { cat: 'cantidades', t: 'Cuesta 10 €.' },
  { cat: 'cantidades', t: 'Cuesta $5.' },
  { cat: 'cantidades', t: 'Llama al +58 412 1234567.', hablado: ['más cinco ocho. cuatro uno dos. uno dos tres cuatro cinco seis siete.'] },
  // Teléfonos: qué se deletrea y qué no (el ritmo de las pausas no se prueba aquí, ver nota final).
  { cat: 'cantidades', t: 'Llama al 612 345 678.', vigila: [[/\b\d{3}\s\d{3}\s\d{3}\b/, 'un número de 9 cifras sin «+» no se deletrea: se queda «612 345 678» y el TTS lo lee como tres cifras (seiscientos doce, trescientos cuarenta y cinco…)', 'telefono-sin-mas', 'ampliar la regla de teléfonos a 9 cifras españolas (612 345 678), no solo a los que empiezan por +']], nota: 'el código solo deletrea números que empiezan por «+»' },
  { cat: 'cantidades', t: 'Marca +1 (555) 123-4567 ya.', hablado: ['más uno. cinco cinco cinco. uno dos tres. cuatro cinco seis siete'], nota: 'paréntesis y guiones: se deletrea igual; los separadores marcan los grupos' },
  { cat: 'cantidades', t: 'Llama al +58 412 1234567 ext. 45.', hablado: ['más cinco ocho. cuatro uno dos. uno dos tres cuatro cinco seis siete'], vigila: [[/\bext\.?\s*\d/i, 'la extensión no se expande: queda «ext. 45» (el TTS lee «ext», aunque el 45 sí se lee como número)', 'extension', 'expandir «ext.» a «extensión» y decidir si la extensión se deletrea o se deja entera']], nota: 'extensión: el número principal sí se deletrea; la extensión no' },
  { cat: 'cantidades', t: 'Instala la v1.2.3.' },
  { cat: 'cantidades', t: 'La rc.2 falla.', aPalabras: true, citas: ['versión candidata dos'], noDebe: [/rc\.2/i], nota: 'el diccionario debería convertirla' },
  { cat: 'cantidades', t: 'Un motor 4x4.' },
  { cat: 'cantidades', t: 'El total es 1.500,50 €.' },

  // ── 6. Tiempos verbales: no tocar ─────────────────────────────────────────
  { cat: 'verbales', t: 'Ahora no puedo.', estable: true },
  { cat: 'verbales', t: 'Luego te llamo.', estable: true },
  { cat: 'verbales', t: 'Llego en dos horas.', estable: true },
  { cat: 'verbales', t: 'Lo hice hace tres días.', estable: true },
  { cat: 'verbales', t: 'Mañana lo vemos.', estable: true },
  { cat: 'verbales', t: 'Pasado mañana a las 8.', estable: true },

  // ── 7. No romper lo que ya funcionaba ─────────────────────────────────────
  { cat: 'no-romper', t: 'Mira C:\\Users\\Ana\\Documents\\TAREAS.md y dime.', perdidaEsperada: true, nota: 'la ruta se simplifica a propósito' },
  { cat: 'no-romper', t: 'Abre https://example.com/docs?v=1.2 y lee.', perdidaEsperada: true },
  { cat: 'no-romper', t: 'Está en lib/index.js.', citas: ['la parte del servidor'] },
  { cat: 'no-romper', t: 'Llamé a sessions.deriveMessages() y funcionó.', citas: ['la función que lee la conversación'] },
  { cat: 'no-romper', t: '**Importante**: revisa la lista', citas: ['Importante'] },
  // Integración cliente→host: el cliente ya no quita viñetas; las limpia paraLeer.
  { cat: 'no-romper', t: '- uno\n- dos\n- tres', host: true, citas: ['uno', 'dos', 'tres'], noDebe: [/[-–—]\s*(uno|dos|tres)/] },
  { cat: 'no-romper', t: '1. paso uno\n2. paso dos', perdidaEsperada: true, citas: ['paso uno', 'paso dos'] },
  { cat: 'no-romper', t: '| a | b |\n|---|---|\n| 1 | 2 |', perdidaEsperada: true, nota: 'solo tabla: limpiarParaVoz devuelve vacío' },
  { cat: 'no-romper', t: 'El archivo config.json y el package.json.', citas: ['archivo de ajustes', 'ficha del plugin'] },
  { cat: 'no-romper', t: 'Usa la API del backend en el host.' },
  { cat: 'no-romper', t: 'Done: **lib/index.js** is cached. See https://example.com/docs for details.', aviso: 'texto en inglés con voz española: el diccionario se aplica igual y deja una frase medio traducida («Done: la parte del servidor is cached…»)', nota: 'texto inglés con voz española' },
  { cat: 'no-romper', t: 'a ghost in the machine', estable: true, nota: '«ghost» no debe partirse en «g + el servidor + st»' },
  { cat: 'no-romper', t: 'El hostname y el localhost están bien.', estable: true },
  { cat: 'no-romper', t: '2 * 3 = 6', noDebe: [[/\b2\s+3\s*=/, 'quedó «2 3 = 6»: el asterisco de multiplicar se convirtió en espacio', 'multiplicacion']], nota: 'el asterisco de multiplicar' },
  { cat: 'no-romper', t: 'El campo se llama snake_case_total', noDebe: [[/snakecasetotal/, 'la regla de cursiva cruzó el identificador: «snake_case_total» queda «snakecasetotal»', 'cursiva']], nota: 'identificador con guiones bajos' },

  // ── 8. Límites del diccionario (palabras que lo contienen) ────────────────
  { cat: 'limites', t: 'Mira myconfig.json', nota: '«config.json» está dentro de otra palabra' },
  { cat: 'limites', t: 'El src.2 no compila', nota: '«rc.2» está dentro de otra palabra' },
  { cat: 'limites', t: 'Abre mipackage.json' },
  { cat: 'limites', t: 'Lee milib/index.js' },
  { cat: 'limites', t: 'El config.jsonx no existe' },

  // ── 8b. Contracciones: el diccionario mete un artículo detrás de del/al ───
  { cat: 'contracciones', t: 'La API del backend falla.' },
  { cat: 'contracciones', t: 'Llama al host.' },
  { cat: 'contracciones', t: 'Habla de la API.' },
  { cat: 'contracciones', t: 'Mejoró el frontend.' },

  // ── 9. Orden de reglas: URL y rutas antes/después del diccionario ─────────
  // Integración cliente→host: el cliente conserva la URL; el host la lee como «un enlace».
  { cat: 'orden', t: 'Mira https://example.com/docs/guia.md para más.', host: true, noDebe: [[/documento guia|guia\.md/, 'la URL se convirtió antes de borrarse y dejó un residuo: «un enlace documento guia»', 'url-residuo']] },
  { cat: 'orden', t: 'Ver https://example.com/lib/index.js ahora.', noDebe: [[/enlace parte del servidor/, 'la URL se convirtió antes de borrarse y dejó «un enlace parte del servidor»', 'url-residuo']] },
  { cat: 'orden', t: 'Abre C:\\Program Files\\app\\config.json ya.', noDebe: [[/Program en C:|Files app/, 'la ruta con espacios se parte: queda «Program en C: Files app…»', 'ruta-espacios']], nota: 'ruta con espacios' },
  { cat: 'orden', t: '#1 en ventas', aviso: '«#1» pierde la almohadilla por la regla de títulos: se lee «uno en ventas», aceptable pero se pierde el símbolo' },

  // ── 10. El interruptor de idioma (ajustes.voz) ────────────────────────────
  { cat: 'voz-ingles', voz: 'en-US-JennyNeural', t: 'Está en lib/index.js.', aviso: 'con voz inglesa el diccionario no se aplica, pero la regla genérica de archivos deja «lib/el archivo index»', nota: 'con voz inglesa no debe aplicarse el diccionario' },
  { cat: 'voz-ingles', voz: 'en-US-JennyNeural', t: 'The host is down again.', nota: 'con voz inglesa «host» no debe cambiar' },
]

// ─────────────────────────────────────────────────────────────────────────────
// Ejecución y evaluación
// ─────────────────────────────────────────────────────────────────────────────
const resultados = []
for (const caso of CASOS) {
  ajustes.voz = caso.voz || VOZ_ES
  let salida = ''
  let excepcion = null
  try {
    salida = limpiarParaVoz(caso.t)
    if (caso.host) salida = paraLeer(salida, ajustes.voz)
  } catch (e) {
    excepcion = e
  }
  const motivos = []

  if (excepcion) {
    motivos.push({ nivel: 'GRAVE', id: 'excepcion', dice: 'limpiarParaVoz lanzó: ' + excepcion.message, arreglo: 'revisar la regla que falla' })
  } else {
    // a) pérdida de números
    //    Con `hablado` se salta: la cifra no se pierde, se deletrea a propósito, y es
    //    la comprobación a2) la que vigila que la forma hablada siga apareciendo.
    if (!caso.perdidaEsperada && !caso.aPalabras && !caso.hablado && caso.cat !== 'limites') {
      const perdidos = numerosPerdidos(caso.t, salida)
      if (perdidos.length) {
        motivos.push({
          nivel: 'GRAVE',
          id: 'perdida',
          dice: 'desaparecen números de la entrada: ' + perdidos.join(', '),
          arreglo: 'ninguna regla de recorte debe aplicarse a cifras: revisar `^\\s*\\d+[.)]\\s+` y el orden de humanizar',
        })
      }
    }
    // a2) forma hablada esperada: la cifra debe oírse, deletreada, tal como se espera.
    //     Si la regla de horas/fechas/teléfonos desaparece o cambia de redacción, esto falla.
    for (const frase of caso.hablado || []) {
      if (!salida.toLowerCase().includes(frase.toLowerCase())) {
        motivos.push({
          nivel: 'GRAVE',
          id: 'hablado',
          dice: 'no aparece la forma hablada esperada: «' + frase + '»',
          arreglo: 'la regla que deletrea horas/fechas/teléfonos dejó de aplicarse o cambió de redacción',
        })
      }
    }
    // b) texto que debía conservarse (entre comillas o literal)
    for (const cita of caso.citas || []) {
      if (!salida.toLowerCase().includes(cita.toLowerCase())) {
        motivos.push({
          nivel: 'GRAVE',
          id: 'cita',
          dice: 'desapareció texto que debía conservarse: «' + cita + '»',
          arreglo: 'las comillas y el marcado deben ignorarse, pero el contenido no puede tocarse',
        })
      }
    }
    // noDebe: regex suelta, [regex, explicación] o [regex, explicación, id]
    for (const item of caso.noDebe || []) {
      const [re, dice, id] = Array.isArray(item) ? item : [item, null, null]
      const m = salida.match(re)
      if (m) {
        motivos.push({
          nivel: 'GRAVE',
          id: id || 'noDebe',
          dice: dice || 'aparece lo que no debería: ' + m[0],
          arreglo: 'revisar la regla u orden de reglas que lo produce',
        })
      }
    }
    // aviso declarado a mano
    if (caso.aviso) motivos.push({ nivel: 'AVISO', id: 'manual', dice: caso.aviso, arreglo: 'ver nota del caso' })
    // vigila: [regex, explicación, id, arreglo] -> AVISO si aparece (defecto menor conocido)
    for (const item of caso.vigila || []) {
      const [re, dice, id, arreglo] = item
      if (re.test(salida)) motivos.push({ nivel: 'AVISO', id: id || 'vigila', dice, arreglo: arreglo || 'ver nota del caso' })
    }
    // c) diccionario que corta palabras
    const pegadas = entradasPegadas(caso.t)
    const mGlue = salida.match(RE_GLUE_ANTES) || salida.match(RE_GLUE_DESPUES)
    if (pegadas.length && mGlue) {
      const pos = mGlue.index ?? 0
      const ctx = salida.slice(Math.max(0, pos - 12), pos + 46).trim()
      motivos.push({
        nivel: 'GRAVE',
        id: 'limites',
        dice: 'el diccionario sustituye dentro de otra palabra («' + pegadas.join('», «') + '»): queda …' + ctx + '…',
        arreglo: 'poner \\b…\\b también a las entradas con punto (config.json, rc.2, lib/index.js…) o comprobar que el carácter anterior y posterior no sea [\\w.]',
      })
    }
    // d) comillas descompensadas
    if (comillasBalanceadas(caso.t) && !comillasBalanceadas(salida)) {
      motivos.push({ nivel: 'GRAVE', id: 'comillas', dice: 'quedan comillas descompensadas (se comió una)', arreglo: 'no dejar que las reglas de markdown crucen comillas' })
    }
    // e) formatos que el TTS lee símbolo por símbolo
    const disparados = new Set()
    for (const r of RIESGOS) {
      if (disparados.has(r.id)) continue
      if (r.id === 'rango' && /(\d{4}-\d{2}-\d{2}|\d{1,2}-\d{1,2}-\d{4})/.test(salida)) continue // la fecha ya avisa
      const m = salida.match(r.re)
      if (m) {
        disparados.add(r.id)
        motivos.push({ nivel: r.nivel, id: r.id, dice: r.dice, muestra: m[0].trim(), arreglo: r.arreglo })
      }
    }
    // f) casos que debían quedar igual
    if (caso.estable && salida !== caso.t) {
      motivos.push({ nivel: 'AVISO', id: 'estable', dice: 'el texto ya era pronunciable y cambió: «' + salida + '»', arreglo: 'exceptuar estas formas de la regla que las toque' })
    }
  }

  const nivel = motivos.some(m => m.nivel === 'GRAVE') ? 'GRAVE' : motivos.length ? 'AVISO' : 'OK'
  resultados.push({ caso, salida, motivos, nivel })
}

// ─────────────────────────────────────────────────────────────────────────────
// Impresión
// ─────────────────────────────────────────────────────────────────────────────
const CATS = [...new Set(resultados.map(r => r.caso.cat))]
const ETIQUETA_CAT = {
  comillas: 'Comillas y diálogo',
  horas: 'Horas',
  fechas: 'Fechas',
  duraciones: 'Duraciones y rangos',
  cantidades: 'Cantidades y símbolos',
  verbales: 'Tiempos verbales (no tocar)',
  'no-romper': 'Lo que ya funcionaba',
  contracciones: 'Contracciones (del / al)',
  limites: 'Límites del diccionario',
  orden: 'Orden de reglas (URL / rutas)',
  'voz-ingles': 'Interruptor de idioma (voz en inglés)',
}
const MARCA = { OK: 'OK    ', AVISO: 'AVISO ', GRAVE: 'GRAVE ' }

console.log('')
console.log('BATERÍA DEL LIMPIADOR DE VOZ · citas, horas, fechas y cantidades')
console.log('Fuente : ' + RUTA_PLUGIN)
console.log('Voz ES : ' + VOZ_ES + '  (el diccionario se aplica)')
console.log('Casos  : ' + resultados.length)
console.log('')

let n = 0
for (const cat of CATS) {
  const delCat = resultados.filter(r => r.caso.cat === cat)
  console.log('── ' + ETIQUETA_CAT[cat] + ' ' + '─'.repeat(Math.max(4, 60 - ETIQUETA_CAT[cat].length)))
  for (const r of delCat) {
    n++
    const num = String(n).padStart(2, '0')
    console.log(`#${num}  ENTRADA · ${r.caso.t.replace(/\n/g, '\\n')}`)
    const vacio = r.salida === ''
    console.log(`     SALIDA  · ${vacio ? '(vacío)' : r.salida.replace(/\n/g, '\\n')}`)
    if (r.nivel === 'OK') {
      console.log(`     OK      · sin cambios${r.caso.estable ? ' (correcto: ya era pronunciable)' : ''}`)
    } else {
      for (const m of r.motivos) {
        console.log(`     ${MARCA[m.nivel]}· ${m.dice}${m.muestra ? `  [${m.muestra}]` : ''}`)
        if (m.arreglo) console.log(`             arreglo: ${m.arreglo}`)
      }
    }
    if (r.caso.nota) console.log(`             nota: ${r.caso.nota}`)
    console.log('')
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Resumen y prioridades
// ─────────────────────────────────────────────────────────────────────────────
const total = { GRAVE: 0, AVISO: 0, OK: 0 }
for (const r of resultados) total[r.nivel]++

console.log('═'.repeat(70))
console.log(`RESUMEN · ${resultados.length} casos · OK ${total.OK} · AVISO ${total.AVISO} · GRAVE ${total.GRAVE}`)
console.log('')

for (const cat of CATS) {
  const delCat = resultados.filter(r => r.caso.cat === cat)
  const g = delCat.filter(r => r.nivel === 'GRAVE').length
  const a = delCat.filter(r => r.nivel === 'AVISO').length
  const o = delCat.length - g - a
  console.log(`  ${(ETIQUETA_CAT[cat] + ' ').padEnd(40, '.')} ${g} grave(s) · ${a} aviso(s) · ${o} ok`)
}

const porTipo = new Map()
for (const r of resultados) {
  for (const m of r.motivos) {
    const t = porTipo.get(m.id) || { nivel: m.nivel, casos: [], dice: m.dice, arreglo: m.arreglo }
    if (m.nivel === 'GRAVE') t.nivel = 'GRAVE'
    t.casos.push(String(resultados.indexOf(r) + 1).padStart(2, '0'))
    porTipo.set(m.id, t)
  }
}
const tipos = [...porTipo.entries()].sort((a, b) => {
  const ga = a[1].nivel === 'GRAVE' ? 0 : 1
  const gb = b[1].nivel === 'GRAVE' ? 0 : 1
  return ga - gb || b[1].casos.length - a[1].casos.length
})

console.log('')
console.log('═'.repeat(70))
console.log('LISTA PRIORIZADA · lo que el TTS leería mal (y el arreglo propuesto)')
console.log('')
let prioridad = 0
for (const [id, t] of tipos) {
  prioridad++
  const etiqueta = (t.nivel === 'GRAVE' ? 'P' + prioridad : 'aviso') + ' · ' + id
  console.log(`${etiqueta}  (${t.casos.length} caso(s): #${t.casos.join(', #')})`)
  console.log(`  qué pasa : ${t.dice}`)
  console.log(`  arreglo  : ${t.arreglo || TIPOS[id]?.arreglo || '—'}`)
  console.log('')
}

console.log('NOTA · esta batería juzga el TEXTO que llega al TTS, no su ritmo ni su prosodia.')
console.log('       Las pausas entre grupos del teléfono se midieron con ffmpeg, no aquí: con coma')
console.log('       eran de ~0,30 s y los grupos se pegaban; con punto son de ~0,91 s y se separan.')
console.log('       Un texto correcto puede sonar mal por ritmo, y eso esta prueba no lo ve.')

process.exitCode = total.GRAVE > 0 ? 1 : 0
console.log(total.GRAVE === 0 ? 'Resultado: sin casos graves.' : `Resultado: ${total.GRAVE} caso(s) GRAVE(s) — el texto llega mal al TTS.`)
