#!/usr/bin/env node
// Pruebas unitarias de `paraLeer` (lib/index.js): el texto que se manda a edge-tts
// no debe leerse con Markdown, tablas crudas, codigo ni simbolos raros.
//
// Uso: node pruebas/leer.mjs
// No habla con el harness ni modifica nada.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { paraLeer } from '../lib/index.js'

// Para el caso de integración H1 se evalúa el limpiador real del cliente, igual
// que hacen pruebas/limpiador.mjs y pruebas/tiempos.mjs.
const fuenteCliente = readFileSync(new URL('../cliente/index.js', import.meta.url), 'utf8')
const trozos = {
  dic: fuenteCliente.match(/var DICCIONARIO = \[[\s\S]*?\n    \]/),
  hum: fuenteCliente.match(/function humanizar[\s\S]*?\n    \}/),
  lim: fuenteCliente.match(/function limpiarParaVoz[\s\S]*?\n    \}/),
}
for (const [clave, valor] of Object.entries(trozos)) {
  if (!valor) throw new Error(`No pude extraer "${clave}" de cliente/index.js`)
}
const DICCIONARIO = eval(trozos.dic[0].replace(/^var DICCIONARIO = /, ''))
const humanizar = eval('(' + trozos.hum[0] + ')')
const ajustes = { voz: 'es-VE-SebastianNeural' }
const limpiarParaVoz = eval('(' + trozos.lim[0] + ')')

// F4: más de 6400 tramos protegidos por el cliente (antes el marcador PUA se agotaba).
const CODIGOS_F4 = Array.from({ length: 6401 }, (_, i) => '`x' + i + '`').join(' ')
const ESPERADO_F4 = Array.from({ length: 6401 }, (_, i) => 'x' + i).join(' ')

// B3: marcadores literales cruzados que antes hacían oscilar la restauración.
const G0 = String.fromCharCode(1) + 'G0' + String.fromCharCode(1)
const G1 = String.fromCharCode(1) + 'G1' + String.fromCharCode(1)
const ENTRADA_B3 = '`' + G1 + '` y `' + G0 + '`'
const ESPERADO_B3 = G1 + ' y ' + G0
const BARRAS = String.fromCharCode(92)

