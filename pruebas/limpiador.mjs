// Revisión del limpiador: extrae DICCIONARIO + humanizar + limpiarParaVoz del archivo real
// y comprueba casos que un usuario inglés o español podría encontrarse.
import { readFileSync } from 'node:fs'

const src = readFileSync('C:/Users/JM/Documents/Programas/EXE/voz-plugin/cliente/index.js', 'utf8')

const dic = src.match(/var DICCIONARIO = \[[\s\S]*?\n    \]/)
const hum = src.match(/function humanizar[\s\S]*?\n    \}/)
const lim = src.match(/function limpiarParaVoz[\s\S]*?\n    \}/)
if (!dic || !hum || !lim) throw new Error('no pude extraer las funciones')

// eslint-disable-next-line no-eval
const DICCIONARIO = eval(dic[0].replace(/^var DICCIONARIO = /, ''))
// eslint-disable-next-line no-eval
const humanizar = eval('(' + hum[0] + ')')
const ajustes = { voz: 'es-VE-SebastianNeural' }
// eslint-disable-next-line no-eval
const limpiarParaVoz = eval('(' + lim[0] + ')')

const casos = [
  // falsos positivos que el diccionario NO debe tocar
  'a ghost in the machine',
  'the hostname is localhost',
  'the backlash of the backlash',
  'posting a post about a poster',
  // lo que sí debe traducir
  'el host del sistema y la API de DeepSeek',
  'un endpoint roto en el backend',
  'está en lib/index.js y en config.json',
  'llamé a sessions.deriveMessages() y funcionó',
  'mira LEEME.md y el README.md',
  'el archivo C:\\Users\\JM\\rea\\TAREAS.md',
  // inglés, con markdown y URL
  'Done: **lib/index.js** is cached. See https://example.com/docs for details.',
]

let fallos = 0
for (const c of casos) {
  const salida = limpiarParaVoz(c)
  console.log('ENTRADA :', c)
  console.log('SALIDA  :', salida)
  if (/ghost\s*st|g el servidor|localhostname|posting a post about a poster el servidor/i.test(salida)) {
    console.log('  !! POSIBLE FALSO POSITIVO')
    fallos++
  }
  console.log('---')
}
console.log(fallos === 0 ? 'sin falsos positivos detectados' : fallos + ' casos a revisar')
