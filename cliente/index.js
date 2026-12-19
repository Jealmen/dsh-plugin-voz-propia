// Cliente del plugin de voz propio (dsh-plugin-voz-propia).
//
// Interfaz deliberadamente discreta: una pastilla abajo a la izquierda, encima del
// compositor. NO hay capa a pantalla completa: la conversación y el proceso de
// pensamiento siguen visibles todo el tiempo.
//
// El bucle: micrófono -> VAD por energía -> POST /voz/asr (DeepSeek) -> setDraft+submit
// -> sondeo de /voz/ultima hasta que la respuesta se estabiliza -> POST /voz/decir
// (edge-tts) -> suena -> vuelve a escuchar. Todo manos libres: se enciende una vez.
//
// La respuesta la lee el HOST (sessions.deriveMessages), no este archivo: en rc.2 la
// vista del cliente recibe session=null y por eso el plugin de la comunidad no podía.
//
// v3: los umbrales y tiempos vienen de /voz/config (guardados en config.json del
// plugin) y hay un panel con MEDIDOR DE NIVEL en vivo para calibrarlos viendo tu
// propia voz, además de barge-in solo mientras habla (durante «pensando» no se escucha).

window.__ModuleLoader__.load({
  id: 'dsh-plugin-voz-propia',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')

    var PREFIJO = 'vozp'
    var RUTA_ASR = '/voz/asr'
    var RUTA_DECIR = '/voz/decir'
    var RUTA_ULTIMA = '/voz/ultima'
    var RUTA_CONFIG = '/voz/config'

    // Copia local de los ajustes; se refresca con /voz/config.
    var ajustes = {
      umbralVoz: 0.03,
      minVozMs: 200,
      silencioMs: 1000,
      umbralInterrupcion: 0.06,
      interrupcionMs: 450,
      graciaMs: 700,
      esperaSinVozMs: 12000,
      voz: 'es-VE-SebastianNeural',
    }

    var sidGlobal = null

    // Tope de seguridad de una frase (una grabación sin pausa no puede crecer sin fin).
    var MAX_FRASE_MS = 30000
    // Tope de una lectura de /voz/ultima: si el host no contesta, no se queda colgada.
    var TIMEOUT_ULTIMA_MS = 5000
    var ultimoRefresco = 0 // ultima vez que se releyeron los ajustes del servidor

    function cargarAjustes() {
      return fetch(RUTA_CONFIG, { headers: { accept: 'application/json' } })
        .then(function (r) { return r.json() })
        .then(function (j) { if (j && j.config) { Object.assign(ajustes, j.config); return ajustes } return ajustes })
        .catch(function () { return ajustes })
    }

    function guardarAjustes(cambios) {
      return fetch(RUTA_CONFIG, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(cambios),
      }).then(function (r) { return r.json() }).then(function (j) {
        if (j && j.config) Object.assign(ajustes, j.config)
        return ajustes
      })
    }

    // ---------------------------------------------------------------- audio

    function codificarWav(muestras, tasaOrigen) {
      var tasaDestino = 16000
      var factor = tasaOrigen / tasaDestino
      var n = Math.floor(muestras.length / factor)
      var datos = new DataView(new ArrayBuffer(44 + n * 2))
      function texto(pos, s) { for (var i = 0; i < s.length; i++) datos.setUint8(pos + i, s.charCodeAt(i)) }
      texto(0, 'RIFF'); datos.setUint32(4, 36 + n * 2, true); texto(8, 'WAVE')
      texto(12, 'fmt '); datos.setUint32(16, 16, true); datos.setUint16(20, 1, true)
      datos.setUint16(22, 1, true); datos.setUint32(24, tasaDestino, true)
      datos.setUint32(28, tasaDestino * 2, true); datos.setUint16(32, 2, true); datos.setUint16(34, 16, true)
      texto(36, 'data'); datos.setUint32(40, n * 2, true)
      for (var i = 0; i < n; i++) {
        var desde = Math.floor(i * factor)
        var hasta = Math.min(muestras.length, Math.floor((i + 1) * factor))
        var suma = 0, cuenta = 0
        for (var j = desde; j < hasta; j++) { suma += muestras[j]; cuenta++ }
        var v = cuenta ? suma / cuenta : 0
        v = Math.max(-1, Math.min(1, v))
        datos.setInt16(44 + i * 2, v < 0 ? v * 0x8000 : v * 0x7fff, true)
      }
      return new Blob([datos.buffer], { type: 'audio/wav' })
    }

    /** Graba una frase: empieza al oír voz clara y termina tras el silencio. */
    function grabarFrase(alCambiarEstado, motivoAborto) {
      return new Promise(function (resolver, rechazar) {
        var stream = null
        var ctxAudio = null
        var nodo = null
        var cerrado = false
        var trozos = []
        var ruido = 0.008
        var inicioVoz = 0
        var ultimaVoz = 0
        var msVoz = 0
        var empezo = false
        var inicioGrabacion = Date.now()
        var umbralBase = Number(ajustes.umbralVoz) || 0.03
        var silencioMs = Number(ajustes.silencioMs) || 1000
        var minVozMs = Number(ajustes.minVozMs) || 700
        var esperaSinVoz = Number(ajustes.esperaSinVozMs) || 12000

        function limpiar() {
          if (cerrado) return
          cerrado = true
          try { if (nodo) nodo.disconnect() } catch (e) {}
          try { if (ctxAudio && ctxAudio.state !== 'closed') ctxAudio.close() } catch (e) {}
          try { if (stream) stream.getTracks().forEach(function (t) { t.stop() }) } catch (e) {}
        }

        navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        }).then(function (s) {
          if (cerrado) { s.getTracks().forEach(function (t) { t.stop() }); return }
          stream = s
          var Ctor = window.AudioContext || window.webkitAudioContext
          ctxAudio = new Ctor()
          var fuente = ctxAudio.createMediaStreamSource(s)
          nodo = ctxAudio.createScriptProcessor(4096, 1, 1)
          var tasa = ctxAudio.sampleRate
          var msPorTramo = (4096 / tasa) * 1000

          nodo.onaudioprocess = function (ev) {
            try {
              procesarTramo(ev)
            } catch (e) {
              // Nunca dejar la promesa colgada con el micrófono abierto.
              limpiar()
              rechazar(e)
            }
          }

          function procesarTramo(ev) {
            var motivo = motivoAborto ? motivoAborto() : null
            if (motivo) { limpiar(); return rechazar(new Error(motivo)) }
            var datos = ev.inputBuffer.getChannelData(0)
            var suma = 0
            for (var i = 0; i < datos.length; i++) suma += datos[i] * datos[i]
            var rms = Math.sqrt(suma / datos.length)
            var ahora = Date.now()
            // El umbral efectivo nunca baja del configurado: el ruido de fondo solo
            // puede endurecerlo, no ablandarlo.
            var umbral = Math.max(umbralBase, ruido * 4 + 0.006)

            if (!empezo) {
              if (rms < umbral * 0.8) ruido = ruido * 0.95 + rms * 0.05
              if (rms > umbral) {
                empezo = true
                inicioVoz = ahora
                ultimaVoz = ahora
                msVoz = msPorTramo
                trozos.push(new Float32Array(datos))
                try { alCambiarEstado('grabando') } catch (e) {}
              } else if (ahora - inicioGrabacion > esperaSinVoz) {
                limpiar()
                rechazar(new Error('no se oyó voz'))
              }
              return
            }

            trozos.push(new Float32Array(datos))
            if (rms > umbral) {
              ultimaVoz = ahora
              msVoz += msPorTramo
            }

            var silencio = ahora - ultimaVoz
            var duracion = ahora - inicioVoz
            // El silencio cierra la frase SIEMPRE: si hubo voz suficiente se envía, y si
            // no, se descarta. Antes las dos condiciones iban juntas y una frase que
            // empezaba con un ruido corto se quedaba grabando hasta el tope.
            if (duracion > MAX_FRASE_MS) {
              limpiar()
              return rechazar(new Error('frase demasiado larga'))
            }
            if (silencio > silencioMs) {
              limpiar()
              if (msVoz < minVozMs) return rechazar(new Error('demasiado corto'))
              var total = trozos.reduce(function (a, t) { return a + t.length }, 0)
              var todas = new Float32Array(total)
              var pos = 0
              for (var k = 0; k < trozos.length; k++) { todas.set(trozos[k], pos); pos += trozos[k].length }
              resolver({ wav: codificarWav(todas, tasa), segundos: duracion / 1000 })
            }
          }

          fuente.connect(nodo)
          nodo.connect(ctxAudio.destination)
        }).catch(function (e) { limpiar(); rechazar(e) })
      })
    }

    /** Vigila el micrófono mientras se reproduce o se espera: si le hablas, avisa. */
    function vigilarInterrupcion() {
      var detener = function () {}
      var promesa = new Promise(function (resolver) {
        var stream = null
        var ctxAudio = null
        var nodo = null
        var cerrado = false
        var alto = 0
        var inicio = Date.now()
        var umbralInt = Math.max(Number(ajustes.umbralInterrupcion) || 0.06, (Number(ajustes.umbralVoz) || 0.03) * 1.1)
        var msInt = Number(ajustes.interrupcionMs) || 450
        var gracia = Number(ajustes.graciaMs) || 700

        function limpiar() {
          if (cerrado) return
          cerrado = true
          try { if (nodo) nodo.disconnect() } catch (e) {}
          try { if (ctxAudio && ctxAudio.state !== 'closed') ctxAudio.close() } catch (e) {}
          try { if (stream) stream.getTracks().forEach(function (t) { t.stop() }) } catch (e) {}
        }
        detener = function () { limpiar(); resolver(false) }

        navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
        }).then(function (s) {
          if (cerrado) { s.getTracks().forEach(function (t) { t.stop() }); return }
          stream = s
          var Ctor = window.AudioContext || window.webkitAudioContext
          ctxAudio = new Ctor()
          var fuente = ctxAudio.createMediaStreamSource(s)
          nodo = ctxAudio.createScriptProcessor(4096, 1, 1)
          var msPorTramo = (4096 / ctxAudio.sampleRate) * 1000
          nodo.onaudioprocess = function (ev) {
            if (cerrado) return
            var datos = ev.inputBuffer.getChannelData(0)
            var suma = 0
            for (var i = 0; i < datos.length; i++) suma += datos[i] * datos[i]
            var rms = Math.sqrt(suma / datos.length)
            if (Date.now() - inicio < gracia) return
            if (rms > umbralInt) {
              alto += msPorTramo
              if (alto >= msInt) { limpiar(); resolver(true) }
            } else {
              alto = Math.max(0, alto - msPorTramo * 0.6)
            }
          }
          fuente.connect(nodo)
          nodo.connect(ctxAudio.destination)
        }).catch(function () { resolver(false) })
      })
      return { promesa: promesa, detener: function () { detener() } }
    }

    /** Medidor de nivel para calibrar: entrega RMS cada tramo. Devuelve un stop. */
    function medirNivel(alMedir) {
      var recursos = null
      var parado = false
      navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      }).then(function (s) {
        if (parado) { s.getTracks().forEach(function (t) { t.stop() }); return }
        var Ctor = window.AudioContext || window.webkitAudioContext
        var ctxAudio = new Ctor()
        var fuente = ctxAudio.createMediaStreamSource(s)
        var nodo = ctxAudio.createScriptProcessor(4096, 1, 1)
        nodo.onaudioprocess = function (ev) {
          var datos = ev.inputBuffer.getChannelData(0)
          var suma = 0
          for (var i = 0; i < datos.length; i++) suma += datos[i] * datos[i]
          try { alMedir(Math.sqrt(suma / datos.length)) } catch (e) {}
        }
        fuente.connect(nodo)
        nodo.connect(ctxAudio.destination)
        recursos = { stream: s, ctx: ctxAudio, nodo: nodo }
      }).catch(function () {})
      return function () {
        parado = true
        if (!recursos) return
        try { recursos.nodo.disconnect() } catch (e) {}
        try { if (recursos.ctx.state !== 'closed') recursos.ctx.close() } catch (e) {}
        try { recursos.stream.getTracks().forEach(function (t) { t.stop() }) } catch (e) {}
        recursos = null
      }
    }

    // ---------------------------------------------------------------- red

    function pedirAsr(wav, senal) {
      return fetch(RUTA_ASR, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: wav, signal: senal })
        .then(function (r) {
          if (!r.ok) return r.text().then(function (t) { throw new Error('ASR ' + r.status + ': ' + t.slice(0, 160)) })
          return r.json()
        })
        .then(function (j) { return String((j && j.text) || '').trim() })
    }

    function pedirUltima() {
      var url = RUTA_ULTIMA + (sidGlobal ? '?sessionId=' + encodeURIComponent(sidGlobal) : '')
      var control = null
      var temporizador = null
      var vencido = false
      try {
        if (typeof AbortController !== 'undefined') {
          control = new AbortController()
          temporizador = setTimeout(function () {
            vencido = true
            try { control.abort() } catch (e) {}
          }, TIMEOUT_ULTIMA_MS)
        }
      } catch (e) { control = null }
      return fetch(url, { headers: { accept: 'application/json' }, signal: control ? control.signal : undefined })
        .then(function (r) { if (!r.ok) throw new Error('ultima ' + r.status); return r.json() })
        .then(function (j) {
          if (temporizador) clearTimeout(temporizador)
          return j
        }, function (e) {
          if (temporizador) clearTimeout(temporizador)
          if (vencido) throw new Error('ultima: tiempo de espera agotado')
          throw e
        })
    }

    /** Marca de una respuesta para comparar por id (con índice de respaldo). */
    function marcaDe(j) {
      return {
        id: j && j.id != null ? String(j.id) : null,
        indice: j && typeof j.indice === 'number' ? j.indice : -1,
      }
    }

    /** ¿j es posterior a la marca? Primero por id; si no hay id, por índice. */
    function esRespuestaNueva(j, marca) {
      if (!j) return false
      var idJ = j.id != null ? String(j.id) : null
      var idMarca = marca && marca.id != null ? String(marca.id) : null
      if (idJ && idMarca) return idJ !== idMarca
      if (idJ && !idMarca) return true
      var indiceJ = typeof j.indice === 'number' ? j.indice : -1
      var indiceMarca = marca && typeof marca.indice === 'number' ? marca.indice : -1
      return indiceJ > indiceMarca
    }

    /** El host viejo no trae `final`: no se puede saber si el turno terminó. */
    function hostSinFinal(j) {
      return !!j && j.final === undefined &&
        (String(j.texto || '').length > 0 || typeof j.indice === 'number')
    }

    // Diccionario de palabras técnicas -> lenguaje hablado. Se aplica antes que nada
    // en el limpiador, para no deletrear nombres de archivo ni de función.
    var DICCIONARIO = [
      ['lib/index.js', 'la parte del servidor'],
      ['cliente/index.js', 'la parte de la pantalla'],
      ['sessions.deriveMessages()', 'la función que lee la conversación'],
      ['deriveMessages()', 'la función que lee la conversación'],
      ['deriveMessages', 'la función que lee la conversación'],
      ['inputActions', 'el envío del mensaje'],
      ['config.json', 'el archivo de ajustes'],
      ['cordis.patch.yml', 'el archivo de configuración'],
      ['package.json', 'la ficha del plugin'],
      ['LEEME.md', 'el documento de instrucciones'],
      ['SKILL.md', 'la ficha de la skill'],
      ['getUserMedia', 'el acceso al micrófono'],
      ['setSinkId', 'la elección de la salida de audio'],
      ['endpoint', 'la dirección del servicio'],
      ['API', 'el servicio'],
      ['backend', 'el motor'],
      ['frontend', 'la interfaz'],
      ['host', 'el servidor'],
      ['rc.2', 'la versión candidata dos'],
      ['VAD', 'la detección de voz'],
      ['ASR', 'el reconocimiento de voz'],
      ['TTS', 'la síntesis de voz'],
    ]

    /** Palabras que no se deben leer tal cual: nombres de archivo y de función. */
    function humanizar(t, usarDiccionario) {
      for (var i = 0; usarDiccionario !== false && i < DICCIONARIO.length; i++) {
        var de = DICCIONARIO[i][0]
        var a = DICCIONARIO[i][1]
        // escapamos para usarlo como texto dentro de una expresión regular
        var seguro = de.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        // Límites en TODAS las entradas, también en las que llevan punto: si no,
        // "myconfig.json" acaba como "myel archivo de ajustes" y "src.2" como
        // "sla versión candidata dos". No vale una letra ni un punto pegados delante;
        // detrás se admite el punto final de la frase ("config.json." en los casos 54 y 60).
        var patron = '(?<![\\w.])' + seguro + '(?!\\.?\\w)'
        t = t.replace(new RegExp(patron, 'gi'), a)
      }
      // archivos sueltos que no estén en el diccionario: "voz.json" -> "el archivo voz"
      t = t.replace(/\b([\w-]{2,})\.(js|mjs|ts|tsx|json|yml|yaml|ps1|py|html|css|md|txt)\b/gi, function (todo, nombre, ext) {
        var que = /^(md|txt)$/i.test(ext) ? 'el documento ' : 'el archivo '
        return que + nombre
      })
      // funciones y métodos: "enviar()" / "api.sessions.get()" -> "la función get"
      t = t.replace(/\b([\w.]*?)([A-Za-z_][\w]*)\(\)/g, function (todo, prefijo, nombre) {
        return 'la función ' + nombre
      })
      // paréntesis cortos: "(host)" -> ", el servidor,"
      t = t.replace(/\(([^()]{1,40})\)/g, function (todo, dentro) {
        // Si dentro solo hay cifras puede ser un teléfono ("+1 (555) 123-4567"):
        // se deja entero para que la regla de teléfonos lo deletree por grupos.
        if (/^\s*\+?[\d\s.-]+$/.test(dentro)) return todo
        return ', ' + dentro + ','
      })
      // ...pero si el inciso repite algo ya dicho, se quita (evita "el servidor, el servidor")
      t = t.replace(/,\s*([^,.]{2,40}),/g, function (todo, dentro) {
        var limpio = String(dentro || '').trim()
        if (!limpio) return todo
        var antes = t.slice(0, Math.max(0, t.indexOf(todo)))
        if (antes && antes.toLowerCase().indexOf(limpio.toLowerCase()) >= 0) return ' '
        return todo
      })
      // Repeticiones que dejan los reemplazos: "la función la función", "el la ficha"
      t = t.replace(/\b(un|una|el|la|los|las)\s+(el|la|los|las)\s+/gi, '$2 ')
      t = t.replace(/\b(la función|el archivo|el documento|el servidor|la interfaz)\s+\1\b/gi, '$1')
      t = t.replace(/\b([\wáéíóúñ]{4,})\s+\1\b/gi, '$1')
      t = t.replace(/\b(del plugin|del servidor|de la pantalla)\s+\1\b/gi, '$1')
      // Contracciones: el diccionario mete un artículo detrás de "del"/"al"
      // ("del backend" -> "del el motor"). Se arregla después de traducir.
      t = t.replace(/\b(del|al)\s+el\s+/gi, function (todo, articulo) { return articulo + ' ' })
      t = t.replace(/\bde\s+el\b/gi, 'del')
      t = t.replace(/\ba\s+el\b/gi, 'al')
      t = t.replace(/\s+,/g, ',')
      t = t.replace(/,\s*,/g, ',')
      return t
    }

    /** Prepara el texto para el host: conserva Markdown, pero protege código,
     *  enlaces, imágenes y URLs para que números/diccionario no los estropeen. */
    function limpiarParaVoz(texto) {
      var t = String(texto || '')

      // El host limpia Markdown. Aqui solo se protege codigo, enlaces, imagenes y
      // URLs para que las reglas de numeros/diccionario no los estropeen; al final
      // se restauran tal cual y el host hace la limpieza de verdad.
      var guardados = []
      function guardar(s) {
        guardados.push(String(s))
        return '\u0001G' + (guardados.length - 1) + '\u0001'
      }
      function guardarEnlaces(s) {
        var salida = ''
        var i = 0
        while (i < s.length) {
          var imagen = s[i] === '!' && s[i + 1] === '['
          var abre = imagen ? i + 1 : i
          if (s[abre] === '[') {
            var j = abre + 1
            var nivel = 1
            while (j < s.length && nivel > 0) {
              if (s[j] === '\\') { j += 2; continue }
              if (s[j] === '[') nivel += 1
              else if (s[j] === ']') nivel -= 1
              if (nivel > 0) j += 1
            }
            if (nivel === 0 && s[j + 1] === '(') {
              var k = j + 2
              var nivelP = 1
              while (k < s.length && nivelP > 0) {
                if (s[k] === '\\') { k += 2; continue }
                if (s[k] === '(') nivelP += 1
                else if (s[k] === ')') nivelP -= 1
                if (nivelP > 0) k += 1
              }
              if (nivelP === 0) {
                salida += guardar(s.slice(i, k + 1))
                i = k + 1
                continue
              }
            }
          }
          salida += s[i]
          i += 1
        }
        return salida
      }

      t = t.replace(/```[\s\S]*?```/g, function (m) { return guardar(m) })
      t = t.replace(/~~~[\s\S]*?~~~/g, function (m) { return guardar(m) })
      // Fences sin cerrar: llegan intactos al host, que los sustituye por «bloque de codigo».
      t = t.replace(/```[\s\S]*$/g, function (m) { return guardar(m) })
      t = t.replace(/~~~[\s\S]*$/g, function (m) { return guardar(m) })
      t = t.replace(/`[^`\n]*`/g, function (m) { return guardar(m) })
      t = guardarEnlaces(t)
      t = t.replace(/https?:\/\/\S+/g, function (m) { return guardar(m) })
      t = t.replace(/\bwww\.\S+/g, function (m) { return guardar(m) })

      // --- números -> palabras (solo horas, fechas y teléfonos) ---------------
      var UNIDADES = ['cero', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve',
        'diez', 'once', 'doce', 'trece', 'catorce', 'quince', 'dieciséis', 'diecisiete', 'dieciocho',
        'diecinueve', 'veinte', 'veintiuno', 'veintidós', 'veintitrés', 'veinticuatro', 'veinticinco',
        'veintiséis', 'veintisiete', 'veintiocho', 'veintinueve']
      var DECENAS = ['', '', '', 'treinta', 'cuarenta', 'cincuenta', 'sesenta', 'setenta', 'ochenta', 'noventa']
      var CENTENAS = ['', 'ciento', 'doscientos', 'trescientos', 'cuatrocientos', 'quinientos',
        'seiscientos', 'setecientos', 'ochocientos', 'novecientos']
      var DIGITOS = ['cero', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho', 'nueve']
      var MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto',
        'septiembre', 'octubre', 'noviembre', 'diciembre']

      /** Cifra en palabras, de 0 a 9999. */
      function enPalabras(n) {
        n = Math.floor(n)
        if (n < 30) return UNIDADES[n]
        if (n < 100) {
          var decena = Math.floor(n / 10)
          var unidad = n % 10
          return DECENAS[decena] + (unidad ? ' y ' + UNIDADES[unidad] : '')
        }
        if (n === 100) return 'cien'
        if (n < 1000) {
          var centena = Math.floor(n / 100)
          var resto = n % 100
          return CENTENAS[centena] + (resto ? ' ' + enPalabras(resto) : '')
        }
        var miles = Math.floor(n / 1000)
        var queda = n % 1000
        var textoMiles = miles === 1 ? 'mil' : enPalabras(miles) + ' mil'
        return queda ? textoMiles + ' ' + enPalabras(queda) : textoMiles
      }

      /** "9/12/2026" -> "el nueve de diciembre de dos mil veintiséis"; "" si no es fecha. */
      function fechaEnPalabras(dia, mes, anio) {
        var d = Number(dia)
        var m = Number(mes)
        var a = Number(anio)
        // Dos cifras: 86 -> 1986, 26 -> 2026, 09 -> 2009 (solo dentro de una fecha).
        if (String(anio).length === 2) a = (a < 30 ? 2000 : 1900) + a
        if (m > 12 && d <= 12) { var cambio = d; d = m; m = cambio }
        if (!(d >= 1 && d <= 31 && m >= 1 && m <= 12 && a >= 1 && a <= 9999)) return ''
        return 'el ' + enPalabras(d) + ' de ' + MESES[m - 1] + ' de ' + enPalabras(a)
      }

      /** "15:45" -> "las quince cuarenta y cinco"; "" si la hora no es válida. */
      function horaEnPalabras(h, m, ap) {
        if (m > 59) return ''
        var hh = h
        var sufijo = ''
        if (ap) {
          if (!(h >= 1 && h <= 12)) return ''
          if (ap === 'a') {
            sufijo = h === 12 ? 'de la noche' : 'de la mañana'
          } else if (h === 12) {
            sufijo = m === 0 ? 'del mediodía' : 'de la tarde'
          } else {
            sufijo = h <= 7 ? 'de la tarde' : 'de la noche'
          }
        } else if (h === 24) {
          if (m !== 0) return ''
          hh = 12
          sufijo = 'de la noche'
        } else if (h === 0) {
          hh = 12
          sufijo = 'de la noche'
        } else if (h < 0 || h > 23) {
          return ''
        } else if (h === 12 && m === 0) {
          sufijo = 'del mediodía'
        }
        var texto = hh === 1 ? 'la una' : 'las ' + enPalabras(hh)
        if (m === 0) return texto + (sufijo ? ' ' + sufijo : ' en punto')
        if (m === 30) texto += ' y media'
        else if (m === 15) texto += ' y cuarto'
        else if (m < 10) texto += ' y ' + enPalabras(m)
        else texto += ' ' + enPalabras(m)
        return texto + (sufijo ? ' ' + sufijo : '')
      }

      /** Un trozo de duración con su unidad: "una hora", "veintiún minutos". */
      function trozoDuracion(n, singular, plural, femenino) {
        if (n === 1) return (femenino ? 'una ' : 'un ') + singular
        var palabras = enPalabras(n).replace(/veintiuno$/, 'veintiún').replace(/uno$/, 'un')
        return palabras + ' ' + plural
      }

      /** "00:01:30" -> "un minuto y medio"; "" si la duración no es válida. */
      function duracionEnPalabras(h, m, s) {
        if (m > 59 || s > 59) return ''
        if (h === 0 && m === 1 && s === 30) return 'un minuto y medio'
        if (h === 0 && m === 0 && s === 30) return 'medio minuto'
        var partes = []
        if (h) partes.push(trozoDuracion(h, 'hora', 'horas', true))
        if (m) partes.push(trozoDuracion(m, 'minuto', 'minutos', false))
        if (s) partes.push(trozoDuracion(s, 'segundo', 'segundos', false))
        if (!partes.length) return 'cero segundos'
        if (partes.length === 1) return partes[0]
        if (partes.length === 2) return partes[0] + ' y ' + partes[1]
        return partes[0] + ', ' + partes[1] + ' y ' + partes[2]
      }

      // Rutas de Windows primero: "C:\Users\Ana\Documents\TAREAS.md" -> "TAREAS en Documents".
      // Los directorios intermedios admiten espacios ("Program Files"), que antes
      // partían la ruta y dejaban "Program en C: Files app…".
      t = t.replace(/\b[A-Za-z]:\\(?:[^\\:*?"<>|\r\n]+\\)*[^\\\s:*?"<>|]+/g, function (todo) {
        var ruta = String(todo).replace(/[.,;]+$/, '')
        var partes = ruta.split('\\').filter(function (p) { return p })
        var archivo = partes[partes.length - 1] || ''
        var padre = partes.length > 1 ? partes[partes.length - 2] : ''
        if (!archivo) return ' '
        return ' ' + archivo.replace(/\.[A-Za-z0-9]{1,5}$/, '') + (padre ? ' en ' + padre : '') + ' '
      })
      // El diccionario es español: en inglés solo se limpian rutas, archivos y funciones.
      var enEspanol = /^es/i.test(String(ajustes.voz || ''))
      t = humanizar(t, enEspanol) // nombres técnicos -> lenguaje llano

      // Las reglas de horas, fechas, teléfonos y multiplicación producen palabras
      // en español: con una voz inglesa se dejan las cifras como están.
      if (enEspanol) {
        // Fechas: día/mes al estilo español, año de dos cifras -> 20xx. El punto no
        // se usa como separador (chocaría con 1.500 y con v1.2.3).
        t = t.replace(/\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/g, function (todo, dia, mes, anio) {
          return fechaEnPalabras(dia, mes, anio) || todo
        })
        t = t.replace(/\b(\d{4})-(\d{2})-(\d{2})\b/g, function (todo, anio, mes, dia) {
          return fechaEnPalabras(dia, mes, anio) || todo
        })
        t = t.replace(/\b(\d{1,2})-(\d{1,2})-(\d{4})\b/g, function (todo, dia, mes, anio) {
          return fechaEnPalabras(dia, mes, anio) || todo
        })
        // Duraciones HH:MM:SS antes que HH:MM (si no, "00:01:30" se queda en "00:01").
        t = t.replace(/\b(\d{1,2}):(\d{2}):(\d{2})(?!\d)/g, function (todo, h, m, s) {
          return duracionEnPalabras(Number(h), Number(m), Number(s)) || todo
        })
        // Horas HH:MM; am/pm se pasan a 12 h con su momento del día.
        t = t.replace(/\b(\d{1,2}):(\d{2})(?:\s*([ap])\.?\s*m\.?(?![\w]))?(?!\d)/gi, function (todo, h, m, ap, offset, cadena) {
          var texto = horaEnPalabras(Number(h), Number(m), ap ? ap.toLowerCase() : '') || todo
          // El "pm." consumía el punto final: se devuelve para no juntar dos frases
          // ("…de la tarde Luego cenamos"). Ante una coma o punto y coma, no se duplica.
          if (texto !== todo && /\.$/.test(todo) && !/[.,;:!?]/.test(String(cadena).charAt(offset + todo.length))) texto += '.'
          return texto
        })
        // El texto ya solía traer "el"/"las": no se repiten ("a las las nueve" -> "a las nueve").
        t = t.replace(/\b(el)\s+el\b/gi, '$1')
        t = t.replace(/\b(las|la)\s+(las|la)\b/gi, '$2')
        // Y el momento del día tampoco: "12:00 del mediodía" no debe acabar en "del mediodía del mediodía".
        t = t.replace(/\b(de la (?:mañana|tarde|noche|madrugada)|del mediodía)\s+\1\b/gi, '$1')
        t = t.replace(/\bde la noche\s+de la madrugada\b/gi, 'de la madrugada')
        t = t.replace(/\b(del|al)\s+el\s+/gi, function (todo, articulo) { return articulo + ' ' })
        t = t.replace(/\bde\s+el\b/gi, 'del')
        t = t.replace(/\ba\s+el\b/gi, 'al')

        // Teléfono: se deletrea por grupos ("más cinco ocho. cuatro uno dos. ...").
        // Los grupos van con punto y espacio, no con coma: la coma deja pausas de
        // ~0,30 s y los grupos se pegan; el punto da ~0,90 s y se entienden.
        // Va tras humanizar para que las reglas de palabras repetidas no lo toquen.
        t = t.replace(/\+\d[\d \t().\-]{5,}\d/g, function (todo) {
          var grupos = String(todo).replace(/^\+/, '').split(/[\s.\-()]+/).filter(function (g) { return g })
          if (!grupos.length) return todo
          var deletreo = grupos.map(function (grupo) {
            return String(grupo).split('').map(function (d) { return DIGITOS[d] || d }).join(' ')
          })
          return 'más ' + deletreo.join('. ')
        })
        // Multiplicación: "2 * 3" -> "2 por 3" (si no, la cursiva se come el asterisco).
        // El lookahead permite cadenas: "2 * 3 * 4" -> "2 por 3 por 4".
        t = t.replace(/(\d)\s*\*\s*(?=\d)/g, '$1 por ')
      }

      // Se restauran código, enlaces, imágenes y URLs tal como llegaron: el host
      // limpiará tablas, énfasis, viñetas, fences y símbolos. Marcador multichar
      // con índice numérico; cada índice se expande una vez y se corta si repite.
      var expandidos = new Set()
      while (true) {
        var antes = t
        var usados = new Set()
        t = t.replace(/\u0001G(\d+)\u0001/g, function (m, i) {
          var n = Number(i)
          if (n < 0 || n >= guardados.length) return m
          if (expandidos.has(n)) return m
          usados.add(n)
          return guardados[n]
        })
        usados.forEach(function (n) { expandidos.add(n) })
        if (t === antes) break
      }
      return t.trim()
    }

    function pedirVoz(texto) {
      var limpio = limpiarParaVoz(texto)
      // Si no queda nada que decir, al menos se avisa: mejor eso que un silencio
      // que parece un fallo. El host tiene el mismo fallback si la limpieza final
      // deja vacío el texto.
      if (!limpio) limpio = /^es/i.test(String(ajustes.voz || '')) ? 'Te lo dejo escrito en el chat.' : 'I left it in the chat.'
      return fetch(RUTA_DECIR, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: limpio, voz: ajustes.voz }),
      }).then(function (r) {
        if (!r.ok) return r.text().then(function (t) { throw new Error('TTS ' + r.status + ': ' + t.slice(0, 160)) })
        return r.blob()
      })
    }

    // ---------------------------------------------------------------- salida de audio
    // Un <audio> normal suena en el dispositivo predeterminado de Windows, no
    // necesariamente en los auriculares que JM tenga elegidos. Con setSinkId se
    // manda al dispositivo que él escoja, y la elección se recuerda en el navegador.
    var SALIDA_CLAVE = 'voz-salida-nombre'

    function nombreSalida() {
      try { return localStorage.getItem(SALIDA_CLAVE) || '' } catch (e) { return '' }
    }

    function guardarNombreSalida(nombre) {
      try { localStorage.setItem(SALIDA_CLAVE, nombre || '') } catch (e) {}
    }

    function listarSalidas() {
      if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return Promise.resolve([])
      return navigator.mediaDevices.enumerateDevices().then(function (lista) {
        return lista
          .filter(function (d) { return d.kind === 'audiooutput' })
          .map(function (d) { return { id: d.deviceId, nombre: d.label || 'salida sin nombre' } })
      }).catch(function () { return [] })
    }

    /** Manda el elemento de audio a la salida elegida, si el navegador lo permite. */
    function aplicarSalida(el) {
      var quiero = nombreSalida()
      if (!quiero || typeof el.setSinkId !== 'function') return Promise.resolve(false)
      return listarSalidas().then(function (lista) {
        var elegido = null
        for (var i = 0; i < lista.length; i++) {
          if (lista[i].nombre === quiero) { elegido = lista[i]; break }
        }
        if (!elegido) {
          for (var j = 0; j < lista.length; j++) {
            if (lista[j].nombre && lista[j].nombre.indexOf(quiero) >= 0) { elegido = lista[j]; break }
          }
        }
        if (!elegido) return false
        return el.setSinkId(elegido.id).then(function () { return true }).catch(function () { return false })
      }).catch(function () { return false })
    }

    /**
     * Espera la respuesta NUEVA del agente.
     *
     * Se compara el `id` del mensaje (con el `indice` como respaldo), no el texto:
     * así una respuesta idéntica a la anterior no se queda esperando, la compactación
     * no despista la identidad y un fallo puntual de /voz/ultima no hace que se relea
     * la respuesta vieja. Se exige que el mensaje sea `final` (el turno ya terminó) y
     * que el texto se repita varias veces seguidas para no hablar a media frase.
     */
    function esperarRespuesta(base, motivoAborto, alTic) {
      var inicio = Date.now()
      return new Promise(function (resolver, rechazar) {
        var terminado = false
        var ultimaClave = null
        var ultimoTexto = ''
        var estable = 0
        var errores = 0
        // Vigilante independiente: el tope vence aunque haya una petición en vuelo.
        var vigilante = setTimeout(function () {
          if (terminado) return
          terminado = true
          rechazar(new Error('sin respuesta'))
        }, 1800000)
        function acabar(fn, valor) {
          if (terminado) return
          terminado = true
          clearTimeout(vigilante)
          fn(valor)
        }
        // Avisa del tiempo que lleva esperando, si la espera sigue en pie.
        function tic() {
          if (typeof alTic !== 'function') return
          try { alTic(Math.max(0, Math.round((Date.now() - inicio) / 1000))) } catch (e) {}
        }
        function latido() {
          if (terminado) return
          var motivo = motivoAborto ? motivoAborto() : null
          if (motivo) return acabar(rechazar, new Error(motivo))
          pedirUltima().then(function (j) {
            if (terminado) return
            errores = 0
            var id = j && j.id != null ? String(j.id) : null
            var indice = j && typeof j.indice === 'number' ? j.indice : -1
            var clave = id != null ? id : 'i:' + indice
            var texto = String((j && j.texto) || '')
            // Con el host viejo (sin `final`) no se espera 30 min en silencio: se
            // avisa y se vuelve a escuchar para que el usuario reinicie el harness.
            if (hostSinFinal(j)) return acabar(rechazar, new Error('host sin reiniciar: /voz/ultima no devuelve final'))
            // Un mensaje intermedio (con tool-call) no es la respuesta: solo se
            // resuelve cuando el host marca el turno como terminado. Se compara
            // por id (con el índice de respaldo) para sobrevivir a compactaciones.
            if (j && j.final === true && texto && esRespuestaNueva(j, base)) {
              if (clave === ultimaClave && texto === ultimoTexto) estable += 1
              else { estable = 0; ultimaClave = clave; ultimoTexto = texto }
              if (estable >= 3) return acabar(resolver, j) // ~1,5 s con el mismo texto
            }
            if (Date.now() - inicio > 1800000) return acabar(rechazar, new Error('sin respuesta'))
            tic()
            setTimeout(latido, 500)
          }).catch(function (e) {
            if (terminado) return
            errores += 1
            // Varios fallos seguidos: que se vea el motivo en vez de esperar 30 min.
            if (errores >= 5) return acabar(rechazar, new Error('no pude leer /voz/ultima: ' + String((e && e.message) || e)))
            if (Date.now() - inicio > 1800000) return acabar(rechazar, new Error('sin respuesta'))
            tic()
            setTimeout(latido, 800)
          })
        }
        setTimeout(latido, 700)
      })
    }

    // ---------------------------------------------------------------- posición
    // La pastilla se puede arrastrar a cualquier parte y recuerda dónde se dejó,
    // porque a cierta altura estorbaba para escribir en el compositor.
    var POS_CLAVE = 'voz-pos'

    function leerPos() {
      try {
        var s = localStorage.getItem(POS_CLAVE)
        if (!s) return null
        var o = JSON.parse(s)
        if (o && typeof o.left === 'number' && typeof o.top === 'number') return o
      } catch (e) {}
      return null
    }

    function guardarPos(p) {
      try { localStorage.setItem(POS_CLAVE, JSON.stringify(p)) } catch (e) {}
    }

    function posPorDefecto() {
      var alto = (typeof window !== 'undefined' && window.innerHeight) || 800
      return { left: 14, top: Math.max(60, alto - 150) }
    }

    /**
     * Reproduce el audio y, a la vez, escucha si le hablas para cortarlo.
     * `alCancelar` (opcional) recibe una función para cancelar desde fuera (botón ✕).
     * `sinMicro` evita abrir el micrófono (se usa al leer con el micro apagado).
     */
    function reproducir(blob, motivoAborto, registrarCancelacion, sinMicro) {
      return new Promise(function (resolver) {
        var url = URL.createObjectURL(blob)
        var el = new Audio(url)
        var terminado = false
        var monitor = sinMicro ? null : vigilarInterrupcion()
        var vigia = setInterval(function () {
          if (motivoAborto && motivoAborto()) acabar(true)
        }, 200)

        function acabar(interrumpido) {
          if (terminado) return
          terminado = true
          clearInterval(vigia)
          try { if (monitor) monitor.detener() } catch (e) {}
          if (interrumpido) { try { el.pause() } catch (e) {} }
          try { URL.revokeObjectURL(url) } catch (e) {}
          if (registrarCancelacion) registrarCancelacion(null)
          resolver({ interrumpido: !!interrumpido })
        }

        if (registrarCancelacion) {
          registrarCancelacion(function () { acabar(true) })
        }

        el.onended = function () { acabar(false) }
        el.onerror = function () { acabar(false) }
        if (monitor) monitor.promesa.then(function (detectado) { if (detectado) acabar(true) })
        // Primero se elige la salida (auriculares, altavoces…), luego se reproduce.
        aplicarSalida(el).then(function () {
          var p = el.play()
          if (p && p.catch) p.catch(function () { acabar(false) })
        })
      })
    }

    // ---------------------------------------------------------------- estilos

    var ESTILOS = [
      '.' + PREFIJO + '-caja{display:flex;align-items:center;gap:8px;cursor:grab;',
      'padding:7px 12px;border-radius:999px;background:rgba(24,26,32,.92);color:#e8eaf0;',
      'font:12px/1.4 system-ui,Segoe UI,sans-serif;box-shadow:0 4px 18px rgba(0,0,0,.35);',
      'border:1px solid rgba(255,255,255,.10);backdrop-filter:blur(6px);user-select:none}',
      '.' + PREFIJO + '-caja[data-estado="escuchando"]{border-color:rgba(90,220,150,.55)}',
      '.' + PREFIJO + '-caja[data-estado="grabando"]{border-color:rgba(255,120,120,.65)}',
      '.' + PREFIJO + '-caja[data-estado="pensando"]{border-color:rgba(255,200,90,.55)}',
      '.' + PREFIJO + '-caja[data-estado="hablando"]{border-color:rgba(120,170,255,.55)}',
      '.' + PREFIJO + '-caja:active{cursor:grabbing}',
      '.' + PREFIJO + '-punto{width:8px;height:8px;border-radius:50%;background:#5adc96;flex:0 0 auto}',
      '.' + PREFIJO + '-caja[data-estado="grabando"] .' + PREFIJO + '-punto{background:#ff7878}',
      '.' + PREFIJO + '-caja[data-estado="pensando"] .' + PREFIJO + '-punto{background:#ffc85a}',
      '.' + PREFIJO + '-caja[data-estado="hablando"] .' + PREFIJO + '-punto{background:#78aaff}',
      '.' + PREFIJO + '-caja[data-estado="apagado"] .' + PREFIJO + '-punto{background:#777}',
      '.' + PREFIJO + '-caja[data-estado="sordo"]{border-color:rgba(150,150,160,.55);opacity:.9}',
      '.' + PREFIJO + '-caja[data-estado="sordo"] .' + PREFIJO + '-punto{background:#999}',
      '.' + PREFIJO + '-caja[data-estado="mudo"] .' + PREFIJO + '-punto{background:#999}',
      '.' + PREFIJO + '-caja[data-estado="mudo"] .' + PREFIJO + '-boton{opacity:.75}',
      '.' + PREFIJO + '-caja[data-estado="error"] .' + PREFIJO + '-punto{background:#ff5a5a}',
      '.' + PREFIJO + '-boton{all:unset;cursor:pointer;padding:2px 6px;border-radius:8px;font-weight:600}',
      '.' + PREFIJO + '-boton:hover{background:rgba(255,255,255,.12)}',
      '.' + PREFIJO + '-texto{opacity:.85;max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.' + PREFIJO + '-panel{width:310px;max-height:60vh;overflow:auto;padding:12px 14px;',
      'border-radius:14px;background:rgba(24,26,32,.97);color:#e8eaf0;font:12px/1.5 system-ui,Segoe UI,sans-serif;',
      'box-shadow:0 10px 34px rgba(0,0,0,.45);border:1px solid rgba(255,255,255,.12)}',
      '.' + PREFIJO + '-fila{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:6px 0}',
      '.' + PREFIJO + '-fila label{opacity:.8}',
      '.' + PREFIJO + '-fila input[type=range]{width:130px}',
      '.' + PREFIJO + '-barra{position:relative;height:10px;border-radius:6px;background:rgba(255,255,255,.10);',
      'overflow:hidden;margin:8px 0 4px}',
      '.' + PREFIJO + '-relleno{position:absolute;left:0;top:0;bottom:0;background:#5adc96;width:0%}',
      '.' + PREFIJO + '-marca{position:absolute;top:-3px;bottom:-3px;width:2px;background:#ff7878}',
      '.' + PREFIJO + '-pie{opacity:.6;font-size:11px;margin-top:6px}',
      '.' + PREFIJO + '-acciones{display:flex;gap:8px;margin-top:10px}',
      '.' + PREFIJO + '-acciones button{all:unset;cursor:pointer;padding:5px 10px;border-radius:8px;',
      'background:rgba(255,255,255,.10);font-weight:600}',
      '.' + PREFIJO + '-acciones button:hover{background:rgba(255,255,255,.18)}',
    ].join('\n')

    function aDb(v) {
      if (!v || v <= 0) return '-∞'
      return (20 * Math.log10(v)).toFixed(0)
    }

    // ---------------------------------------------------------------- componente

    function ComponenteVoz(props) {
      var [estado, setEstado] = React.useState('apagado')
      var [detalle, setDetalle] = React.useState('')
      var [panel, setPanel] = React.useState(false)
      var [nivel, setNivel] = React.useState(0)
      var [salidas, setSalidas] = React.useState([])
      var [salidaActual, setSalidaActual] = React.useState(nombreSalida())
      var [pos, setPos] = React.useState(function () { return leerPos() || posPorDefecto() })
      var arrastre = React.useRef(null)
      var [promedio, setPromedio] = React.useState(0)
      var [valores, setValores] = React.useState({
        umbralVoz: ajustes.umbralVoz,
        minVozMs: ajustes.minVozMs,
        silencioMs: ajustes.silencioMs,
        umbralInterrupcion: ajustes.umbralInterrupcion,
      })
      var activo = React.useRef(false)
      var sordoRef = React.useRef(false) // no escucha (micrófono apagado)
      var baseSordoRef = React.useRef(null) // marca de la ultima respuesta consumida con el mic apagado
      var ultimoIdLeidoRef = React.useRef(null) // marca de la ultima respuesta final ya leida
      var respuestaEnCursoRef = React.useRef(null) // respuesta cuya voz se esta pidiendo/leyendo
      var respuestaTardiaRef = React.useRef(null) // respuesta final vista mientras se escucha
      var grabandoRef = React.useRef(false) // hay una frase en curso
      var vozRef = React.useRef(true) // puede hablar
      var [sordo, setSordo] = React.useState(false)
      var [vozOn, setVozOn] = React.useState(true)
      var pararMedidor = React.useRef(null)
      var sumas = React.useRef({ total: 0, n: 0 })
      var yaCargado = React.useRef(false)
      var temporizadorGuardado = React.useRef(null)
      var generacion = React.useRef(0)   // invalida bucles viejos al parar o reiniciar
      var cancelarActual = React.useRef(null) // cancela la reproduccion en curso
      var abortarAsr = React.useRef(null) // aborta la transcripcion en curso (✕)

      // Al desmontar (cambio de sesión, recarga) no puede quedar nada vivo.
      React.useEffect(function () {
        return function () {
          activo.current = false
          generacion.current += 1
          if (cancelarActual.current) { try { cancelarActual.current() } catch (e) {} cancelarActual.current = null }
          if (abortarAsr.current) { try { abortarAsr.current.abort() } catch (e) {} abortarAsr.current = null }
          if (pararMedidor.current) { try { pararMedidor.current() } catch (e) {} pararMedidor.current = null }
        }
      }, [])
      function ponerDetalle(t) { try { setDetalle(String(t || '').slice(0, 90)) } catch (e) {} }
      function esperar(ms) { return new Promise(function (r) { setTimeout(r, ms) }) }

      // --- arrastrar la pastilla ---------------------------------------------
      function alBajar(ev) {
        var etiqueta = (ev.target && ev.target.tagName) || ''
        if (etiqueta === 'BUTTON' || etiqueta === 'INPUT' || etiqueta === 'SELECT' || etiqueta === 'OPTION' || etiqueta === 'A') return
        arrastre.current = { dx: ev.clientX - pos.left, dy: ev.clientY - pos.top, ultimo: null }
        window.addEventListener('pointermove', alMover)
        window.addEventListener('pointerup', alSoltar)
      }

      function alMover(ev) {
        var a = arrastre.current
        if (!a) return
        var x = Math.max(4, Math.min((window.innerWidth || 1200) - 100, ev.clientX - a.dx))
        var y = Math.max(4, Math.min((window.innerHeight || 800) - 48, ev.clientY - a.dy))
        a.ultimo = { left: x, top: y }
        setPos(a.ultimo)
      }

      function alSoltar() {
        var a = arrastre.current
        arrastre.current = null
        window.removeEventListener('pointermove', alMover)
        window.removeEventListener('pointerup', alSoltar)
        if (a && a.ultimo) guardarPos(a.ultimo)
      }

      React.useEffect(function () {
        cargarAjustes().then(function (a) {
          setValores({
            umbralVoz: a.umbralVoz, minVozMs: a.minVozMs,
            silencioMs: a.silencioMs, umbralInterrupcion: a.umbralInterrupcion,
          })
          yaCargado.current = true
        })
      }, [])

      // Guardado automático: en cuanto mueves un deslizador (o pulsas Sugerir) se
      // escribe config.json. Antes había que pulsar «Guardar» y era fácil olvidarlo.
      React.useEffect(function () {
        if (!yaCargado.current) return
        if (temporizadorGuardado.current) clearTimeout(temporizadorGuardado.current)
        temporizadorGuardado.current = setTimeout(function () {
          guardarAjustes(valores).then(function () { ponerDetalle('sensibilidad guardada') }).catch(function () {})
        }, 400)
        return function () { if (temporizadorGuardado.current) clearTimeout(temporizadorGuardado.current) }
      }, [valores.umbralVoz, valores.minVozMs, valores.silencioMs, valores.umbralInterrupcion])

      React.useEffect(function () {
        if (!panel) {
          if (pararMedidor.current) { pararMedidor.current(); pararMedidor.current = null }
          return
        }
        listarSalidas().then(function (l) { setSalidas(l) })
        sumas.current = { total: 0, n: 0 }
        pararMedidor.current = medirNivel(function (rms) {
          setNivel(rms)
          sumas.current.total += rms
          sumas.current.n += 1
          if (sumas.current.n % 10 === 0) setPromedio(sumas.current.total / sumas.current.n)
        })
        return function () {
          if (pararMedidor.current) { pararMedidor.current(); pararMedidor.current = null }
        }
      }, [panel])

      function sugerir() {
        var base = promedio || nivel
        var propuesto = Math.min(0.2, Math.max(0.008, base * 3))
        setValores(function (v) {
          var copia = Object.assign({}, v)
          copia.umbralVoz = Number(propuesto.toFixed(3))
          return copia
        })
      }

      function guardar() {
        guardarAjustes(valores).then(function () { ponerDetalle('ajustes guardados') })
      }

      /** Motivo por el que hay que abandonar lo que se esté haciendo (o null). */
      function motivoAborto(miGen) {
        if (miGen !== generacion.current) return 'cancelado'
        if (sordoRef.current) return 'sordo'
        return null
      }

      /** Apaga de verdad: corta el audio, cierra el micrófono y mata el bucle. */
      function parar() {
        activo.current = false
        generacion.current += 1 // cualquier bucle en curso queda invalidado
        if (cancelarActual.current) {
          try { cancelarActual.current() } catch (e) {}
          cancelarActual.current = null
        }
        // Si está transcribiendo, no se espera a que termine: se corta el POST.
        if (abortarAsr.current) {
          try { abortarAsr.current.abort() } catch (e) {}
          abortarAsr.current = null
        }
        // Una respuesta tardía pendiente no puede sobrevivir al ✕.
        respuestaTardiaRef.current = null
        // La respuesta cuya voz se estaba pidiendo/reproduciendo queda descartada:
        // se marca como consumida para que al reanudar no se vuelva a leer.
        if (respuestaEnCursoRef.current) {
          ultimoIdLeidoRef.current = respuestaEnCursoRef.current
          baseSordoRef.current = respuestaEnCursoRef.current
          respuestaEnCursoRef.current = null
        }
        setEstado('apagado')
        ponerDetalle('')
      }

      function alternarEscucha() {
        var nuevo = !sordoRef.current
        sordoRef.current = nuevo
        setSordo(nuevo)
        // Al apagar el micro no se pierde lo ya leido: la base es la ultima
        // respuesta consumida, no null (asi no se relee ni se traga la que llegue).
        if (nuevo) {
          baseSordoRef.current = ultimoIdLeidoRef.current
          respuestaTardiaRef.current = null
        }
        ponerDetalle(nuevo ? 'micrófono apagado (no te escucho)' : 'te escucho')
      }

      function alternarVoz() {
        var nuevo = !vozRef.current
        vozRef.current = nuevo
        setVozOn(nuevo)
        ponerDetalle(nuevo ? 'voz activada' : 'voz apagada (solo escribo)')
      }

      /**
       * Lee una respuesta final y la marca (por id) para no repetirla. Se usa al
       * pasar a sordo y para las respuestas que llegan mientras se escucha.
       */
      async function leerRespuesta(j, miGen, sinMicro) {
        if (!j) return
        if (!activo.current || miGen !== generacion.current) return
        var marca = marcaDe(j)
        var previaUltimo = ultimoIdLeidoRef.current
        var previaSordo = baseSordoRef.current
        var previaTardia = respuestaTardiaRef.current
        var previaEnCurso = respuestaEnCursoRef.current
        function marcar() {
          ultimoIdLeidoRef.current = marca
          baseSordoRef.current = marca
          respuestaTardiaRef.current = null
          respuestaEnCursoRef.current = null
        }
        if (!vozRef.current) {
          // Sin voz no hay TTS que pueda fallar: la respuesta se da por leída.
          marcar()
          setEstado(sordoRef.current ? 'sordo' : 'escuchando')
          ponerDetalle('voz apagada: respuesta solo escrita')
          await esperar(600)
          return
        }
        var enSordo = !!sinMicro || sordoRef.current
        setEstado('hablando')
        ponerDetalle(enSordo ? 'leyendo la respuesta (sin micrófono)' : 'respondiendo (háblame para cortar)')
        var audio = null
        try {
          // La respuesta en curso se registra antes de sintetizar: si llega un ✕,
          // parar() la marcará como descartada y no se releerá al reanudar.
          respuestaEnCursoRef.current = marca
          audio = await pedirVoz(String(j.texto || ''))
          if (!activo.current || miGen !== generacion.current) {
            respuestaEnCursoRef.current = null
            return
          }
          // El TTS ya respondió: se marca para no repetirla. Si el TTS falla, se
          // restauran las marcas y la respuesta queda pendiente para reintentarla.
          marcar()
          await reproducir(audio, function () {
            if (!activo.current || miGen !== generacion.current) return 'cancelado'
            if (!vozRef.current) return 'voz apagada'
            if (!enSordo && sordoRef.current) return 'sordo'
            return null
          }, function (fn) { cancelarActual.current = fn }, enSordo)
        } catch (e) {
          if (!activo.current || miGen !== generacion.current) {
            // ✕ durante el TTS: parar() ya avanzó las marcas; no se restauran.
            respuestaEnCursoRef.current = null
            return
          }
          ultimoIdLeidoRef.current = previaUltimo
          baseSordoRef.current = previaSordo
          respuestaTardiaRef.current = previaTardia
          respuestaEnCursoRef.current = previaEnCurso
          throw e
        }
        if (!activo.current || miGen !== generacion.current) return
      }

      /**
       * Mientras se escucha, sondea /voz/ultima por si llega una respuesta final
       * nueva (p. ej. después del tope de 30 min o un segundo mensaje final).
       * Devuelve la función que lo para; no toca el micrófono ni reproduce audio.
       */
      function vigilarRespuestas(miGen) {
        var parado = false
        var temporizador = null
        var errores = 0
        var avisoError = false
        function paso() {
          if (parado || !activo.current || miGen !== generacion.current) return
          pedirUltima().then(function (j) {
            if (parado || !activo.current || miGen !== generacion.current) return
            errores = 0
            // Host sin reiniciar: no se espera a que aparezca un `final` que nunca
            // llega; se avisa y se reintenta, sin dejar de escuchar.
            if (hostSinFinal(j)) {
              avisoError = true
              setEstado('error')
              ponerDetalle('host sin reiniciar: /voz/ultima no devuelve final')
              temporizador = setTimeout(paso, 2500)
              return
            }
            if (avisoError) {
              avisoError = false
              if (!grabandoRef.current) { setEstado('escuchando'); ponerDetalle('te escucho') }
            }
            if (j && j.final === true && String(j.texto || '') && esRespuestaNueva(j, ultimoIdLeidoRef.current)) {
              parado = true
              respuestaTardiaRef.current = j
              return
            }
            temporizador = setTimeout(paso, 1000)
          }).catch(function (e) {
            if (parado || !activo.current || miGen !== generacion.current) return
            errores += 1
            if (errores >= 5) {
              errores = 0
              avisoError = true
              setEstado('error')
              ponerDetalle('no pude leer /voz/ultima: ' + String((e && e.message) || e))
              temporizador = setTimeout(paso, 2500)
              return
            }
            temporizador = setTimeout(paso, 1500)
          })
        }
        temporizador = setTimeout(paso, 1000)
        return function () {
          parado = true
          if (temporizador) clearTimeout(temporizador)
        }
      }

      async function bucle(miGen) {
        var baseDeTurno = null
        var erroresSordo = 0
        // Base inicial: lo que ya estaba en el chat antes de arrancar no se lee.
        // Si falla, se reintenta con espera y aviso: sin base no se arranca la vigilancia.
        while (activo.current && miGen === generacion.current && ultimoIdLeidoRef.current === null) {
          try {
            var inicial = await pedirUltima()
            if (!activo.current || miGen !== generacion.current) return
            if (inicial) {
              ultimoIdLeidoRef.current = marcaDe(inicial)
              if (baseSordoRef.current === null) baseSordoRef.current = marcaDe(inicial)
            }
          } catch (e) {
            if (!activo.current || miGen !== generacion.current) return
            setEstado('error')
            ponerDetalle('base pendiente: ' + String((e && e.message) || e).slice(0, 60))
          }
          if (ultimoIdLeidoRef.current === null) {
            await esperar(1500)
            if (!activo.current || miGen !== generacion.current) return
          }
        }
        if (!activo.current || miGen !== generacion.current) return
        while (activo.current && miGen === generacion.current) {
          // Releer los ajustes del servidor cada pocos segundos: así se puede afinar la
          // sensibilidad sin recargar la página (antes se quedaba con los del arranque).
          if (Date.now() - ultimoRefresco > 4000) {
            ultimoRefresco = Date.now()
            try { await cargarAjustes() } catch (e) {}
          }
          baseDeTurno = null
          if (sordoRef.current) {
            // Micrófono apagado, pero la voz sigue: si aparece una respuesta nueva
            // (porque JM escribió o dictó), se lee igual. Se compara por id (con el
            // índice de respaldo): dos respuestas idénticas siguen siendo dos.
            setEstado('sordo')
            try {
              var ult = await pedirUltima()
              if (!activo.current || miGen !== generacion.current) return
              erroresSordo = 0
              var textoUlt = String((ult && ult.texto) || '')
              if (baseSordoRef.current === null) {
                baseSordoRef.current = marcaDe(ult)
                if (ultimoIdLeidoRef.current === null) ultimoIdLeidoRef.current = marcaDe(ult)
              }
              if (hostSinFinal(ult)) {
                setEstado('error')
                ponerDetalle('host sin reiniciar: /voz/ultima no devuelve final')
                await esperar(2500)
                if (!activo.current || miGen !== generacion.current) return
              } else if (ult && ult.final === true && textoUlt && esRespuestaNueva(ult, baseSordoRef.current)) {
                try {
                  await leerRespuesta(ult, miGen, true)
                } catch (e) {
                  if (!activo.current || miGen !== generacion.current) return
                  setEstado('error'); ponerDetalle(String((e && e.message) || e).slice(0, 80))
                  await esperar(2500)
                }
                if (!activo.current || miGen !== generacion.current) return
              }
            } catch (e) {
              if (!activo.current || miGen !== generacion.current) return
              erroresSordo += 1
              if (erroresSordo >= 5) {
                erroresSordo = 0
                setEstado('error'); ponerDetalle('no pude leer /voz/ultima: ' + String((e && e.message) || e))
                await esperar(2500)
                if (!activo.current || miGen !== generacion.current) return
              }
            }
            await esperar(1200)
            if (!activo.current || miGen !== generacion.current) return
            continue
          }
          try {
            setEstado('escuchando')
            ponerDetalle('te escucho')
            grabandoRef.current = false
            // Mientras se espera voz también se vigilan respuestas finales nuevas.
            var pararVigilancia = ultimoIdLeidoRef.current ? vigilarRespuestas(miGen) : function () {}
            var frase = null
            try {
              frase = await grabarFrase(function (e) {
                grabandoRef.current = e === 'grabando'
                setEstado(e === 'grabando' ? 'grabando' : 'escuchando')
                ponerDetalle(e === 'grabando' ? 'te oigo…' : 'te escucho')
              }, function () {
                var motivo = motivoAborto(miGen)
                if (motivo) return motivo
                // Si llega una respuesta tardía mientras no hay frase en curso, se
                // corta la espera de voz para poder leerla sin dos micrófonos.
                if (respuestaTardiaRef.current && !grabandoRef.current) return 'tardia'
                return null
              })
            } finally {
              pararVigilancia()
              grabandoRef.current = false
            }
            if (!activo.current || miGen !== generacion.current) return
            // Si la respuesta llegó mientras JM hablaba, se lee antes de transcribir
            // la frase: así no se pierde ni se pisa el micrófono.
            if (respuestaTardiaRef.current) {
              await leerRespuesta(respuestaTardiaRef.current, miGen, sordoRef.current)
              if (!activo.current || miGen !== generacion.current) return
            }
            if (sordoRef.current) continue

            setEstado('pensando'); ponerDetalle('transcribiendo…')
            var controlAsr = null
            try { controlAsr = typeof AbortController !== 'undefined' ? new AbortController() : null } catch (e) { controlAsr = null }
            abortarAsr.current = controlAsr
            var texto = ''
            try {
              texto = await pedirAsr(frase.wav, controlAsr ? controlAsr.signal : undefined)
            } catch (e) {
              if (e && e.name === 'AbortError') return // ✕ durante la transcripción
              throw e
            } finally {
              if (abortarAsr.current === controlAsr) abortarAsr.current = null
            }
            // ✕ o micrófono apagado durante la transcripción: la frase no se envía.
            var motivoAsr = motivoAborto(miGen)
            if (motivoAsr) {
              if (motivoAsr === 'sordo') continue
              return
            }
            if (!texto) { ponerDetalle('no entendí nada'); await esperar(700); continue }

            // La base debe ser fiable: sin ella no se envía, porque se leería la
            // respuesta anterior. Se reintenta con espera corta y, si sigue
            // fallando, se muestra el motivo sin llamar a submit().
            var base = null
            var motivoBase = ''
            for (var intentoBase = 0; intentoBase < 3 && !base; intentoBase++) {
              try {
                var posibleBase = await pedirUltima()
                if (posibleBase && typeof posibleBase.indice === 'number') base = posibleBase
                else motivoBase = 'respuesta de /voz/ultima sin índice'
              } catch (e) { motivoBase = String((e && e.message) || e) }
              if (!base && intentoBase < 2) await esperar(400)
            }
            if (!base) throw new Error('no pude leer la respuesta base: ' + (motivoBase || 'sin conexión'))
            baseDeTurno = base
            // Si no había base inicial, la primera respuesta válida sirve de marca.
            if (ultimoIdLeidoRef.current === null) ultimoIdLeidoRef.current = marcaDe(base)
            var acciones = props.inputActions
            if (!acciones || !acciones.setDraft || !acciones.submit) throw new Error('sin inputActions')
            // La cancelación también puede llegar mientras se pide el índice base.
            var motivoAntes = motivoAborto(miGen)
            if (motivoAntes) {
              if (motivoAntes === 'sordo') continue
              return
            }
            acciones.setDraft(texto)
            acciones.submit()
            ponerDetalle('«' + texto.slice(0, 60) + '»')

            // Durante el «pensando» NO se escucha a propósito: así una tarea no se
            // interrumpe a media respuesta (decisión de JM). Solo se puede cortar la
            // voz mientras está sonando.
            var ultimaSeg = -1
            var respuesta = await esperarRespuesta(base, function () { return motivoAborto(miGen) }, function (seg) {
              if (!activo.current || miGen !== generacion.current) return
              if (seg === ultimaSeg) return
              ultimaSeg = seg
              ponerDetalle('«' + texto.slice(0, 40) + '» · esperando ' + seg + ' s')
            })
            if (!activo.current || miGen !== generacion.current) return
            if (sordoRef.current) {
              // El micro se apagó justo al llegar la respuesta: conservar la base
              // del turno para que la rama sordo la lea en su primer sondeo.
              if (baseDeTurno) {
                baseSordoRef.current = marcaDe(baseDeTurno)
                ultimoIdLeidoRef.current = marcaDe(baseDeTurno)
              }
              continue
            }
            await leerRespuesta(respuesta, miGen, false)
            if (!activo.current || miGen !== generacion.current) return
          } catch (e) {
            var m = String((e && e.message) || e)
            // Cancelado por el usuario (✕ o reinicio del bucle): se sale en silencio.
            if (/cancelado/i.test(m)) return
            if (/tardia/i.test(m)) {
              if (respuestaTardiaRef.current) {
                try {
                  await leerRespuesta(respuestaTardiaRef.current, miGen, sordoRef.current)
                } catch (e) {
                  if (!activo.current || miGen !== generacion.current) return
                  setEstado('error'); ponerDetalle(String((e && e.message) || e).slice(0, 80))
                  await esperar(2500)
                }
                if (!activo.current || miGen !== generacion.current) return
              }
              continue
            }
            if (/mudo|sordo/i.test(m)) {
              // Si se apagó el micro con un envío ya hecho, la base es la previa al
              // envío, no null; así se lee la respuesta que llegue justo después.
              if (baseDeTurno) {
                baseSordoRef.current = marcaDe(baseDeTurno)
                ultimoIdLeidoRef.current = marcaDe(baseDeTurno)
              }
              respuestaTardiaRef.current = null
              setEstado('sordo'); await esperar(250); continue
            }
            if (/voz apagada/i.test(m)) { await esperar(300); continue }
            // Que se vea el motivo: antes volvía a «te escucho» y parecía colgado.
            if (/no se oyó voz/i.test(m)) { ponerDetalle('no te oí: acerca el micrófono o baja el umbral'); await esperar(500); continue }
            if (/demasiado corto/i.test(m)) { ponerDetalle('fue muy corto: repite la frase'); await esperar(400); continue }
            if (/frase demasiado larga/i.test(m)) { ponerDetalle('fue demasiado larga: habla en trozos'); await esperar(400); continue }
            if (/interrumpido/i.test(m)) { ponerDetalle('te escucho'); continue }
            if (/sin inputActions/i.test(m)) { ponerDetalle('no puedo enviar: falta inputActions'); setEstado('error'); await esperar(2500); continue }
            if (!activo.current) return
            setEstado('error'); ponerDetalle(m.slice(0, 80))
            await esperar(2500)
          }
        }
      }

      function alternar() {
        if (activo.current) return parar()
        // Cada arranque estrena generación: si hubiera un bucle viejo vivo, muere aquí.
        generacion.current += 1
        var miGen = generacion.current
        activo.current = true
        // Una tardía de la sesión anterior no debe sonar al reanudar.
        respuestaTardiaRef.current = null
        bucle(miGen)
      }

      var etiqueta = estado === 'apagado' ? 'Hablar' : estado === 'sordo' ? 'Sin micrófono' : estado === 'grabando' ? 'Escuchando…' : estado === 'pensando' ? 'Pensando…' : estado === 'hablando' ? 'Hablando…' : estado === 'error' ? 'Error' : 'Activo'

      function campo(clave, titulo, minimo, maximo, paso, unidad) {
        return React.createElement('div', { className: PREFIJO + '-fila', key: clave },
          React.createElement('label', null, titulo),
          React.createElement('input', {
            type: 'range', min: minimo, max: maximo, step: paso, value: valores[clave],
            onChange: function (ev) {
              var v = Number(ev.target.value)
              setValores(function (prev) {
                var copia = Object.assign({}, prev)
                copia[clave] = v
                return copia
              })
            },
          }),
          React.createElement('span', null, String(valores[clave]) + (unidad || '')),
        )
      }

      var panelEl = panel ? React.createElement('div', { className: PREFIJO + '-panel' },
        React.createElement('div', { style: { fontWeight: 700, marginBottom: 6 } }, 'Sensibilidad del micrófono'),
        React.createElement('div', { className: PREFIJO + '-barra' },
          React.createElement('div', { className: PREFIJO + '-relleno', style: { width: Math.min(100, (nivel / 0.2) * 100) + '%' } }),
          React.createElement('div', { className: PREFIJO + '-marca', style: { left: Math.min(100, (valores.umbralVoz / 0.2) * 100) + '%' } }),
        ),
        React.createElement('div', { className: PREFIJO + '-pie' },
          'nivel ' + aDb(nivel) + ' dBFS · umbral ' + aDb(valores.umbralVoz) + ' dBFS · medio ' + aDb(promedio) + ' dBFS'),
        campo('umbralVoz', 'Umbral', 0.005, 0.2, 0.001, ''),
        campo('minVozMs', 'Voz mínima', 200, 2000, 50, ' ms'),
        campo('silencioMs', 'Silencio', 400, 4000, 100, ' ms'),
        campo('umbralInterrupcion', 'Interrupción', 0.02, 0.3, 0.005, ''),
        React.createElement('div', { className: PREFIJO + '-pie' },
          'Habla bajito y pulsa «Sugerir»: pone el umbral tres veces por encima de tu nivel medio. Luego afina a mano.'),
        React.createElement('div', { className: PREFIJO + '-fila' },
          React.createElement('label', null, 'Salida'),
          React.createElement('select', {
            value: salidaActual,
            onChange: function (ev) {
              var nombre = ev.target.value
              guardarNombreSalida(nombre)
              setSalidaActual(nombre)
              ponerDetalle(nombre ? 'voz por ' + nombre : 'voz por el sistema')
            },
            style: { maxWidth: 170, background: 'rgba(255,255,255,.08)', color: '#e8eaf0', border: '1px solid rgba(255,255,255,.18)', borderRadius: 6, padding: '3px 4px' },
          },
            React.createElement('option', { value: '' }, 'Sistema (predeterminado)'),
            salidas.map(function (s) {
              return React.createElement('option', { key: s.id, value: s.nombre }, s.nombre)
            })
          )
        ),
        React.createElement('div', { className: PREFIJO + '-pie' },
          'Elige los auriculares aquí si el sonido sale por los altavoces.'),
        React.createElement('div', { className: PREFIJO + '-acciones' },
          React.createElement('button', { onClick: sugerir }, 'Sugerir'),
          React.createElement('button', { onClick: guardar }, 'Guardar'),
          React.createElement('button', { onClick: function () { setPanel(false) } }, 'Cerrar'),
        ),
      ) : null

      return React.createElement('div', {
        style: {
          position: 'fixed', left: pos.left + 'px', top: pos.top + 'px', zIndex: 60,
          display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '8px',
        },
        onPointerDown: alBajar,
      },
        panelEl,
        React.createElement('div', { className: PREFIJO + '-caja', 'data-estado': estado, title: (detalle || '') + ' · arrástrame para moverme' },
          React.createElement('span', { className: PREFIJO + '-punto' }),
          React.createElement('button', { className: PREFIJO + '-boton', onClick: alternar }, etiqueta),
          detalle ? React.createElement('span', { className: PREFIJO + '-texto' }, detalle) : null,
          React.createElement('button', { className: PREFIJO + '-boton', onClick: function () { setPanel(!panel) }, title: 'Sensibilidad' }, '⚙'),
          estado !== 'apagado' ? React.createElement('button', {
            className: PREFIJO + '-boton', onClick: alternarEscucha,
            title: sordo ? 'Volver a escuchar' : 'Apagar el micrófono (no te escucha)',
          }, sordo ? '🚫' : '🎤') : null,
          estado !== 'apagado' ? React.createElement('button', {
            className: PREFIJO + '-boton', onClick: alternarVoz,
            title: vozOn ? 'Apagar la voz (solo escribe)' : 'Volver a hablar',
          }, vozOn ? '🔊' : '🔇') : null,
          estado !== 'apagado' ? React.createElement('button', { className: PREFIJO + '-boton', onClick: parar, title: 'Parar' }, '✕') : null,
        ),
      )
    }

    // ---------------------------------------------------------------- registro

    function apply(ctx) {
      var estilo = document.createElement('style')
      estilo.setAttribute('data-plugin', 'voz-propia')
      estilo.textContent = ESTILOS
      document.head.append(estilo)

      cargarAjustes()

      var intentos = 0
      var temporizador = setInterval(function () {
        intentos += 1
        var slots
        try { slots = ctx.get ? ctx.get('slots') : undefined } catch (e) { slots = undefined }
        if (!slots) {
          if (intentos >= 100) clearInterval(temporizador)
          return
        }
        clearInterval(temporizador)
        slots.inject('conversation.input.left', function* () {
          yield slots.register({
            name: 'conversation.input.left',
            id: 'dsh-voz-propia-boton',
            order: 26,
            inject: function (sessionId) { sidGlobal = sessionId; return {} },
          }, ComponenteVoz)
        })
      }, 100)

      ctx.effect(function () {
        return function () {
          clearInterval(temporizador)
          try { estilo.remove() } catch (e) {}
        }
      })
    }

    exports.apply = apply
    return module.exports
  },
})