const casos = [
  {
    nombre: 'frase real con proporcion y estado',
    entrada: '31/31 PASS — U4 incluido',
    esperado: '31 de 31 aprobado, U4 incluido',
  },
  {
    nombre: 'tabla Markdown sin pipes ni separadores',
    entrada: '| Prueba | Resultado |\n|---|---|\n| S0 | PASS |\n| U4 | FAIL |',
    esperado: 'Prueba, Resultado. S0, aprobado. U4, falló.',
  },
  {
    nombre: 'enlace Markdown: queda el texto, no la URL',
    entrada: 'Mira [la guía](https://ejemplo.com/guia) para más.',
    esperado: 'Mira la guía para más.',
  },
  {
    nombre: 'imagen Markdown: queda el texto alternativo',
    entrada: '![diagrama](https://ejemplo.com/diagrama.png) listo',
    esperado: 'diagrama listo',
  },
  {
    nombre: 'negritas y cursivas',
    entrada: 'Esto es **importante** y _también_ esto.',
    esperado: 'Esto es importante y también esto.',
  },
  {
    nombre: 'bloque de codigo: no se lee el codigo',
    entrada: 'Antes\n```js\nconst x = 1\n```\nDespués',
    esperado: 'Antes bloque de código Después',
  },
  {
    nombre: 'numeros, horas, fechas, N s y U4 intactos',
    entrada: 'El 9/12/2026 a las 15:45, 31/31 y N s con U4.',
    esperado: 'El 9/12/2026 a las 15:45, 31 de 31 y N s con U4.',
  },
  {
    nombre: 'simbolos matematicos y direccionales',
    entrada: '2 + 3 = 5; 50% de 4 × 2; A → B · C — D',
    esperado: '2 más 3 igual a 5; 50 por ciento de 4 por 2; A a B, C, D',
  },
  {
    nombre: 'URL suelta: no se lee',
    entrada: 'Ver https://example.com/a?x=1 y [esto](https://x.y) ya.',
    esperado: 'Ver un enlace y esto ya.',
  },
  {
    nombre: 'titulos, viñetas, cita, separador y negritas',
    entrada: '# Título\n- uno\n- dos\n> cita\n---\n**fin**',
    esperado: 'Título uno dos cita fin',
  },
  {
    nombre: 'rutas legibles (sin barra diagonal)',
    entrada: 'lib/index.js y C:\\Users\\Ana\\voz',
    esperado: 'lib index.js y C: Users Ana voz',
  },
  {
    nombre: 'palabras tecnicas de tabla corta',
    entrada: 'PASS FAIL OK INFO SKIP WARN ERROR',
    esperado: 'aprobado falló correcto información omitido aviso error',
  },
  {
    nombre: 'palabras normales no se traducen',
    entrada: 'Todo el mundo tiene un error de tipeo.',
    esperado: 'Todo el mundo tiene un error de tipeo.',
  },
  {
    nombre: 'comillas y tildes se conservan',
    entrada: '«mañana» y "niño": sí.',
    esperado: '«mañana» y "niño": sí.',
  },
  {
    nombre: 'H2 voz inglesa: no usa sustituciones españolas',
    entrada: '31/31 PASS — U4 incluido',
    voz: 'en-US-AvaNeural',
    esperado: '31 of 31 PASS, U4 incluido',
  },
  {
    nombre: 'H3 pipe dentro de código en línea no parte la tabla',
    entrada: '| `a|b` | C |\n| A \\| B | C |',
    esperado: 'a b, C. A B, C.',
  },
  {
    nombre: 'H3 prosa con pipe no se trata como tabla',
    entrada: 'Una prosa con | suelto y más.',
    esperado: 'Una prosa con suelto y más.',
  },
  {
    nombre: 'H4 etiquetas HTML y entidades básicas',
    entrada: '<b>hola</b> y &amp; &nbsp; fin',
    esperado: 'hola y & fin',
  },
  {
    nombre: 'H5 enlaces con corchetes y paréntesis anidados',
    entrada: 'Mira [texto con [corchete]](https://ejemplo.com/Foo_(bar)) y [x](https://a/b(c(d))) fin',
    esperado: 'Mira texto con corchete y x fin',
  },
  {
    nombre: 'texto vacío sigue vacío',
    entrada: '',
    esperado: '',
  },
  {
    nombre: 'H6 texto que queda vacío: fallback español',
    entrada: '[ ]',
    esperado: 'Te lo dejo escrito en el chat.',
  },
  {
    nombre: 'H6 texto que queda vacío: fallback inglés',
    entrada: '[ ]',
    voz: 'en-US-AvaNeural',
    esperado: 'I left it in the chat.',
  },
  {
    nombre: 'H1 integración: tabla, imagen y bloque ~~~ llegan al host',
    entrada: '| Prueba | Resultado |\n|---|---|\n| S0 | PASS |\n![diagrama](https://ejemplo.com/diagrama.png)\n~~~js\nconst x = 1\n~~~',
    marcas: ['|', '![', '~~~'],
    cliente: true,
    esperado: 'Prueba, Resultado. S0, aprobado. diagrama bloque de código',
  },
  {
    nombre: 'H1 integración: fence sin cerrar llega intacto',
    entrada: 'Antes\n```js\nconst x = 1\nDespués',
    marcas: ['```'],
    cliente: true,
    esperado: 'Antes bloque de código',
  },
  {
    nombre: 'H1 integración: código dentro de enlace no deja marcadores',
    entrada: 'Mira [`código`](https://ejemplo.com/x) y sigue.',
    marcas: ['[`código`](https://ejemplo.com/x)'],
    cliente: true,
    esperado: 'Mira código y sigue.',
  },
  {
    nombre: 'H1 integración: fences mixtos no dejan marcadores',
    entrada: 'Antes\n```js\n~~~\nconst x = 1\n~~~',
    marcas: ['```', '~~~'],
    cliente: true,
    esperado: 'Antes bloque de código',
  },
  {
    nombre: 'F1 autolink https',
    entrada: '<https://ejemplo.com>',
    esperado: 'un enlace',
  },
  {
    nombre: 'F1 autolink mailto',
    entrada: '<mailto:a@b.com>',
    esperado: 'un enlace',
  },
  {
    nombre: 'F1 autolink correo',
    entrada: '<a@b.com>',
    esperado: 'un enlace',
  },
  {
    nombre: 'F1 genéricos no se confunden con etiquetas',
    entrada: 'Promise<void> y List<T>',
    esperado: 'Promise<void> y List<T>',
  },
  {
    nombre: 'F1 comparación con <...> no se come texto',
    entrada: 'si a <b y c> d',
    esperado: 'si a <b y c> d',
  },
  {
    nombre: 'F1 etiqueta real con atributos sí se quita',
    entrada: '<a href="https://ejemplo.com">texto</a>',
    esperado: 'texto',
  },
  {
    nombre: 'F2 código en línea conserva identificadores',
    entrada: 'Código: `foo_bar`, `a[0]`, `x*y`, `<b>`, `C#`.',
    esperado: 'Código: foo_bar, a[0], x*y, <b>, C#.',
  },
  {
    nombre: 'F3 entidades antes de etiquetas',
    entrada: '&lt;b&gt;hola&lt;/b&gt;',
    esperado: 'hola',
  },
  {
    nombre: 'F4 cliente: más de 6400 tramos protegidos',
    entrada: CODIGOS_F4,
    marcas: ['`x6400`'],
    cliente: true,
    esperado: ESPERADO_F4,
  },
  {
    nombre: 'B1 etiquetas de una letra sin pareja no se comen List<b>/List<a>',
    entrada: 'List<b> y List<a>',
    esperado: 'List<b> y List<a>',
  },
  {
    nombre: 'B1 etiquetas de una letra con pareja sí se quitan',
    entrada: '<b>hola</b> y <i>adiós</i>',
    esperado: 'hola y adiós',
  },
  {
    nombre: 'B1 anidados de una letra se emparejan bien',
    entrada: '<b>uno <b>dos</b> tres</b>',
    esperado: 'uno dos tres',
  },
  {
    nombre: 'B2 script: contenido no se lee',
    entrada: 'Antes <script>alert("x")</script> después',
    esperado: 'Antes después',
  },
  {
    nombre: 'B2 style: contenido no se lee',
    entrada: '<style>body{color:red}</style> fin',
    esperado: 'fin',
  },
  {
    nombre: 'B2 svg: contenido no se lee',
    entrada: '<svg><text>no</text></svg> fin',
    esperado: 'fin',
  },
  {
    nombre: 'B2 math: contenido no se lee',
    entrada: '<math><mi>x</mi></math> fin',
    esperado: 'fin',
  },
  {
    nombre: 'B2 input autofocus se quita',
    entrada: '<input autofocus> Hola',
    esperado: 'Hola',
  },
  {
    nombre: 'B2 video playsinline se quita',
    entrada: '<video playsinline> Hola',
    esperado: 'Hola',
  },
  {
    nombre: 'B2 meta/link se quitan',
    entrada: '<meta charset="utf-8"><link rel="x"> Hola',
    esperado: 'Hola',
  },
  {
    nombre: 'Documentación: bloque de código en inglés',
    entrada: 'Antes\n```js\nconst x = 1\n```\nDespués',
    voz: 'en-US-AvaNeural',
    esperado: 'Antes code block Después',
  },
  {
    nombre: 'B3 cliente: marcadores literales cruzados no cuelgan',
    entrada: ENTRADA_B3,
    cliente: true,
    permitirMarcadores: true,
    esperado: ESPERADO_B3,
  },
  {
    nombre: 'F1 script sin cerrar no se come el resto',
    entrada: 'Para cerrar usa <script> y luego sigue el texto.',
    esperado: 'Para cerrar usa y luego sigue el texto.',
  },
  {
    nombre: 'F1 style sin cerrar no se come el resto',
    entrada: 'Explica <style> y luego más prosa.',
    esperado: 'Explica y luego más prosa.',
  },
  {
    nombre: 'F1 script sin cerrar (entidad) no se come el resto',
    entrada: 'Esto es &lt;script&gt; y sigue la frase.',
    esperado: 'Esto es y sigue la frase.',
  },
  {
    nombre: 'F2 <u> y <s> en la pila de una letra',
    entrada: '<u>hola</u> y <s>adiós</s>',
    esperado: 'hola y adiós',
  },
  {
    nombre: 'F2 whitelist kbd/var/fieldset/legend',
    entrada: '<fieldset><legend>Datos</legend><kbd>x</kbd> <var>y</var></fieldset>',
    esperado: 'Datos x y',
  },
  {
    nombre: 'F2 una letra sin pareja sigue intacta (u/s)',
    entrada: 'List<u> y List<s>',
    esperado: 'List<u> y List<s>',
  },
  {
    nombre: 'P2 genérico con etiqueta real: Promise<Input>',
    entrada: 'Promise<Input>',
    esperado: 'Promise<Input>',
  },
  {
    nombre: 'P2 genérico con etiqueta real: Promise<Data>',
    entrada: 'Promise<Data>',
    esperado: 'Promise<Data>',
  },
  {
    nombre: 'P2 genérico con dos parámetros: Map<Option, Value>',
    entrada: 'Map<Option, Value>',
    esperado: 'Map<Option, Value>',
  },
  {
    nombre: 'P2 genérico con etiqueta real: List<Select>',
    entrada: 'List<Select>',
    esperado: 'List<Select>',
  },
  {
    nombre: 'P2 lista de genéricos con etiquetas reales',
    entrada: 'List<Option>, List<Source>, List<Address>, List<Menu>, List<Section>, List<Time>, List<Title>, List<Style>, List<Script>, List<Select>',
    esperado: 'List<Option>, List<Source>, List<Address>, List<Menu>, List<Section>, List<Time>, List<Title>, List<Style>, List<Script>, List<Select>',
  },
  {
    nombre: 'P2 etiqueta real con pareja: <div>hola</div>',
    entrada: '<div>hola</div>',
    esperado: 'hola',
  },
  {
    nombre: 'P2 void con atributo: <input autofocus>',
    entrada: '<input autofocus> Hola',
    esperado: 'Hola',
  },
  {
    nombre: 'P2 void suelto: <br>',
    entrada: '<br> Hola',
    esperado: 'Hola',
  },
  {
    nombre: 'P3 código en línea: cliente/index.js sin «barra»',
    entrada: '`cliente/index.js`',
    esperado: 'cliente index.js',
  },
  {
    nombre: 'P3 código en línea: lib\\index.js sin «barra»',
    entrada: '`lib' + BARRAS + 'index.js`',
    esperado: 'lib index.js',
  },
  {
    nombre: 'P3 rutas en código dentro de una frase',
    entrada: 'Modificados: `cliente/index.js`, `lib/index.js` y `README.md`.',
    esperado: 'Modificados: cliente index.js, lib index.js y README.md.',
  },
  {
    nombre: 'P3 ruta con barra invertida dentro de una frase',
    entrada: 'Ruta en código: `lib' + BARRAS + 'index.js`',
    esperado: 'Ruta en código: lib index.js',
  },
  {
    nombre: 'P3/F2 identificadores intactos junto a rutas',
    entrada: '`cliente/index.js`, `foo_bar`, `a[0]`, `x*y`, `C#`, `<b>`',
    esperado: 'cliente index.js, foo_bar, a[0], x*y, C#, <b>',
  },
  {
    nombre: 'P3 pipe dentro de código sigue siendo pausa',
    entrada: '`a|b`',
    esperado: 'a b',
  },
]

