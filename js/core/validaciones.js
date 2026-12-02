// =============================================================================
// D'Monster — Servicio Reutilizable de Validacion de Datos Personales (Etapa 4)
//
// Namespace publico: window.dm.validaciones
// Preparado para reutilizacion en Etapa 4 (pedidos web, login), Etapa 5 (contacto)
// y Etapa 6 (personal). No registra PII en logs.
// =============================================================================
(function (root) {
    'use strict';

    var MAX_LEN_NOMBRE = 100;
    var MAX_LEN_NOMBRE_COMPLETO = 120;
    var MAX_LEN_CORREO = 254;
    var MAX_LEN_CORREO_LOCAL = 64;

    // Regex Unicode para nombres personales:
    // Segmento: letra Unicode (\p{L}), opcionalmente unido por guion o apostrofo interno
    // a otra letra Unicode; segmentos separados por un espacio simple.
    var REGEX_NOMBRE_VALIDO = /^\p{L}+(?:['’-]\p{L}+)*(?: \p{L}+(?:['’-]\p{L}+)*)*$/u;
    var REGEX_TIENE_DIGITOS = /\p{Nd}/u;
    var REGEX_CARACTER_CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
    var REGEX_SEPARADORES_REPETIDOS = /['’-]{2,}/;

    // Correo razonable (permite +, ., _, -, numeros en parte local; cualquier dominio valido)
    var REGEX_CORREO_LOCAL = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
    var REGEX_CORREO_DOMINIO = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

    function resultado(valido, valorOriginal, valorNormalizado, codigo, motivo, extra) {
        var base = {
            valido: Boolean(valido),
            valorOriginal: valorOriginal == null ? '' : String(valorOriginal),
            valorNormalizado: valorNormalizado == null ? '' : String(valorNormalizado),
            codigo: codigo || (valido ? 'OK' : 'INVALIDO'),
            motivo: motivo || ''
        };
        if (extra && typeof extra === 'object') {
            Object.keys(extra).forEach(function (k) { base[k] = extra[k]; });
        }
        return base;
    }

    function normalizarTextoUnicode(valor) {
        var s = valor == null ? '' : String(valor);
        if (typeof s.normalize === 'function') {
            s = s.normalize('NFC');
        }
        return s.trim().replace(/\s+/g, ' ');
    }

    function normalizarNombre(valor) {
        return normalizarTextoUnicode(valor);
    }

    function validarPersonaTexto(valor, opciones) {
        var opts = opciones || {};
        var requerido = opts.requerido !== false;
        var minLen = typeof opts.minLen === 'number' ? opts.minLen : 2;
        var maxLen = typeof opts.maxLen === 'number' ? opts.maxLen : MAX_LEN_NOMBRE;
        var etiqueta = opts.etiqueta || 'El nombre';

        var original = valor == null ? '' : String(valor);
        if (REGEX_CARACTER_CONTROL.test(original)) {
            return resultado(false, original, '', 'CARACTER_CONTROL', etiqueta + ' contiene caracteres de control no permitidos.');
        }

        var normalizado = normalizarNombre(original);
        if (!normalizado) {
            if (!requerido) {
                return resultado(true, original, '', 'OK', '');
            }
            return resultado(false, original, '', 'REQUERIDO', etiqueta + ' es obligatorio.');
        }

        if (normalizado.length < minLen) {
            return resultado(false, original, normalizado, 'MUY_CORTO', etiqueta + ' debe tener al menos ' + minLen + ' caracteres.');
        }
        if (normalizado.length > maxLen) {
            return resultado(false, original, normalizado, 'MUY_LARGO', etiqueta + ' no puede superar los ' + maxLen + ' caracteres.');
        }
        if (REGEX_TIENE_DIGITOS.test(normalizado)) {
            return resultado(false, original, normalizado, 'CONTIENE_NUMEROS', etiqueta + ' no puede contener números.');
        }
        if (REGEX_SEPARADORES_REPETIDOS.test(normalizado)) {
            return resultado(false, original, normalizado, 'SEPARADORES_INVALIDOS', etiqueta + ' contiene guiones o apóstrofos repetidos.');
        }
        if (!REGEX_NOMBRE_VALIDO.test(normalizado)) {
            return resultado(false, original, normalizado, 'CARACTERES_INVALIDOS', etiqueta + ' solo admite letras, espacios, tildes, ñ, guiones o apóstrofos válidos.');
        }

        return resultado(true, original, normalizado, 'OK', '');
    }

    function validarNombre(valor, opciones) {
        return validarPersonaTexto(valor, Object.assign({ etiqueta: 'El nombre', minLen: 2, maxLen: MAX_LEN_NOMBRE }, opciones));
    }

    function validarApellido(valor, opciones) {
        return validarPersonaTexto(valor, Object.assign({ etiqueta: 'El apellido', minLen: 2, maxLen: MAX_LEN_NOMBRE }, opciones));
    }

    function validarNombreCompleto(valor, opciones) {
        return validarPersonaTexto(valor, Object.assign({ etiqueta: 'El nombre completo', minLen: 3, maxLen: MAX_LEN_NOMBRE_COMPLETO }, opciones));
    }

    function normalizarCelularPeruano(valor) {
        var original = valor == null ? '' : String(valor);
        if (REGEX_CARACTER_CONTROL.test(original)) {
            return resultado(false, original, '', 'CARACTER_CONTROL', 'El celular contiene caracteres no permitidos.', { digitosLocales: '' });
        }

        var limpio = original.trim();
        if (!limpio) {
            return resultado(false, original, '', 'REQUERIDO', 'Ingresa un número de celular peruano de 9 dígitos.', { digitosLocales: '' });
        }

        // Permitir solo +, digitos, espacios y guiones en la entrada pegada
        if (/[^0-9+\s-]/.test(limpio)) {
            return resultado(false, original, '', 'CARACTERES_INVALIDOS', 'El celular solo debe contener dígitos (sin letras ni símbolos).', { digitosLocales: '' });
        }

        var sinEspacios = limpio.replace(/[\s-]+/g, '');
        // Rechazar '+' fuera de la posicion inicial o multiples '+'
        if ((sinEspacios.match(/\+/g) || []).length > 1 || (sinEspacios.indexOf('+') > 0)) {
            return resultado(false, original, '', 'PREFIJO_INVALIDO', 'Formato de prefijo inválido. Usa +51 seguido de 9 dígitos.', { digitosLocales: '' });
        }

        var digitosLocales = '';
        if (sinEspacios.charAt(0) === '+') {
            if (sinEspacios.indexOf('+51') !== 0) {
                return resultado(false, original, '', 'PREFIJO_EXTRANJERO', 'Solo se admiten celulares de Perú (+51).', { digitosLocales: '' });
            }
            digitosLocales = sinEspacios.slice(3);
        } else if (sinEspacios.length === 11 && sinEspacios.indexOf('51') === 0) {
            digitosLocales = sinEspacios.slice(2);
        } else {
            digitosLocales = sinEspacios;
        }

        if (!/^[0-9]+$/.test(digitosLocales)) {
            return resultado(false, original, '', 'CARACTERES_INVALIDOS', 'Ingresa solo dígitos numéricos.', { digitosLocales: '' });
        }

        if (digitosLocales.length < 9) {
            return resultado(false, original, '', 'LONGITUD_MENOR', 'El celular peruano debe tener exactamente 9 dígitos (faltan ' + (9 - digitosLocales.length) + ').', { digitosLocales: digitosLocales });
        }
        if (digitosLocales.length > 9) {
            return resultado(false, original, '', 'LONGITUD_MAYOR', 'El celular peruano debe tener exactamente 9 dígitos (sin excederlos).', { digitosLocales: digitosLocales });
        }
        if (digitosLocales.charAt(0) !== '9') {
            return resultado(false, original, '', 'NO_INICIA_CON_9', 'El celular peruano debe empezar con el dígito 9.', { digitosLocales: digitosLocales });
        }

        return resultado(true, original, '+51' + digitosLocales, 'OK', '', { digitosLocales: digitosLocales });
    }

    function validarCelularPeruano(valor, opciones) {
        var opts = opciones || {};
        var requerido = opts.requerido !== false;
        var original = valor == null ? '' : String(valor);
        if (!original.trim() && !requerido) {
            return resultado(true, original, '', 'OK', '', { digitosLocales: '' });
        }
        return normalizarCelularPeruano(original);
    }

    function normalizarCorreo(valor) {
        var s = valor == null ? '' : String(valor);
        if (typeof s.normalize === 'function') {
            s = s.normalize('NFC');
        }
        return s.trim();
    }

    function validarCorreo(valor, opciones) {
        var opts = opciones || {};
        var requerido = opts.requerido !== false;
        var original = valor == null ? '' : String(valor);

        if (REGEX_CARACTER_CONTROL.test(original)) {
            return resultado(false, original, '', 'CARACTER_CONTROL', 'El correo contiene caracteres no permitidos.');
        }

        var normalizado = normalizarCorreo(original);
        if (!normalizado) {
            if (!requerido) {
                return resultado(true, original, '', 'OK', '');
            }
            return resultado(false, original, '', 'REQUERIDO', 'El correo electrónico es obligatorio.');
        }

        if (/\s/.test(normalizado)) {
            return resultado(false, original, normalizado, 'ESPACIOS_INTERNOS', 'El correo electrónico no puede contener espacios.');
        }
        if (normalizado.length > MAX_LEN_CORREO) {
            return resultado(false, original, normalizado, 'MUY_LARGO', 'El correo electrónico supera la longitud máxima permitida.');
        }

        var partes = normalizado.split('@');
        if (partes.length !== 2) {
            return resultado(false, original, normalizado, 'FORMATO_INVALIDO', 'Ingresa un correo electrónico válido (ej: nombre@dominio.com).');
        }

        var local = partes[0];
        var dominio = partes[1];

        if (!local || local.length > MAX_LEN_CORREO_LOCAL || local.charAt(0) === '.' || local.charAt(local.length - 1) === '.' || local.indexOf('..') !== -1 || !REGEX_CORREO_LOCAL.test(local)) {
            return resultado(false, original, normalizado, 'PARTE_LOCAL_INVALIDA', 'La parte anterior a @ del correo no es válida.');
        }
        if (!dominio || !REGEX_CORREO_DOMINIO.test(dominio)) {
            return resultado(false, original, normalizado, 'DOMINIO_INVALIDO', 'El dominio del correo electrónico no es válido.');
        }

        return resultado(true, original, local + '@' + dominio.toLowerCase(), 'OK', '');
    }

    function aplicarEstadoCampo(inputEl, errorEl, res) {
        if (!inputEl) return;
        var contenedor = inputEl.closest ? (inputEl.closest('.campo-celular-pe') || inputEl) : inputEl;
        if (res.valido) {
            inputEl.classList.remove('campo-invalido');
            if (contenedor !== inputEl) contenedor.classList.remove('campo-invalido');
            inputEl.setAttribute('aria-invalid', 'false');
            if (errorEl) {
                errorEl.textContent = '';
                errorEl.classList.remove('visible');
            }
        } else {
            inputEl.classList.add('campo-invalido');
            if (contenedor !== inputEl) contenedor.classList.add('campo-invalido');
            inputEl.setAttribute('aria-invalid', 'true');
            if (errorEl) {
                errorEl.textContent = res.motivo;
                errorEl.classList.add('visible');
            }
        }
    }

    // Vincula un <input type="tel"> con prefijo fijo +51 (normaliza pegado de +51 sin truncar invalidos)
    function vincularCampoCelularPeruano(inputEl, errorEl, opciones) {
        if (!inputEl) return null;
        var opts = opciones || {};

        function normalizarPegadoSiEsPeruano(texto) {
            var res = normalizarCelularPeruano(texto);
            if (res.valido) {
                return res.digitosLocales;
            }
            return null;
        }

        inputEl.addEventListener('paste', function (ev) {
            var texto = (ev.clipboardData || window.clipboardData)?.getData('text') || '';
            var limpio = normalizarPegadoSiEsPeruano(texto);
            if (limpio !== null) {
                ev.preventDefault();
                inputEl.value = limpio;
                aplicarEstadoCampo(inputEl, errorEl, validarCelularPeruano(inputEl.value, opts));
            }
        });

        function onChange() {
            var val = inputEl.value;
            // Si autocompletado o cambio programatico inserto +51 9XXXXXXXX valido, normalizar a 9 digitos locales
            if (val && (/^\+?51/.test(val.trim()) || /[\s-]/.test(val))) {
                var limpio = normalizarPegadoSiEsPeruano(val);
                if (limpio !== null) {
                    inputEl.value = limpio;
                }
            }
            var res = validarCelularPeruano(inputEl.value, opts);
            if (inputEl.value.trim() === '' && !opts.mostrarVacioEnInput) {
                if (errorEl) { errorEl.textContent = ''; errorEl.classList.remove('visible'); }
                inputEl.classList.remove('campo-invalido');
                inputEl.setAttribute('aria-invalid', 'false');
                return res;
            }
            aplicarEstadoCampo(inputEl, errorEl, res);
            return res;
        }

        inputEl.addEventListener('input', onChange);
        inputEl.addEventListener('change', onChange);
        inputEl.addEventListener('blur', function () {
            var res = validarCelularPeruano(inputEl.value, opts);
            aplicarEstadoCampo(inputEl, errorEl, res);
        });

        return {
            validar: function () {
                var res = validarCelularPeruano(inputEl.value, opts);
                aplicarEstadoCampo(inputEl, errorEl, res);
                return res;
            }
        };
    }

    var api = {
        normalizarNombre: normalizarNombre,
        validarNombre: validarNombre,
        validarApellido: validarApellido,
        validarNombreCompleto: validarNombreCompleto,
        normalizarCelularPeruano: normalizarCelularPeruano,
        validarCelularPeruano: validarCelularPeruano,
        normalizarCorreo: normalizarCorreo,
        validarCorreo: validarCorreo,
        aplicarEstadoCampo: aplicarEstadoCampo,
        vincularCampoCelularPeruano: vincularCampoCelularPeruano
    };

    if (root && typeof root === 'object') {
        root.dm = root.dm || {};
        root.dm.validaciones = api;
    }
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
})(typeof window !== 'undefined' ? window : globalThis);