let fallos = 0
for (const caso of casos) {
  ajustes.voz = caso.voz || 'es-VE-SebastianNeural'
  let base = caso.entrada
  let obtenido = null
  try {
    if (caso.cliente) {
      base = limpiarParaVoz(caso.entrada)
      for (const marca of caso.marcas || []) {
        assert.ok(base.includes(marca), 'el cliente no conservó ' + JSON.stringify(marca))
      }
      if (!caso.permitirMarcadores) {
        assert.ok(!/[\u0001\uE000-\uF8FF]/.test(base), 'quedaron marcadores internos del cliente')
      }
    }
    obtenido = paraLeer(base, caso.voz)
    assert.equal(obtenido, caso.esperado)
    console.log('PASS · ' + caso.nombre)
  } catch (e) {
    fallos += 1
    console.log('FAIL · ' + caso.nombre)
    console.log('  entrada : ' + JSON.stringify(caso.entrada))
    if (caso.cliente) console.log('  intermedio: ' + JSON.stringify(base))
    console.log('  esperado: ' + JSON.stringify(caso.esperado))
    console.log('  obtenido: ' + JSON.stringify(obtenido))
  }
}

// Guardas extra: lo que nunca deberia oirse en estos casos.
const tabla = paraLeer(casos[1].entrada)
if (/\||---/.test(tabla)) {
  fallos += 1
  console.log('FAIL · la tabla aun contiene pipes o separadores')
}
const codigo = paraLeer(casos[5].entrada)
if (/const|```/.test(codigo)) {
  fallos += 1
  console.log('FAIL · el codigo del bloque no se sustituyo')
}
const rutas = paraLeer(casos[10].entrada)
if (/[/\\]|barra diagonal/i.test(rutas)) {
  fallos += 1
  console.log('FAIL · la ruta aun contiene barras')
}

console.log(fallos === 0 ? `\n${casos.length}/${casos.length} pruebas pasan.` : `\n${fallos} prueba(s) fallaron.`)
process.exit(fallos === 0 ? 0 : 1)
