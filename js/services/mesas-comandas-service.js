// =============================================================================
// D'Monster — Etapa 2, Fase 5
// Servicio Frontend de Mesas, Comandas y Cocina (Vanilla JS)
//
// Namespace publico: window.dm.mesasComandasService
//
// Garantias de diseno:
// - Reutiliza exclusivamente el cliente Supabase fail-closed (window.dm.supabase)
//   y el entorno validado (window.dm.env). Jamas crea un segundo cliente.
// - Cero URLs/claves hardcodeadas, cero llamadas RPC ni mutaciones al cargar,
//   cero acoplamiento al DOM (sin botones, modales ni renderizado visual).
// - Cubre exactamente las 19 RPC publicas de Migraciones 10 y 12 (sin invocar
//   helpers internos ni inventar parametros no reconocidos por PostgREST).
// - Validacion estricta de UUIDs, rangos, aritmética en centavos enteros,
//   versiones BIGINT seguras (<= Number.MAX_SAFE_INTEGER), firma SHA-256 de
//   cuenta y alineacion exacta de pares p_detalle_ids / p_versiones_esperadas.
// - Persistencia aislada por entorno y usuario en namespace propio:
//     dm_comandas_op_v1::<envId>::<usuarioId>::<claveOperacion>
//   Nunca toca dm_pos_op_v2::* ni llama a localStorage.clear().
// - Web Locks por entidad/operacion (fail-closed si Web Locks o Web Crypto
//   no estan disponibles), nunca lock global para todas las mesas ni anidados.
// - Clasificacion estricta en 6 estados:
//     EXITO_CONFIRMADO | EXITO_IDEMPOTENTE | RECHAZO_NEGOCIO |
//     CONFLICTO_VERSION | RESULTADO_INCIERTO | CONTRATO_INCOMPATIBLE
//   HTTP 404 / PGRST202 JAMAS se clasifican como denegacion de permisos.
// - Reconciliacion de solo lectura (sin INSERT/UPDATE/DELETE directos) y
//   reintento explicito preservando exactamente clave, payload, firma y version.
// =============================================================================

(function () {
    'use strict';

    window.dm = window.dm || {};

    // -------------------------------------------------------------------------
    // Constantes de contrato y dominio
    // -------------------------------------------------------------------------
    var FORMATO_OP_COMANDA_VERSION = 1;
    var FIRMA_LOCAL_ALGORITMO_V1 = 'sha256-comandas-canonical-v1';
    var FIRMA_LOCAL_ALGORITMO = 'sha256-comandas-canonical-v1b';
    var PREFIJO_STORAGE_OP = 'dm_comandas_op_v1::';
    var PREFIJO_LOCK = 'dm_comandas_lock::';

    var UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
    var SHA256_HEX_REGEX = /^[0-9a-fA-F]{64}$/;
    var MD5_HEX_REGEX = /^[0-9a-fA-F]{32}$/;
    var SOLO_DIGITOS_POSITIVO_REGEX = /^[1-9]\d*$/;
    var MONTO_CADENA_REGEX = /^-?\d+(?:\.\d{1,2})?$/;

    var METODOS_PAGO_VALIDOS = Object.freeze(['efectivo', 'tarjeta', 'yape', 'plin']);
    var TIPOS_SERVICIO_VALIDOS = Object.freeze(['mesa', 'para_llevar']);
    var ORIGENES_COCINA_VALIDOS = Object.freeze(['lote_comanda', 'delivery_web']);
    var ESTADOS_COCINA_DESTINO = Object.freeze(['En preparación', 'Listo']);

    var ESTADOS_RESULTADO = Object.freeze({
        EXITO_CONFIRMADO: 'EXITO_CONFIRMADO',
        EXITO_IDEMPOTENTE: 'EXITO_IDEMPOTENTE',
        RECHAZO_NEGOCIO: 'RECHAZO_NEGOCIO',
        CONFLICTO_VERSION: 'CONFLICTO_VERSION',
        RESULTADO_INCIERTO: 'RESULTADO_INCIERTO',
        CONTRATO_INCOMPATIBLE: 'CONTRATO_INCOMPATIBLE'
    });

    var DOMINIOS_OPERACION = Object.freeze({
        POS_DIRECTO: 'pos_directo',
        COMANDAS: 'comandas',
        COBRO_COMANDA: 'cobro_comanda',
        ENVIO_COCINA: 'envio_cocina',
        COCINA: 'cocina',
        ADMIN_MESAS: 'admin_mesas'
    });

    var PREFIJO_CLAVE_POR_DOMINIO = Object.freeze({
        pos_directo: 'pos',
        comandas: 'cmd',
        cobro_comanda: 'cob',
        envio_cocina: 'env',
        cocina: 'coc',
        admin_mesas: 'adm'
    });

    // Correspondencia exacta 1-a-1 de metodos publicos con las 19 RPC publicas
    var MAPA_RPCS_19 = Object.freeze({
        listarMesasEstado: 'fn_listar_mesas_estado',
        guardarMesaAdmin: 'fn_admin_guardar_mesa',
        consultarConfiguracionModuloMesas: 'fn_admin_configurar_modulo_mesas',
        configurarModuloMesasAdmin: 'fn_admin_configurar_modulo_mesas',
        abrirComanda: 'fn_abrir_comanda',
        obtenerComandaDetalle: 'fn_obtener_comanda_detalle',
        agregarItemComanda: 'fn_comanda_agregar_item',
        editarBorrador: 'fn_comanda_editar_borrador',
        retirarBorrador: 'fn_comanda_retirar_borrador',
        enviarACocina: 'fn_comanda_enviar_a_cocina',
        anularItemEnviado: 'fn_comanda_anular_item_enviado',
        solicitarCuenta: 'fn_comanda_solicitar_cuenta',
        reabrirCuenta: 'fn_comanda_reabrir_cuenta',
        cancelarComanda: 'fn_comanda_cancelar',
        cerrarYCobrarComanda: 'fn_cerrar_y_cobrar_comanda',
        liberarMesa: 'fn_liberar_mesa',
        obtenerColaCocina: 'fn_cocina_obtener_cola',
        actualizarEstadoCocina: 'fn_cocina_actualizar_estado',
        marcarLoteEntregado: 'fn_cocina_marcar_lote_entregado',
        confirmarAvisoAnulacionCocina: 'fn_cocina_confirmar_aviso_anulacion'
    });

    // Mapa inverso accion PostgreSQL -> metadatos de contrato
    var METADATOS_ACCION = Object.freeze({
        abrir_comanda: { rpc: 'fn_abrir_comanda', entidadTipo: 'comanda', dominio: 'comandas', criticaFinanciera: false },
        agregar_item: { rpc: 'fn_comanda_agregar_item', entidadTipo: 'detalle_comanda', dominio: 'comandas', criticaFinanciera: false },
        editar_borrador: { rpc: 'fn_comanda_editar_borrador', entidadTipo: 'detalle_comanda', dominio: 'comandas', criticaFinanciera: false },
        retirar_borrador: { rpc: 'fn_comanda_retirar_borrador', entidadTipo: 'detalle_comanda', dominio: 'comandas', criticaFinanciera: false },
        enviar_a_cocina: { rpc: 'fn_comanda_enviar_a_cocina', entidadTipo: 'lote_cocina', dominio: 'envio_cocina', criticaFinanciera: false },
        anular_item_enviado: { rpc: 'fn_comanda_anular_item_enviado', entidadTipo: 'detalle_comanda', dominio: 'comandas', criticaFinanciera: false },
        solicitar_cuenta: { rpc: 'fn_comanda_solicitar_cuenta', entidadTipo: 'comanda', dominio: 'comandas', criticaFinanciera: false },
        reabrir_cuenta: { rpc: 'fn_comanda_reabrir_cuenta', entidadTipo: 'comanda', dominio: 'comandas', criticaFinanciera: false },
        cancelar_comanda: { rpc: 'fn_comanda_cancelar', entidadTipo: 'comanda', dominio: 'comandas', criticaFinanciera: false },
        cerrar_y_cobrar_comanda: { rpc: 'fn_cerrar_y_cobrar_comanda', entidadTipo: 'comanda', dominio: 'cobro_comanda', criticaFinanciera: true },
        liberar_mesa: { rpc: 'fn_liberar_mesa', entidadTipo: 'comanda', dominio: 'comandas', criticaFinanciera: false },
        marcar_lote_entregado: { rpc: 'fn_cocina_marcar_lote_entregado', entidadTipo: 'lote_cocina', dominio: 'cocina', criticaFinanciera: false },
        confirmar_aviso_anulacion: { rpc: 'fn_cocina_confirmar_aviso_anulacion', entidadTipo: 'lote_cocina', dominio: 'cocina', criticaFinanciera: false }
    });

    // -------------------------------------------------------------------------
    // Utilidades puras de inmutabilidad y serializacion canonica
    // -------------------------------------------------------------------------
    function congelarProfundo(obj) {
        if (obj === null || typeof obj !== 'object') {
            return obj;
        }
        if (Object.isFrozen(obj)) {
            return obj;
        }
        if (Array.isArray(obj)) {
            for (var i = 0; i < obj.length; i++) {
                congelarProfundo(obj[i]);
            }
            return Object.freeze(obj);
        }
        var claves = Object.keys(obj);
        for (var j = 0; j < claves.length; j++) {
            congelarProfundo(obj[claves[j]]);
        }
        return Object.freeze(obj);
    }

    function clonarPuro(valor) {
        if (valor === null || valor === undefined || typeof valor !== 'object') {
            return valor;
        }
        return JSON.parse(JSON.stringify(valor));
    }

    function serializarJsonCanonico(valor) {
        if (valor === null || typeof valor !== 'object') {
            return JSON.stringify(valor);
        }
        if (Array.isArray(valor)) {
            var elems = [];
            for (var i = 0; i < valor.length; i++) {
                elems.push(serializarJsonCanonico(valor[i]));
            }
            return '[' + elems.join(',') + ']';
        }
        var claves = Object.keys(valor).sort();
        var pares = [];
        for (var j = 0; j < claves.length; j++) {
            var k = claves[j];
            if (valor[k] === undefined) continue;
            pares.push(JSON.stringify(k) + ':' + serializarJsonCanonico(valor[k]));
        }
        return '{' + pares.join(',') + '}';
    }

    // -------------------------------------------------------------------------
    // Canonicalizacion fiel a PostgreSQL jsonb::TEXT + MD5 (RFC 1321)
    // Reglas reales de PostgreSQL jsonb::TEXT:
    //   1. Claves de objeto ordenadas por (longitud UTF-8 en bytes ASC, memcmp UTF-8 ASC).
    //   2. Separadores exactos ": " y ", ".
    //   3. Literales NUMERIC explicitos ({ __pgNumericRaw: '18.00' }) sin coercion float.
    // Jamas asume equivalencia con JSON.stringify().
    // -------------------------------------------------------------------------
    function utf8Bytes(str) {
        return new TextEncoder().encode(String(str));
    }

    function compararClavesJsonbPg(a, b) {
        var ba = utf8Bytes(a);
        var bb = utf8Bytes(b);
        if (ba.length !== bb.length) return ba.length - bb.length;
        for (var i = 0; i < ba.length; i++) {
            if (ba[i] !== bb[i]) return ba[i] - bb[i];
        }
        return 0;
    }

    function serializarJsonbPostgres(valor) {
        if (valor === null) return 'null';
        if (typeof valor === 'boolean' || typeof valor === 'string') {
            return JSON.stringify(valor);
        }
        if (typeof valor === 'number') {
            if (!Number.isFinite(valor)) {
                throw new Error('Numero no finito no serializable en jsonb::TEXT');
            }
            return String(valor);
        }
        if (typeof valor === 'object' && valor.__pgNumericRaw !== undefined) {
            if (typeof valor.__pgNumericRaw !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(valor.__pgNumericRaw)) {
                throw new Error('Literal __pgNumericRaw invalido');
            }
            return valor.__pgNumericRaw;
        }
        if (Array.isArray(valor)) {
            var elems = [];
            for (var i = 0; i < valor.length; i++) {
                elems.push(serializarJsonbPostgres(valor[i]));
            }
            return '[' + elems.join(', ') + ']';
        }
        var claves = Object.keys(valor).filter(function (k) { return valor[k] !== undefined; });
        claves.sort(compararClavesJsonbPg);
        var pares = [];
        for (var j = 0; j < claves.length; j++) {
            var k = claves[j];
            pares.push(JSON.stringify(k) + ': ' + serializarJsonbPostgres(valor[k]));
        }
        return '{' + pares.join(', ') + '}';
    }

    function md5Hex(texto) {
        var bytes = utf8Bytes(texto);
        var lenBits = bytes.length * 8;
        var padLen = ((56 - ((bytes.length + 1) % 64)) + 64) % 64;
        var totalLen = bytes.length + 1 + padLen + 8;
        var buf = new Uint8Array(totalLen);
        buf.set(bytes, 0);
        buf[bytes.length] = 0x80;
        var dv = new DataView(buf.buffer);
        dv.setUint32(totalLen - 8, lenBits >>> 0, true);
        dv.setUint32(totalLen - 4, Math.floor(lenBits / 0x100000000) >>> 0, true);

        var s = [
            7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
            5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
            4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
            6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
        ];
        var K = new Uint32Array(64);
        for (var idx = 0; idx < 64; idx++) {
            K[idx] = Math.floor(Math.abs(Math.sin(idx + 1)) * 0x100000000) >>> 0;
        }

        var a0 = 0x67452301;
        var b0 = 0xefcdab89;
        var c0 = 0x98badcfe;
        var d0 = 0x10325476;

        for (var offset = 0; offset < totalLen; offset += 64) {
            var M = new Uint32Array(16);
            for (var j = 0; j < 16; j++) {
                M[j] = dv.getUint32(offset + j * 4, true);
            }
            var A = a0, B = b0, C = c0, D = d0;
            for (var i = 0; i < 64; i++) {
                var F, g;
                if (i < 16) {
                    F = (B & C) | ((~B) & D);
                    g = i;
                } else if (i < 32) {
                    F = (D & B) | ((~D) & C);
                    g = (5 * i + 1) % 16;
                } else if (i < 48) {
                    F = B ^ C ^ D;
                    g = (3 * i + 5) % 16;
                } else {
                    F = C ^ (B | (~D));
                    g = (7 * i) % 16;
                }
                F = (F + A + K[i] + M[g]) >>> 0;
                A = D;
                D = C;
                C = B;
                var rot = ((F << s[i]) | (F >>> (32 - s[i]))) >>> 0;
                B = (B + rot) >>> 0;
            }
            a0 = (a0 + A) >>> 0;
            b0 = (b0 + B) >>> 0;
            c0 = (c0 + C) >>> 0;
            d0 = (d0 + D) >>> 0;
        }

        var outBytes = new Uint8Array(16);
        var outDv = new DataView(outBytes.buffer);
        outDv.setUint32(0, a0, true);
        outDv.setUint32(4, b0, true);
        outDv.setUint32(8, c0, true);
        outDv.setUint32(12, d0, true);
        var hex = '';
        for (var h = 0; h < 16; h++) {
            hex += outBytes[h].toString(16).padStart(2, '0');
        }
        return hex;
    }

    // Construye el MD5 exacto que calcula public._fn_comanda_firma_payload en Migraciones 10 y 12.
    // Si una accion o payload no puede construirse con certeza absoluta, devuelve { ok: false }.
    function calcularFirmaPayloadPostgres(op) {
        if (!op || typeof op !== 'object' || !op.accion || !op.payload || typeof op.payload !== 'object') {
            return { ok: false, motivo: 'operacion_incompleta' };
        }
        var meta = METADATOS_ACCION[op.accion];
        if (!meta) return { ok: false, motivo: 'accion_desconocida' };
        var p = op.payload;
        var objetivoId = null;
        var pgPayload = null;

        try {
            switch (op.accion) {
                case 'abrir_comanda': {
                    var tipo = typeof p.p_tipo_servicio === 'string' ? p.p_tipo_servicio.trim().toLowerCase() : null;
                    var mesaId = p.p_mesa_id ? String(p.p_mesa_id).trim().toLowerCase() : null;
                    var ref = (p.p_referencia_cliente === null || p.p_referencia_cliente === undefined || String(p.p_referencia_cliente).trim() === '')
                        ? null
                        : String(p.p_referencia_cliente).trim();
                    objetivoId = mesaId;
                    pgPayload = { tipo_servicio: tipo, mesa_id: mesaId, referencia_cliente: ref };
                    break;
                }
                case 'agregar_item': {
                    objetivoId = String(p.p_comanda_id).trim().toLowerCase();
                    var obsA = (p.p_observaciones === null || p.p_observaciones === undefined || String(p.p_observaciones).trim() === '')
                        ? null
                        : String(p.p_observaciones).trim();
                    pgPayload = {
                        comanda_id: objetivoId,
                        producto_id: String(p.p_producto_id).trim().toLowerCase(),
                        variante_id: p.p_variante_id ? String(p.p_variante_id).trim().toLowerCase() : null,
                        cantidad: p.p_cantidad,
                        observaciones: obsA
                    };
                    break;
                }
                case 'editar_borrador': {
                    objetivoId = String(p.p_detalle_id).trim().toLowerCase();
                    var obsE = (p.p_observaciones === null || p.p_observaciones === undefined || String(p.p_observaciones).trim() === '')
                        ? null
                        : String(p.p_observaciones).trim();
                    if (p.p_version_esperada === null || p.p_version_esperada === undefined) {
                        return { ok: false, motivo: 'version_ausente_ambigua' };
                    }
                    pgPayload = {
                        v: 2,
                        detalle_id: objetivoId,
                        cantidad: p.p_cantidad,
                        observaciones: obsE,
                        version_esperada: p.p_version_esperada
                    };
                    break;
                }
                case 'retirar_borrador': {
                    objetivoId = String(p.p_detalle_id).trim().toLowerCase();
                    if (p.p_version_esperada === null || p.p_version_esperada === undefined) {
                        return { ok: false, motivo: 'version_ausente_ambigua' };
                    }
                    pgPayload = { v: 2, detalle_id: objetivoId, version_esperada: p.p_version_esperada };
                    break;
                }
                case 'enviar_a_cocina': {
                    objetivoId = String(p.p_comanda_id).trim().toLowerCase();
                    if (!Array.isArray(p.p_detalle_ids) || !Array.isArray(p.p_versiones_esperadas) || p.p_detalle_ids.length !== p.p_versiones_esperadas.length || p.p_detalle_ids.length === 0) {
                        return { ok: false, motivo: 'pares_envio_invalidos' };
                    }
                    var pares = [];
                    for (var i = 0; i < p.p_detalle_ids.length; i++) {
                        pares.push({ id: String(p.p_detalle_ids[i]).trim().toLowerCase(), version: p.p_versiones_esperadas[i] });
                    }
                    pares.sort(function (a, b) { return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0); });
                    pgPayload = { v: 2, comanda_id: objetivoId, items_esperados: pares };
                    break;
                }
                case 'anular_item_enviado': {
                    objetivoId = String(p.p_detalle_id).trim().toLowerCase();
                    if (p.p_version_esperada === null || p.p_version_esperada === undefined) {
                        return { ok: false, motivo: 'version_ausente_ambigua' };
                    }
                    pgPayload = {
                        v: 2,
                        detalle_id: objetivoId,
                        motivo: String(p.p_motivo || '').trim(),
                        version_esperada: p.p_version_esperada
                    };
                    break;
                }
                case 'solicitar_cuenta':
                case 'reabrir_cuenta': {
                    objetivoId = String(p.p_comanda_id).trim().toLowerCase();
                    if (p.p_version_esperada === null || p.p_version_esperada === undefined) {
                        return { ok: false, motivo: 'version_ausente_ambigua' };
                    }
                    pgPayload = { v: 2, comanda_id: objetivoId, version_esperada: p.p_version_esperada };
                    break;
                }
                case 'cancelar_comanda': {
                    objetivoId = String(p.p_comanda_id).trim().toLowerCase();
                    if (p.p_version_esperada === null || p.p_version_esperada === undefined) {
                        return { ok: false, motivo: 'version_ausente_ambigua' };
                    }
                    pgPayload = {
                        v: 2,
                        comanda_id: objetivoId,
                        motivo: String(p.p_motivo || '').trim(),
                        version_esperada: p.p_version_esperada
                    };
                    break;
                }
                case 'cerrar_y_cobrar_comanda': {
                    objetivoId = String(p.p_comanda_id).trim().toLowerCase();
                    var totCent = parsearMontoACentavos(p.p_total_esperado);
                    if (totCent === null || totCent <= 0 || !validarFirmaCuenta(p.p_firma_cuenta).ok || !validarVersionSegura(p.p_version_esperada).ok) {
                        return { ok: false, motivo: 'payload_cobro_incompleto' };
                    }
                    pgPayload = {
                        v: 2,
                        comanda_id: objetivoId,
                        forma_pago: String(p.p_forma_pago).trim().toLowerCase(),
                        confirmar_cocina_pendiente: p.p_confirmar_cocina_pendiente === true,
                        total_esperado: { __pgNumericRaw: (totCent / 100).toFixed(2) },
                        firma_cuenta: String(p.p_firma_cuenta).trim().toLowerCase(),
                        version_esperada: p.p_version_esperada
                    };
                    break;
                }
                case 'liberar_mesa': {
                    objetivoId = String(p.p_comanda_id).trim().toLowerCase();
                    pgPayload = {
                        comanda_id: objetivoId,
                        mesa_id: p.p_mesa_id ? String(p.p_mesa_id).trim().toLowerCase() : null
                    };
                    break;
                }
                case 'marcar_lote_entregado': {
                    objetivoId = String(p.p_lote_id).trim().toLowerCase();
                    pgPayload = { lote_id: objetivoId };
                    break;
                }
                case 'confirmar_aviso_anulacion': {
                    objetivoId = String(p.p_lote_id).trim().toLowerCase();
                    var dets = Array.isArray(p.p_detalle_ids)
                        ? p.p_detalle_ids.map(function (x) { return String(x).trim().toLowerCase(); }).sort()
                        : null;
                    pgPayload = {
                        lote_id: objetivoId,
                        detalle_ids: dets,
                        confirmar_cancelacion_lote: p.p_confirmar_cancelacion_lote === true
                    };
                    break;
                }
                default:
                    return { ok: false, motivo: 'accion_no_soportada' };
            }

            var envelope = {
                v: 1,
                accion: op.accion,
                entidad_tipo: meta.entidadTipo,
                objetivo_id: objetivoId ? objetivoId : '__NULL__',
                payload: pgPayload
            };
            var jsonbText = serializarJsonbPostgres(envelope);
            var firmaMd5 = md5Hex(jsonbText);
            return {
                ok: true,
                objetivoEsperado: objetivoId,
                entidadTipo: meta.entidadTipo,
                payloadCanonicoJsonbText: serializarJsonbPostgres(pgPayload),
                firmaEsperada: firmaMd5,
                jsonbText: jsonbText
            };
        } catch (err) {
            return { ok: false, motivo: 'error_serializacion_pg', error: err && err.message ? err.message : String(err) };
        }
    }

    // -------------------------------------------------------------------------
    // Validadores estrictos (sin coerciones permisivas como Number('') = 0)
    // -------------------------------------------------------------------------
    function esUuidValido(valor) {
        return typeof valor === 'string' && UUID_REGEX.test(valor.trim());
    }

    function normalizarUuid(valor, etiqueta) {
        if (!esUuidValido(valor)) {
            return { ok: false, error: (etiqueta || 'Identificador') + ' debe ser un UUID valido.' };
        }
        return { ok: true, valor: valor.trim().toLowerCase() };
    }

    function validarTipoServicio(valor) {
        if (typeof valor !== 'string') {
            return { ok: false, error: 'tipo_servicio es obligatorio ("mesa" o "para_llevar").' };
        }
        var limpio = valor.trim().toLowerCase();
        if (TIPOS_SERVICIO_VALIDOS.indexOf(limpio) === -1) {
            return { ok: false, error: 'tipo_servicio invalido. Valores permitidos: "mesa" o "para_llevar".' };
        }
        return { ok: true, valor: limpio };
    }

    function validarEnteroEstricto(valor, min, max, etiqueta) {
        if (valor === null || valor === undefined || typeof valor === 'boolean' || typeof valor === 'symbol') {
            return { ok: false, error: etiqueta + ' debe ser un entero valido entre ' + min + ' y ' + max + '.' };
        }
        if (typeof valor === 'string') {
            var t = valor.trim();
            if (!t || !/^-?\d+$/.test(t)) {
                return { ok: false, error: etiqueta + ' debe ser un numero entero sin decimales ni espacios.' };
            }
            var nStr = Number(t);
            if (!Number.isSafeInteger(nStr) || nStr < min || nStr > max) {
                return { ok: false, error: etiqueta + ' fuera de rango permitido (' + min + '..' + max + ').' };
            }
            return { ok: true, valor: nStr };
        }
        if (typeof valor !== 'number' || !Number.isFinite(valor) || !Number.isInteger(valor) || !Number.isSafeInteger(valor)) {
            return { ok: false, error: etiqueta + ' debe ser un numero entero seguro.' };
        }
        if (valor < min || valor > max) {
            return { ok: false, error: etiqueta + ' fuera de rango permitido (' + min + '..' + max + ').' };
        }
        return { ok: true, valor: valor };
    }

    function validarNumeroMesa(valor) {
        return validarEnteroEstricto(valor, 1, 99, 'El numero de mesa');
    }

    function validarCapacidadMesa(valor) {
        return validarEnteroEstricto(valor, 1, 30, 'La capacidad de la mesa');
    }

    function validarOrdenMesa(valor) {
        return validarEnteroEstricto(valor, 0, 32767, 'El orden de la mesa');
    }

    function validarCantidad(valor) {
        return validarEnteroEstricto(valor, 1, 50, 'La cantidad');
    }

    function validarNombreMesa(valor) {
        if (typeof valor !== 'string') {
            return { ok: false, error: 'El nombre de la mesa debe ser texto.' };
        }
        var limpio = valor.trim();
        if (limpio.length < 2 || limpio.length > 60) {
            return { ok: false, error: 'El nombre de la mesa debe tener entre 2 y 60 caracteres.' };
        }
        return { ok: true, valor: limpio };
    }

    function validarZonaMesa(valor) {
        if (typeof valor !== 'string') {
            return { ok: false, error: 'La zona de la mesa debe ser texto.' };
        }
        var limpio = valor.trim();
        if (limpio.length < 2 || limpio.length > 40) {
            return { ok: false, error: 'La zona de la mesa debe tener entre 2 y 40 caracteres.' };
        }
        return { ok: true, valor: limpio };
    }

    function validarReferenciaCliente(valor) {
        if (valor === null || valor === undefined) {
            return { ok: true, valor: null };
        }
        if (typeof valor !== 'string') {
            return { ok: false, error: 'La referencia de cliente debe ser texto o null.' };
        }
        var limpio = valor.trim();
        if (limpio === '') {
            return { ok: true, valor: null };
        }
        if (limpio.length > 80) {
            return { ok: false, error: 'La referencia de cliente no puede superar 80 caracteres.' };
        }
        return { ok: true, valor: limpio };
    }

    function validarObservaciones(valor) {
        if (valor === null || valor === undefined) {
            return { ok: true, valor: null };
        }
        if (typeof valor !== 'string') {
            return { ok: false, error: 'Las observaciones deben ser texto o null.' };
        }
        var limpio = valor.trim();
        if (limpio === '') {
            return { ok: true, valor: null };
        }
        if (limpio.length > 200) {
            return { ok: false, error: 'Las observaciones no pueden superar 200 caracteres.' };
        }
        return { ok: true, valor: limpio };
    }

    function validarMotivo(valor) {
        if (typeof valor !== 'string') {
            return { ok: false, error: 'El motivo es obligatorio (texto de 5 a 200 caracteres).' };
        }
        var limpio = valor.trim();
        if (limpio.length < 5 || limpio.length > 200) {
            return { ok: false, error: 'El motivo debe tener entre 5 y 200 caracteres.' };
        }
        return { ok: true, valor: limpio };
    }

    function validarMetodoPago(valor) {
        if (typeof valor !== 'string') {
            return { ok: false, error: 'El metodo de pago es obligatorio.' };
        }
        var limpio = valor.trim().toLowerCase();
        if (METODOS_PAGO_VALIDOS.indexOf(limpio) === -1) {
            return { ok: false, error: 'Metodo de pago invalido. Permitidos: efectivo, tarjeta, yape, plin.' };
        }
        return { ok: true, valor: limpio };
    }

    function validarEstadoCocinaDestino(valor) {
        if (typeof valor !== 'string') {
            return { ok: false, error: 'El nuevo estado de cocina es obligatorio.' };
        }
        var limpio = valor.trim();
        if (ESTADOS_COCINA_DESTINO.indexOf(limpio) === -1) {
            return { ok: false, error: 'Estado de cocina invalido. Permitidos: "En preparación" o "Listo".' };
        }
        return { ok: true, valor: limpio };
    }

    function validarOrigenCocina(valor) {
        if (typeof valor !== 'string') {
            return { ok: false, error: 'El tipo de origen de cocina es obligatorio.' };
        }
        var limpio = valor.trim().toLowerCase();
        if (ORIGENES_COCINA_VALIDOS.indexOf(limpio) === -1) {
            return { ok: false, error: 'Origen de cocina invalido. Permitidos: "lote_comanda" o "delivery_web".' };
        }
        return { ok: true, valor: limpio };
    }

    // Validacion estricta de BIGINT version_fila evitando perdida de precision sobre Number.MAX_SAFE_INTEGER
    function validarVersionSegura(valor, etiqueta) {
        var nombre = etiqueta || 'version_fila';
        if (valor === null || valor === undefined || typeof valor === 'boolean' || typeof valor === 'symbol') {
            return { ok: false, codigo: 'VERSION_INVALIDA', error: nombre + ' es obligatoria y debe ser un entero positivo seguro.' };
        }
        if (typeof valor === 'bigint') {
            if (valor < 1n) {
                return { ok: false, codigo: 'VERSION_INVALIDA', error: nombre + ' debe ser mayor o igual a 1.' };
            }
            if (valor > BigInt(Number.MAX_SAFE_INTEGER)) {
                return {
                    ok: false,
                    codigo: 'VERSION_FUERA_DE_RANGO_SEGURO',
                    error: nombre + ' excede Number.MAX_SAFE_INTEGER; rechazada para evitar perdida de precision.'
                };
            }
            return { ok: true, valor: Number(valor) };
        }
        if (typeof valor === 'string') {
            var t = valor.trim();
            if (!t || !SOLO_DIGITOS_POSITIVO_REGEX.test(t)) {
                return { ok: false, codigo: 'VERSION_INVALIDA', error: nombre + ' debe contener solo digitos de un entero positivo (>= 1).' };
            }
            if (typeof BigInt === 'function') {
                var bi = BigInt(t);
                if (bi > BigInt(Number.MAX_SAFE_INTEGER)) {
                    return {
                        ok: false,
                        codigo: 'VERSION_FUERA_DE_RANGO_SEGURO',
                        error: nombre + ' excede Number.MAX_SAFE_INTEGER; rechazada para evitar perdida de precision.'
                    };
                }
                return { ok: true, valor: Number(bi) };
            }
            var numFromStr = Number(t);
            if (!Number.isSafeInteger(numFromStr) || String(numFromStr) !== t) {
                return {
                    ok: false,
                    codigo: 'VERSION_FUERA_DE_RANGO_SEGURO',
                    error: nombre + ' excede el rango entero seguro de JavaScript.'
                };
            }
            return { ok: true, valor: numFromStr };
        }
        if (typeof valor === 'number') {
            if (!Number.isFinite(valor) || !Number.isInteger(valor) || valor < 1) {
                return { ok: false, codigo: 'VERSION_INVALIDA', error: nombre + ' debe ser un entero positivo (>= 1).' };
            }
            if (!Number.isSafeInteger(valor)) {
                return {
                    ok: false,
                    codigo: 'VERSION_FUERA_DE_RANGO_SEGURO',
                    error: nombre + ' excede Number.MAX_SAFE_INTEGER; rechazada para evitar perdida de precision.'
                };
            }
            return { ok: true, valor: valor };
        }
        return { ok: false, codigo: 'VERSION_INVALIDA', error: nombre + ' tiene un tipo de dato no soportado.' };
    }

    function validarClaveIdempotencia(valor) {
        if (typeof valor !== 'string') {
            return { ok: false, error: 'La clave de idempotencia es obligatoria.' };
        }
        var limpio = valor.trim();
        if (limpio.length < 8 || limpio.length > 64) {
            return { ok: false, error: 'La clave de idempotencia debe tener entre 8 y 64 caracteres.' };
        }
        if (/\s/.test(limpio) || valor !== limpio) {
            return { ok: false, error: 'La clave de idempotencia no puede contener espacios ni saltos de linea.' };
        }
        return { ok: true, valor: limpio };
    }

    function validarFirmaCuenta(valor) {
        if (typeof valor !== 'string') {
            return { ok: false, error: 'p_firma_cuenta es obligatoria (SHA-256 de 64 caracteres hexadecimales).' };
        }
        var limpio = valor.trim();
        if (!SHA256_HEX_REGEX.test(limpio)) {
            return { ok: false, error: 'p_firma_cuenta invalida: debe ser un hash SHA-256 hexadecimal de 64 caracteres.' };
        }
        return { ok: true, valor: limpio.toLowerCase() };
    }

    // Aritmetica monetaria exacta en centavos enteros (sin Number('')=0 ni deriva IEEE-754)
    function parsearMontoACentavos(valor) {
        if (valor === null || valor === undefined || valor === '' || typeof valor === 'boolean' || typeof valor === 'symbol') {
            return null;
        }
        if (typeof valor === 'string') {
            var limpio = valor.trim();
            if (!MONTO_CADENA_REGEX.test(limpio)) return null;
            var negativo = limpio.charAt(0) === '-';
            var sinSigno = negativo ? limpio.slice(1) : limpio;
            var partes = sinSigno.split('.');
            var entero = Number(partes[0]);
            var dec = Number(((partes[1] || '') + '00').slice(0, 2));
            if (!Number.isSafeInteger(entero) || !Number.isSafeInteger(dec)) return null;
            var centavos = entero * 100 + dec;
            if (!Number.isSafeInteger(centavos)) return null;
            return negativo ? -centavos : centavos;
        }
        if (typeof valor === 'number') {
            if (!Number.isFinite(valor)) return null;
            var escalado = valor * 100;
            var redondeado = Math.round(escalado);
            if (!Number.isSafeInteger(redondeado) || Math.abs(escalado - redondeado) > 1e-5) {
                return null;
            }
            return redondeado;
        }
        return null;
    }

    function centavosAMonto(centavos) {
        if (!Number.isSafeInteger(centavos)) return null;
        return Number((centavos / 100).toFixed(2));
    }

    function validarImporteCobro(valor) {
        var centavos = parsearMontoACentavos(valor);
        if (centavos === null || centavos <= 0 || centavos > 9999999999) {
            return { ok: false, error: 'p_total_esperado debe ser un importe monetario valido mayor a 0 con hasta 2 decimales.' };
        }
        return { ok: true, centavos: centavos, valor: centavosAMonto(centavos) };
    }

    // Normalizar y alinear pares (detalle_id, version_esperada) para fn_comanda_enviar_a_cocina
    // Si ordenar=true, ordena ambos arreglos juntos como pares (nunca independientemente).
    function normalizarParesEnvioCocina(entrada, opciones) {
        var ordenar = Boolean(opciones && opciones.ordenar);
        var pares = [];

        if (Array.isArray(entrada && entrada.items)) {
            if (entrada.items.length === 0) {
                return { ok: false, error: 'Debe seleccionar al menos un item en borrador para enviar a cocina.' };
            }
            for (var i = 0; i < entrada.items.length; i++) {
                var it = entrada.items[i];
                if (!it || typeof it !== 'object') {
                    return { ok: false, error: 'Elemento invalido en items de envio en posicion ' + i + '.' };
                }
                var idVal = normalizarUuid(it.detalleId !== undefined ? it.detalleId : it.id, 'detalleId[' + i + ']');
                if (!idVal.ok) return idVal;
                var verRaw = it.versionEsperada !== undefined ? it.versionEsperada : it.version_fila;
                var verVal = validarVersionSegura(verRaw, 'versionEsperada[' + i + ']');
                if (!verVal.ok) return verVal;
                pares.push({ id: idVal.valor, version: verVal.valor });
            }
        } else {
            var ids = entrada ? entrada.detalleIds : null;
            var vers = entrada ? entrada.versionesEsperadas : null;
            if (!Array.isArray(ids) || !Array.isArray(vers)) {
                return { ok: false, error: 'p_detalle_ids y p_versiones_esperadas deben ser arreglos explicitos.' };
            }
            if (ids.length === 0) {
                return { ok: false, error: 'Debe seleccionar al menos un item en borrador para enviar a cocina.' };
            }
            if (ids.length !== vers.length) {
                return { ok: false, error: 'p_detalle_ids y p_versiones_esperadas deben tener exactamente la misma longitud.' };
            }
            for (var j = 0; j < ids.length; j++) {
                var idV = normalizarUuid(ids[j], 'p_detalle_ids[' + j + ']');
                if (!idV.ok) return idV;
                var verV = validarVersionSegura(vers[j], 'p_versiones_esperadas[' + j + ']');
                if (!verV.ok) return verV;
                pares.push({ id: idV.valor, version: verV.valor });
            }
        }

        // Verificar ausencia estricta de duplicados
        var vistos = Object.create(null);
        for (var k = 0; k < pares.length; k++) {
            if (vistos[pares[k].id]) {
                return { ok: false, error: 'p_detalle_ids contiene identificadores duplicados: ' + pares[k].id };
            }
            vistos[pares[k].id] = true;
        }

        if (ordenar) {
            pares.sort(function (a, b) {
                if (a.id < b.id) return -1;
                if (a.id > b.id) return 1;
                return 0;
            });
        }

        var detalleIds = [];
        var versionesEsperadas = [];
        for (var m = 0; m < pares.length; m++) {
            detalleIds.push(pares[m].id);
            versionesEsperadas.push(pares[m].version);
        }

        return {
            ok: true,
            pares: pares,
            detalleIds: detalleIds,
            versionesEsperadas: versionesEsperadas
        };
    }

    // -------------------------------------------------------------------------
    // Entorno fail-closed, cliente existente, crypto y Web Locks
    // -------------------------------------------------------------------------
    function obtenerEntornoValido() {
        if (!window.dm || window.dm.envError || !window.dm.supabase || !window.dm.env) {
            return null;
        }
        var env = window.dm.env;
        if (!env.envId || !env.canonicalOrigin || !env.entorno || !env.proyectoId) {
            return null;
        }
        return env;
    }

    function obtenerCliente() {
        var env = obtenerEntornoValido();
        if (!env) return null;
        return window.dm.supabase || null;
    }

    function verificarWebCryptoDisponible() {
        var c = typeof crypto !== 'undefined' ? crypto : (typeof window !== 'undefined' ? window.crypto : null);
        return Boolean(c && c.subtle && typeof c.subtle.digest === 'function' && (typeof c.randomUUID === 'function' || typeof c.getRandomValues === 'function'));
    }

    function verificarWebLocksDisponible() {
        var nav = typeof navigator !== 'undefined' ? navigator : (typeof window !== 'undefined' ? window.navigator : null);
        var secureOk = (typeof window === 'undefined') ? true : (window.isSecureContext !== false);
        return Boolean(nav && nav.locks && typeof nav.locks.request === 'function' && secureOk);
    }

    function generarClaveIdempotencia(dominio) {
        var dom = String(dominio || DOMINIOS_OPERACION.COMANDAS);
        var prefijo = PREFIJO_CLAVE_POR_DOMINIO[dom] || 'cmd';
        var c = typeof crypto !== 'undefined' ? crypto : (typeof window !== 'undefined' ? window.crypto : null);
        if (!c || (typeof c.randomUUID !== 'function' && typeof c.getRandomValues !== 'function')) {
            throw new Error('Web Crypto API no disponible para generar clave de idempotencia segura.');
        }
        var sufijo;
        if (typeof c.randomUUID === 'function') {
            sufijo = c.randomUUID();
        } else {
            var bytes = new Uint8Array(16);
            c.getRandomValues(bytes);
            sufijo = Array.from(bytes, function (b) { return b.toString(16).padStart(2, '0'); }).join('');
        }
        var clave = prefijo + '-' + sufijo;
        var val = validarClaveIdempotencia(clave);
        if (!val.ok) {
            throw new Error('Clave generada invalida: ' + val.error);
        }
        return val.valor;
    }

    async function calcularFirmaLocal(registroBase, algoritmoOpcional) {
        var c = typeof crypto !== 'undefined' ? crypto : (typeof window !== 'undefined' ? window.crypto : null);
        if (!c || !c.subtle || typeof c.subtle.digest !== 'function') {
            throw new Error('Web Crypto API (crypto.subtle.digest) no disponible para integridad local.');
        }
        var algo = algoritmoOpcional || registroBase.firma_local_algoritmo || FIRMA_LOCAL_ALGORITMO;
        var objetoFirma = {
            version: registroBase.version,
            entorno_id: registroBase.entorno_id,
            entorno_origen: registroBase.entorno_origen,
            usuario_id: registroBase.usuario_id,
            dominio: registroBase.dominio,
            accion: registroBase.accion,
            rpc: registroBase.rpc,
            entidad_tipo: registroBase.entidad_tipo,
            entidad_id: registroBase.entidad_id,
            clave_idempotencia: registroBase.clave_idempotencia,
            payload: registroBase.payload
        };
        if (algo === FIRMA_LOCAL_ALGORITMO) {
            objetoFirma.alcance_canonico = registroBase.alcance_canonico || null;
            objetoFirma.comanda_id = registroBase.comanda_id || null;
            objetoFirma.mesa_id = registroBase.mesa_id || null;
        }
        var canonico = serializarJsonCanonico(objetoFirma);
        var bytes = new TextEncoder().encode(canonico);
        var digest = await c.subtle.digest('SHA-256', bytes);
        var arr = new Uint8Array(digest);
        var hex = '';
        for (var i = 0; i < arr.length; i++) {
            hex += arr[i].toString(16).padStart(2, '0');
        }
        return hex;
    }

    // -------------------------------------------------------------------------
    // Alcance comercial canonico (Punto A) y compatibilidad con registros v1
    // -------------------------------------------------------------------------
    function derivarAlcanceCanonicoDeRegistro(reg) {
        if (!reg || typeof reg !== 'object') {
            return { alcanceCanonico: null, comandaId: null, mesaId: null, loteId: null, alcanceIndeterminado: true };
        }
        var p = (reg.payload && typeof reg.payload === 'object') ? reg.payload : {};
        var meta = (reg.metadatos && typeof reg.metadatos === 'object') ? reg.metadatos : {};
        var accion = reg.accion || '';
        var comandaId = null;
        if (esUuidValido(reg.comanda_id)) comandaId = reg.comanda_id.trim().toLowerCase();
        else if (esUuidValido(p.p_comanda_id)) comandaId = p.p_comanda_id.trim().toLowerCase();
        // metadatos.* son hints NO verificados: jamas se usan para derivar alcance (registros legacy de detalle -> indeterminado)

        var mesaId = null;
        if (esUuidValido(reg.mesa_id)) mesaId = reg.mesa_id.trim().toLowerCase();
        else if (esUuidValido(p.p_mesa_id)) mesaId = p.p_mesa_id.trim().toLowerCase();

        var loteId = esUuidValido(p.p_lote_id) ? p.p_lote_id.trim().toLowerCase() : null;

        // alcance_canonico persistido solo es evidencia si viaja en la firma local v1b.
        // En v1 (o algoritmo ausente) un campo extra no firmado nunca determina el lock.
        var algoFirma = reg.firma_local_algoritmo || FIRMA_LOCAL_ALGORITMO_V1;
        if (
            algoFirma === FIRMA_LOCAL_ALGORITMO &&
            typeof reg.alcance_canonico === 'string' &&
            reg.alcance_canonico.trim() !== ''
        ) {
            return {
                alcanceCanonico: reg.alcance_canonico.trim(),
                comandaId: comandaId,
                mesaId: mesaId,
                loteId: loteId,
                alcanceIndeterminado: Boolean(reg.alcance_indeterminado)
            };
        }

        if (accion === 'abrir_comanda') {
            if (mesaId) {
                return { alcanceCanonico: 'mesa:' + mesaId, comandaId: null, mesaId: mesaId, loteId: null, alcanceIndeterminado: false };
            }
            var claveRef = reg.clave_idempotencia || 'auto';
            return { alcanceCanonico: 'para_llevar:' + claveRef, comandaId: null, mesaId: null, loteId: null, alcanceIndeterminado: false };
        }
        if (accion === 'marcar_lote_entregado' || accion === 'confirmar_aviso_anulacion') {
            var lid = loteId || (esUuidValido(reg.entidad_id) ? reg.entidad_id.trim().toLowerCase() : null);
            return {
                alcanceCanonico: lid ? ('lote:' + lid) : ('op:' + (reg.clave_idempotencia || 'desconocida')),
                comandaId: comandaId,
                mesaId: null,
                loteId: lid,
                alcanceIndeterminado: !lid
            };
        }
        if (comandaId) {
            return { alcanceCanonico: 'comanda:' + comandaId, comandaId: comandaId, mesaId: mesaId, loteId: loteId, alcanceIndeterminado: false };
        }
        if (accion === 'editar_borrador' || accion === 'retirar_borrador' || accion === 'anular_item_enviado') {
            var did = esUuidValido(p.p_detalle_id) ? p.p_detalle_id.trim().toLowerCase() : (esUuidValido(reg.entidad_id) ? reg.entidad_id.trim().toLowerCase() : null);
            return {
                alcanceCanonico: did ? ('detalle:' + did) : ('op:' + (reg.clave_idempotencia || 'desconocida')),
                comandaId: null,
                mesaId: null,
                loteId: null,
                alcanceIndeterminado: true
            };
        }
        return {
            alcanceCanonico: 'op:' + (reg.clave_idempotencia || 'desconocida'),
            comandaId: null,
            mesaId: mesaId,
            loteId: loteId,
            alcanceIndeterminado: true
        };
    }

    async function resolverAlcanceCanonicoParaMutacion(spec, clave, ctx) {
        var accion = spec.accion;
        var p = spec.payload || {};
        var meta = spec.metadatosLocales || {};

        if (accion === 'abrir_comanda') {
            var mesaId = esUuidValido(p.p_mesa_id) ? p.p_mesa_id.trim().toLowerCase() : null;
            if (mesaId) {
                return { ok: true, alcanceCanonico: 'mesa:' + mesaId, comandaId: null, mesaId: mesaId, loteId: null, alcanceIndeterminado: false };
            }
            var grupo = (typeof spec.solicitudGrupoId === 'string' && spec.solicitudGrupoId.trim())
                ? ('para_llevar_grupo:' + spec.solicitudGrupoId.trim())
                : ('para_llevar:' + clave);
            return { ok: true, alcanceCanonico: grupo, comandaId: null, mesaId: null, loteId: null, alcanceIndeterminado: false };
        }

        if (
            accion === 'agregar_item' || accion === 'enviar_a_cocina' || accion === 'solicitar_cuenta' ||
            accion === 'reabrir_cuenta' || accion === 'cancelar_comanda' || accion === 'cerrar_y_cobrar_comanda' ||
            accion === 'liberar_mesa'
        ) {
            var cid = esUuidValido(p.p_comanda_id) ? p.p_comanda_id.trim().toLowerCase() : null;
            var mid = esUuidValido(p.p_mesa_id) ? p.p_mesa_id.trim().toLowerCase() : null;
            if (!cid) {
                return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: 'No se pudo determinar comanda_id canonico para ' + accion + '.' };
            }
            return { ok: true, alcanceCanonico: 'comanda:' + cid, comandaId: cid, mesaId: mid, loteId: null, alcanceIndeterminado: false };
        }

        if (accion === 'editar_borrador' || accion === 'retirar_borrador' || accion === 'anular_item_enviado') {
            var detId = esUuidValido(p.p_detalle_id) ? p.p_detalle_id.trim().toLowerCase() : null;
            // El comandaId aportado por el consumidor es solo un HINT de contraste; JAMAS determina el alcance.
            var cidHint = esUuidValido(meta.comanda_id) ? meta.comanda_id.trim().toLowerCase() : null;
            var cidResuelto = null;

            if (detId && ctx && ctx.sb && typeof ctx.sb.from === 'function') {
                try {
                    var qDet = await ctx.sb
                        .from('detalle_comandas')
                        .select('id, comanda_id')
                        .eq('id', detId);
                    if (!qDet.error && Array.isArray(qDet.data) && qDet.data.length === 1 && esUuidValido(qDet.data[0].comanda_id)) {
                        cidResuelto = qDet.data[0].comanda_id.trim().toLowerCase();
                    }
                } catch (_) {
                    cidResuelto = null;
                }
            }

            if (!cidResuelto) {
                return {
                    ok: false,
                    estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                    codigo: 'PERTENENCIA_NO_VERIFICABLE',
                    rpcNoEnviada: true,
                    error: 'No se pudo verificar en el servidor a que comanda pertenece el detalle ' + detId + '; mutacion bloqueada (fail-closed). Un comandaId aportado por el consumidor no es evidencia suficiente.'
                };
            }
            if (cidHint && cidHint !== cidResuelto) {
                return {
                    ok: false,
                    estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                    codigo: 'PERTENENCIA_INCONSISTENTE',
                    rpcNoEnviada: true,
                    error: 'El detalle ' + detId + ' pertenece a otra comanda (' + cidResuelto + '), no a ' + cidHint + '.'
                };
            }
            return { ok: true, alcanceCanonico: 'comanda:' + cidResuelto, comandaId: cidResuelto, mesaId: null, loteId: null, alcanceIndeterminado: false };
        }

        if (accion === 'marcar_lote_entregado' || accion === 'confirmar_aviso_anulacion') {
            var loteId = esUuidValido(p.p_lote_id) ? p.p_lote_id.trim().toLowerCase() : null;
            var cidLoteHint = esUuidValido(meta.comanda_id) ? meta.comanda_id.trim().toLowerCase() : null;
            var cidLote = null;
            // Pertenencia lote->comanda: verificable solo con SELECT (RLS: cajero+). El rol cocina opera con alcance 'lote:<id>' sin comanda.
            if (loteId && ctx && ctx.sb && typeof ctx.sb.from === 'function') {
                try {
                    var qLot = await ctx.sb
                        .from('comanda_lotes_cocina')
                        .select('id, comanda_id')
                        .eq('id', loteId);
                    if (!qLot.error && Array.isArray(qLot.data) && qLot.data.length === 1 && esUuidValido(qLot.data[0].comanda_id)) {
                        cidLote = qLot.data[0].comanda_id.trim().toLowerCase();
                    }
                } catch (_) {
                    cidLote = null;
                }
            }
            if (cidLote && cidLoteHint && cidLoteHint !== cidLote) {
                return {
                    ok: false,
                    estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                    codigo: 'PERTENENCIA_INCONSISTENTE',
                    rpcNoEnviada: true,
                    error: 'El lote ' + loteId + ' pertenece a otra comanda (' + cidLote + '), no a ' + cidLoteHint + '.'
                };
            }
            // Si cidLote es null (sin verificacion posible) NO se adopta el hint: alcance acotado al lote.
            return {
                ok: true,
                alcanceCanonico: 'lote:' + (loteId || clave),
                comandaId: cidLote || null,
                mesaId: null,
                loteId: loteId,
                alcanceIndeterminado: false
            };
        }

        return { ok: true, alcanceCanonico: 'op:' + clave, comandaId: null, mesaId: null, loteId: null, alcanceIndeterminado: true };
    }

    function operacionesEnConflictoDeAlcance(opExistente, alcanceNuevo, claveNueva) {
        if (!opExistente || opExistente.estado_operacion === 'resuelta') return false;
        if (opExistente.clave_idempotencia === claveNueva) return true;
        // Una operacion YA confirmada por el servidor (solo falta limpieza local) no bloquea mutaciones posteriores (p.ej. liberar_mesa tras cobro)
        if (opExistente.estado_operacion === 'confirmada_pendiente_limpieza') return false;
        var aEx = derivarAlcanceCanonicoDeRegistro(opExistente);
        if (aEx.alcanceCanonico && alcanceNuevo.alcanceCanonico && aEx.alcanceCanonico === alcanceNuevo.alcanceCanonico) {
            return true;
        }
        if (aEx.comandaId && alcanceNuevo.comandaId && aEx.comandaId === alcanceNuevo.comandaId) {
            return true;
        }
        if (aEx.mesaId && alcanceNuevo.mesaId && aEx.mesaId === alcanceNuevo.mesaId) {
            return true;
        }
        // Si existe una operacion comercial cuyo alcance de comanda quedo indeterminado (ej. detalle legacy sin comanda_id),
        // proteger conservadoramente cualquier mutacion comercial de comanda.
        if (aEx.alcanceIndeterminado && (alcanceNuevo.comandaId || alcanceNuevo.alcanceIndeterminado)) {
            return true;
        }
        return false;
    }

    function obtenerPrefijoStorage(usuarioId, envOpcional) {
        var env = envOpcional || obtenerEntornoValido();
        if (!env || !usuarioId) return null;
        return PREFIJO_STORAGE_OP + env.envId + '::' + String(usuarioId).trim() + '::';
    }

    function construirClaveStorage(usuarioId, claveOperacion, envOpcional) {
        var pref = obtenerPrefijoStorage(usuarioId, envOpcional);
        if (!pref || !claveOperacion) return null;
        return pref + String(claveOperacion).trim();
    }

    function construirNombreLock(usuarioId, alcance, envOpcional) {
        var env = envOpcional || obtenerEntornoValido();
        if (!env || !usuarioId || !alcance) return null;
        return PREFIJO_LOCK + env.envId + '::' + String(usuarioId).trim() + '::' + String(alcance).trim();
    }

    function obtenerStorageLocal() {
        if (typeof localStorage !== 'undefined' && localStorage) return localStorage;
        if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
        return null;
    }

    // -------------------------------------------------------------------------
    // Identidad de usuario autenticado (reutiliza window.dm.supabase / window.dm.auth)
    // -------------------------------------------------------------------------
    async function obtenerContextoUsuario(opciones) {
        var env = obtenerEntornoValido();
        var sb = obtenerCliente();
        if (!env || !sb) {
            return {
                ok: false,
                estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                codigo: 'ENTORNO_BLOQUEADO',
                error: (window.dm && window.dm.envError) || 'Cliente Supabase bloqueado por configuracion invalida o ausente.'
            };
        }

        var validarRemoto = Boolean(opciones && opciones.validarRemoto);
        var usuarioId = null;

        try {
            if (validarRemoto && sb.auth && typeof sb.auth.getUser === 'function') {
                var uRes = await sb.auth.getUser();
                if (uRes && uRes.error) {
                    var msg = String(uRes.error.message || '');
                    if (esMensajeTransporte(msg)) {
                        return {
                            ok: false,
                            estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                            codigo: 'ERROR_RED_AUTENTICACION',
                            error: 'No se pudo verificar la sesion con el servidor por un error de conexion.'
                        };
                    }
                    return {
                        ok: false,
                        estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                        codigo: 'SESION_INVALIDA',
                        error: 'La sesion no es valida o expiro.'
                    };
                }
                usuarioId = uRes && uRes.data && uRes.data.user ? uRes.data.user.id : null;
            } else if (window.dm.auth && typeof window.dm.auth.obtenerSesion === 'function') {
                var ses = await window.dm.auth.obtenerSesion();
                usuarioId = ses && ses.user ? ses.user.id : null;
            } else if (sb.auth && typeof sb.auth.getSession === 'function') {
                var sRes = await sb.auth.getSession();
                usuarioId = sRes && sRes.data && sRes.data.session && sRes.data.session.user
                    ? sRes.data.session.user.id
                    : null;
            }
        } catch (err) {
            return {
                ok: false,
                estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                codigo: 'ERROR_RED_AUTENTICACION',
                error: 'Error de conexion al consultar la identidad autenticada.'
            };
        }

        if (!usuarioId || !esUuidValido(usuarioId)) {
            return {
                ok: false,
                estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                codigo: 'NO_AUTENTICADO',
                error: 'No existe un usuario autenticado activo.'
            };
        }

        var perfil = null;
        if (opciones && opciones.cargarPerfil && window.dm.auth && typeof window.dm.auth.obtenerPerfil === 'function') {
            try {
                perfil = await window.dm.auth.obtenerPerfil(Boolean(opciones.forzarPerfil));
            } catch (_) {
                perfil = null;
            }
        }

        return {
            ok: true,
            env: env,
            sb: sb,
            usuarioId: String(usuarioId).trim().toLowerCase(),
            perfil: perfil
        };
    }

    // Decodificacion de payload JWT estrictamente en memoria (solo lectura de claims sub/role/exp; jamas persiste ni registra JWT)
    function decodificarJwtEnMemoria(token) {
        if (typeof token !== 'string') return null;
        var partes = token.split('.');
        if (partes.length !== 3 || !partes[1]) return null;
        try {
            var b64 = partes[1].replace(/-/g, '+').replace(/_/g, '/');
            var pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
            var jsonStr;
            if (typeof atob === 'function') {
                var bin = atob(b64 + pad);
                var bytes = new Uint8Array(bin.length);
                for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
                jsonStr = new TextDecoder().decode(bytes);
            } else if (typeof Buffer !== 'undefined') {
                jsonStr = Buffer.from(b64 + pad, 'base64').toString('utf8');
            } else {
                return null;
            }
            var parsed = JSON.parse(jsonStr);
            return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : null;
        } catch (_) {
            return null;
        }
    }

    async function leerSesionYTokenActivo(sb) {
        var ses = null;
        if (sb && sb.auth && typeof sb.auth.getSession === 'function') {
            var sRes = await sb.auth.getSession();
            if (sRes && sRes.error) {
                throw sRes.error;
            }
            ses = sRes && sRes.data ? sRes.data.session : null;
        } else if (window.dm && window.dm.auth && typeof window.dm.auth.obtenerSesion === 'function') {
            ses = await window.dm.auth.obtenerSesion();
        }
        var uid = (ses && ses.user && ses.user.id) ? String(ses.user.id).trim().toLowerCase() : null;
        var token = (ses && typeof ses.access_token === 'string' && ses.access_token.trim() !== '') ? ses.access_token.trim() : null;
        return { session: ses, usuarioId: uid, accessToken: token };
    }

    // Verificacion rapida de consistencia de sesion, entorno y token efectivo (Punto E + cierre puntual)
    // Jamas persiste ni registra JWTs; vincula el token verificado exclusivamente en memoria para la peticion actual.
    async function verificarSesionActivaCoincide(usuarioIdEsperado, envEsperado) {
        var env = obtenerEntornoValido();
        var sb = obtenerCliente();
        if (!env || !sb) {
            return {
                ok: false,
                motivo: 'ENTORNO_BLOQUEADO',
                error: (window.dm && window.dm.envError) || 'Cliente Supabase bloqueado por configuracion invalida o ausente.',
                usuarioActual: null
            };
        }
        if (env.envId !== envEsperado.envId || env.canonicalOrigin !== envEsperado.canonicalOrigin) {
            return {
                ok: false,
                motivo: 'CAMBIO_ENTORNO',
                error: 'El entorno Supabase cambio durante la operacion.',
                usuarioActual: null
            };
        }

        var sesInfo;
        try {
            sesInfo = await leerSesionYTokenActivo(sb);
        } catch (err) {
            return {
                ok: false,
                motivo: 'ERROR_RED_AUTENTICACION',
                error: 'Error al consultar la sesion activa.',
                usuarioActual: null
            };
        }

        if (!sesInfo.usuarioId || !esUuidValido(sesInfo.usuarioId)) {
            return {
                ok: false,
                motivo: 'NO_AUTENTICADO',
                error: 'No existe un usuario autenticado activo.',
                usuarioActual: null
            };
        }
        if (sesInfo.usuarioId !== usuarioIdEsperado) {
            return {
                ok: false,
                motivo: 'CAMBIO_USUARIO',
                error: 'La sesion activa cambio a otro usuario (' + sesInfo.usuarioId + '); operacion original pertenecia a ' + usuarioIdEsperado + '.',
                usuarioActual: sesInfo.usuarioId
            };
        }

        var token = sesInfo.accessToken;
        if (token) {
            var claims = decodificarJwtEnMemoria(token);
            if (!claims || !claims.sub || !esUuidValido(claims.sub) || String(claims.sub).trim().toLowerCase() !== usuarioIdEsperado) {
                return {
                    ok: false,
                    motivo: 'TOKEN_IDENTIDAD_INCONSISTENTE',
                    error: 'El token efectivo (sub) no coincide con el propietario de la operacion (' + usuarioIdEsperado + ').',
                    usuarioActual: sesInfo.usuarioId
                };
            }
            if (String(claims.role || '').toLowerCase() === 'service_role') {
                return {
                    ok: false,
                    motivo: 'TOKEN_ROL_PROHIBIDO',
                    error: 'Token con privilegio service_role prohibido en cliente.',
                    usuarioActual: sesInfo.usuarioId
                };
            }
            if (typeof claims.exp === 'number' && Number.isFinite(claims.exp) && (claims.exp * 1000) <= (Date.now() - 5000)) {
                return {
                    ok: false,
                    motivo: 'TOKEN_EXPIRADO',
                    error: 'El token de sesion del propietario ha expirado.',
                    usuarioActual: sesInfo.usuarioId
                };
            }
        } else {
            // En cliente Supabase real (con supabaseKey) exigir token efectivo explicito (fail-closed)
            var esClienteReal = Boolean(typeof sb.supabaseKey === 'string' && sb.supabaseKey.trim() !== '');
            if (esClienteReal) {
                return {
                    ok: false,
                    motivo: 'SESION_SIN_TOKEN_EFECTIVO',
                    error: 'No se pudo obtener un token de acceso efectivo para vincular la identidad de la solicitud.',
                    usuarioActual: sesInfo.usuarioId
                };
            }
        }

        return { ok: true, usuarioActual: sesInfo.usuarioId, env: env, sb: sb, accessToken: token };
    }

    // -------------------------------------------------------------------------
    // Persistencia segura con readback y firma SHA-256 (dm_comandas_op_v1::)
    // Compatible con registros v1 previos (sha256-comandas-canonical-v1) y v1b
    // -------------------------------------------------------------------------
    async function validarRegistroPersistido(reg, usuarioId, env) {
        if (!reg || typeof reg !== 'object' || Array.isArray(reg)) {
            return { ok: false, motivo: 'registro_no_objeto', error: 'El registro persistido no es un objeto JSON valido.' };
        }
        if (reg.usuario_id !== usuarioId) {
            return { ok: false, motivo: 'otro_usuario', error: 'La operacion persistida pertenece a otro usuario.' };
        }
        if (reg.entorno_id !== env.envId || reg.entorno_origen !== env.canonicalOrigin) {
            return { ok: false, motivo: 'otro_entorno', error: 'La operacion persistida pertenece a otro entorno Supabase.' };
        }
        var algo = reg.firma_local_algoritmo || FIRMA_LOCAL_ALGORITMO_V1;
        if (algo !== FIRMA_LOCAL_ALGORITMO_V1 && algo !== FIRMA_LOCAL_ALGORITMO) {
            return { ok: false, motivo: 'algoritmo_desconocido', error: 'Algoritmo de firma local no reconocido: ' + String(algo) };
        }
        if (
            reg.version !== FORMATO_OP_COMANDA_VERSION ||
            typeof reg.accion !== 'string' || !METADATOS_ACCION[reg.accion] ||
            typeof reg.rpc !== 'string' || reg.rpc !== METADATOS_ACCION[reg.accion].rpc ||
            !validarClaveIdempotencia(reg.clave_idempotencia).ok ||
            !reg.payload || typeof reg.payload !== 'object' || Array.isArray(reg.payload) ||
            typeof reg.firma_local !== 'string' || !SHA256_HEX_REGEX.test(reg.firma_local) ||
            typeof reg.creado_en !== 'string' || !reg.creado_en
        ) {
            return { ok: false, motivo: 'estructura_invalida', error: 'Estructura de operacion persistida incompleta o corrupta.' };
        }
        // Verificar que jamas se hayan almacenado secretos ni JWTs en el registro
        var rawCheck = JSON.stringify(reg);
        if (/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\./.test(rawCheck) || /sb_secret_/i.test(rawCheck)) {
            return { ok: false, motivo: 'secreto_prohibido', error: 'Registro persistido contiene material sensible no permitido.' };
        }
        try {
            var esperada = await calcularFirmaLocal(reg, algo);
            if (esperada !== reg.firma_local.toLowerCase()) {
                return { ok: false, motivo: 'firma_alterada', error: 'La firma local SHA-256 no coincide con el payload persistido.' };
            }
        } catch (err) {
            return { ok: false, motivo: 'error_crypto', error: err && err.message ? err.message : 'Error al validar firma local.' };
        }
        return { ok: true, registro: reg };
    }

    async function marcarConfirmadaPendienteLimpieza(op, usuarioId, env, errorLimpieza) {
        try {
            var copia = clonarPuro(op);
            copia.estado_operacion = 'confirmada_pendiente_limpieza';
            copia.actualizado_en = new Date().toISOString();
            copia.ultimo_error = errorLimpieza || 'Confirmada en servidor; fallo la eliminacion en localStorage.';
            var pers = await persistirOperacionConReadback(copia, usuarioId, env);
            if (!pers || !pers.ok) {
                return {
                    ok: false,
                    codigo: (pers && pers.codigo) || 'STORAGE_PERSISTENCIA_LIMPIEZA_FALLIDA',
                    error: (pers && pers.error) || 'No se pudo persistir el estado confirmada_pendiente_limpieza tras fallar removeItem.'
                };
            }
            return { ok: true };
        } catch (err) {
            return {
                ok: false,
                codigo: 'STORAGE_PERSISTENCIA_LIMPIEZA_ERROR',
                error: (err && err.message) ? err.message : 'Excepcion al intentar persistir confirmada_pendiente_limpieza.'
            };
        }
    }

    async function persistirOperacionConReadback(registro, usuarioId, env) {
        var storage = obtenerStorageLocal();
        if (!storage) {
            return { ok: false, codigo: 'STORAGE_NO_DISPONIBLE', error: 'localStorage no esta disponible; operacion bloqueada (fail-closed).' };
        }
        var storageKey = construirClaveStorage(usuarioId, registro.clave_idempotencia, env);
        if (!storageKey) {
            return { ok: false, codigo: 'STORAGE_CLAVE_INVALIDA', error: 'No se pudo construir la clave de almacenamiento.' };
        }
        var serializado;
        try {
            serializado = JSON.stringify(registro);
        } catch (err) {
            return { ok: false, codigo: 'STORAGE_SERIALIZE_ERROR', error: 'No se pudo serializar la operacion.' };
        }
        try {
            storage.setItem(storageKey, serializado);
        } catch (err) {
            var esQuota = Boolean(err && (err.name === 'QuotaExceededError' || err.code === 22 || err.code === 1014));
            return {
                ok: false,
                codigo: esQuota ? 'STORAGE_QUOTA_EXCEEDED' : 'STORAGE_WRITE_ERROR',
                error: esQuota
                    ? 'Almacenamiento local lleno (QuotaExceededError). Mutacion cancelada para prevenir duplicados.'
                    : 'Error de escritura en almacenamiento local: ' + String((err && err.message) || 'desconocido')
            };
        }
        var readback;
        try {
            readback = storage.getItem(storageKey);
        } catch (err) {
            return { ok: false, codigo: 'STORAGE_READBACK_ERROR', error: 'Error al leer el almacenamiento local tras escribir.' };
        }
        if (readback !== serializado) {
            return { ok: false, codigo: 'STORAGE_READBACK_MISMATCH', error: 'Fallo la verificacion readback en localStorage. Envio cancelado.' };
        }
        try {
            var parsed = JSON.parse(readback);
            var val = await validarRegistroPersistido(parsed, usuarioId, env);
            if (!val.ok) {
                return { ok: false, codigo: 'STORAGE_INTEGRIDAD_INVALIDA', error: val.error };
            }
        } catch (_) {
            return { ok: false, codigo: 'STORAGE_READBACK_PARSE_ERROR', error: 'La verificacion readback no devolvio JSON valido.' };
        }
        return { ok: true, storageKey: storageKey };
    }

    function eliminarOperacionConReadback(usuarioId, claveOperacion, env) {
        var storage = obtenerStorageLocal();
        if (!storage) {
            return { ok: false, error: 'localStorage inaccesible al limpiar operacion.' };
        }
        var storageKey = construirClaveStorage(usuarioId, claveOperacion, env);
        if (!storageKey) {
            return { ok: false, error: 'Clave de almacenamiento invalida al limpiar.' };
        }
        try {
            var raw = storage.getItem(storageKey);
            if (raw === null) return { ok: true, yaInexistente: true };
            var parsed = null;
            try {
                parsed = JSON.parse(raw);
            } catch (_) {
                return { ok: false, error: 'Registro corrupto en localStorage; conservado sin eliminar automaticamente.' };
            }
            if (!parsed || parsed.clave_idempotencia !== claveOperacion || parsed.usuario_id !== usuarioId || parsed.entorno_id !== env.envId) {
                return { ok: false, error: 'El registro almacenado no coincide con la operacion/usuario/entorno; conservado.' };
            }
            storage.removeItem(storageKey);
            if (storage.getItem(storageKey) !== null) {
                return { ok: false, error: 'La operacion persistida permanecio en localStorage tras removeItem.' };
            }
            return { ok: true };
        } catch (err) {
            return { ok: false, error: 'Error al eliminar operacion en localStorage: ' + String((err && err.message) || '') };
        }
    }

    async function leerOperacionesDeContexto(usuarioId, env) {
        var storage = obtenerStorageLocal();
        if (!storage) {
            return { ok: false, error: 'localStorage no disponible.', validas: [], corruptas: [] };
        }
        var prefijo = obtenerPrefijoStorage(usuarioId, env);
        var validas = [];
        var corruptas = [];
        try {
            var claves = [];
            for (var i = 0; i < storage.length; i++) {
                var k = storage.key(i);
                if (k && k.indexOf(prefijo) === 0) {
                    claves.push(k);
                }
            }
            for (var j = 0; j < claves.length; j++) {
                var key = claves[j];
                var raw = storage.getItem(key);
                if (raw === null) continue;
                var parsed;
                try {
                    parsed = JSON.parse(raw);
                } catch (_) {
                    corruptas.push({ storageKey: key, motivo: 'json_invalido', alcanceDetectado: null, alcanceIndeterminable: true, error: 'JSON invalido en localStorage.' });
                    continue;
                }
                var val = await validarRegistroPersistido(parsed, usuarioId, env);
                if (val.ok) {
                    validas.push(congelarProfundo(clonarPuro(val.registro)));
                } else {
                    // Un registro corrupto o con firma alterada NO es confiable respecto al alcance declarado -> fail-closed conservador!
                    corruptas.push({
                        storageKey: key,
                        motivo: val.motivo,
                        alcanceDetectado: null,
                        alcanceIndeterminable: true,
                        error: val.error
                    });
                }
            }
        } catch (err) {
            return { ok: false, error: 'Error al enumerar localStorage: ' + String((err && err.message) || ''), validas: [], corruptas: [] };
        }
        validas.sort(function (a, b) {
            return String(a.creado_en).localeCompare(String(b.creado_en));
        });
        return { ok: true, validas: validas, corruptas: corruptas };
    }

    // -------------------------------------------------------------------------
    // Web Locks por entidad/operacion (nunca lock global, nunca anidados)
    // -------------------------------------------------------------------------
    async function ejecutarConBloqueo(usuarioId, alcance, env, callback) {
        if (!verificarWebLocksDisponible()) {
            return {
                adquirido: false,
                estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                codigo: 'WEBLOCKS_NO_DISPONIBLE',
                error: 'Web Locks API no disponible o contexto no seguro; mutacion bloqueada (fail-closed).'
            };
        }
        var lockName = construirNombreLock(usuarioId, alcance, env);
        if (!lockName) {
            return {
                adquirido: false,
                estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                codigo: 'LOCK_NOMBRE_INVALIDO',
                error: 'No se pudo determinar el alcance de bloqueo exclusivo.'
            };
        }
        var nav = typeof navigator !== 'undefined' ? navigator : window.navigator;
        return await nav.locks.request(
            lockName,
            { mode: 'exclusive', ifAvailable: true },
            async function (lock) {
                if (!lock) {
                    return {
                        adquirido: false,
                        estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                        codigo: 'BLOQUEO_OCUPADO',
                        error: 'Ya existe una operacion en curso sobre la misma entidad u operacion en otra pestana o solicitud.'
                    };
                }
                var res = await callback();
                return { adquirido: true, resultado: res };
            }
        );
    }

    // -------------------------------------------------------------------------
    // Invocacion RPC cruda y clasificacion estricta de respuestas (6 estados)
    // -------------------------------------------------------------------------
    function esMensajeTransporte(msg) {
        var m = String(msg || '').toLowerCase();
        return (
            m.indexOf('failed to fetch') !== -1 ||
            m.indexOf('networkerror') !== -1 ||
            m.indexOf('network request failed') !== -1 ||
            m.indexOf('load failed') !== -1 ||
            m.indexOf('fetch failed') !== -1 ||
            m.indexOf('err_internet') !== -1 ||
            m.indexOf('err_connection') !== -1 ||
            m.indexOf('timeout') !== -1 ||
            m.indexOf('abort') !== -1
        );
    }

    function esErrorTransporte(rawResp) {
        if (!rawResp) return true;
        if (rawResp.fuente === 'transporte' || rawResp.esTimeoutOAbort) return true;
        if (rawResp.httpStatus === 0 || rawResp.httpStatus === 408 || rawResp.httpStatus === 429) return true;
        if (typeof rawResp.httpStatus === 'number' && rawResp.httpStatus >= 500) return true;
        return esMensajeTransporte(rawResp.error);
    }

    function registrarLogServicio(nivel, evento, datos) {
        try {
            var lg = typeof window !== 'undefined' && window.dm ? window.dm.logger : null;
            if (lg && typeof lg.registrar === 'function') {
                lg.registrar(Object.assign({ nivel: nivel, modulo: 'mesas-comandas-service', evento: evento }, datos || {}));
            }
        } catch (_) {
            // Un fallo del logger nunca debe interrumpir operaciones
        }
    }

    function esApiKeyPublicaSegura(val) {
        if (typeof val !== 'string') return false;
        var k = val.trim();
        if (!k || /^sb_secret_/i.test(k)) return false;
        var claims = decodificarJwtEnMemoria(k);
        if (claims && String(claims.role || '').toLowerCase() === 'service_role') return false;
        return true;
    }

    function obtenerApiKeyCliente(sb) {
        if (!sb || typeof sb !== 'object') return null;
        if (esApiKeyPublicaSegura(sb.supabaseKey)) return sb.supabaseKey.trim();
        if (sb.rest && sb.rest.headers) {
            if (esApiKeyPublicaSegura(sb.rest.headers.apikey)) {
                return sb.rest.headers.apikey.trim();
            }
            if (typeof sb.rest.headers.get === 'function') {
                var restKey = sb.rest.headers.get('apikey');
                if (esApiKeyPublicaSegura(restKey)) return restKey.trim();
            }
        }
        if (sb.headers) {
            if (esApiKeyPublicaSegura(sb.headers.apikey)) {
                return sb.headers.apikey.trim();
            }
            if (typeof sb.headers.get === 'function') {
                var hdrKey = sb.headers.get('apikey');
                if (esApiKeyPublicaSegura(hdrKey)) return hdrKey.trim();
            }
        }
        if (typeof window !== 'undefined' && window.DM_ENV && esApiKeyPublicaSegura(window.DM_ENV.SUPABASE_PUBLISHABLE_KEY)) {
            return window.DM_ENV.SUPABASE_PUBLISHABLE_KEY.trim();
        }
        return null;
    }

    function validarDestinoRpc(env, sb, rpcName) {
        if (!env || typeof env.supabaseUrl !== 'string' || !rpcName || !/^[a-z][a-z0-9_]*$/.test(rpcName)) {
            return { ok: false, error: 'Destino RPC invalido.' };
        }
        var base = env.supabaseUrl.trim().replace(/\/+$/, '');
        var parsed;
        try {
            parsed = new URL(base);
        } catch (_) {
            return { ok: false, error: 'SUPABASE_URL invalida para RPC.' };
        }
        var host = parsed.hostname.toLowerCase();
        var isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '[::1]';
        if (env.entorno === 'local') {
            if (parsed.protocol !== 'http:' || !isLoopback || host.endsWith('.supabase.co')) {
                return { ok: false, error: 'Destino bloqueado en entorno local: ' + parsed.origin };
            }
        } else if (env.entorno === 'produccion') {
            if (parsed.protocol !== 'https:') {
                return { ok: false, error: 'Destino no HTTPS bloqueado en produccion.' };
            }
        } else {
            return { ok: false, error: 'Entorno desconocido para destino RPC.' };
        }
        if (sb && typeof sb.supabaseUrl === 'string' && sb.supabaseUrl.trim().replace(/\/+$/, '') !== base) {
            return { ok: false, error: 'Incoherencia entre env.supabaseUrl y sb.supabaseUrl.' };
        }
        return { ok: true, endpoint: base + '/rest/v1/rpc/' + rpcName };
    }

    async function invocarRpcCrudo(sb, rpcName, params, opciones) {
        var opts = opciones || {};
        try {
            // Si hay accessToken vinculado en memoria, usar fetch directo por solicitud hacia el destino validado,
            // garantizando que el header Authorization lleve exactamente el JWT del propietario verificado
            // sin depender de lectura asincrona tardia del cliente compartido sb.rpc().
            var apiKey = obtenerApiKeyCliente(sb);
            var env = opts.env || obtenerEntornoValido();
            var fetchFn = (typeof window !== 'undefined' && typeof window.fetch === 'function')
                ? window.fetch.bind(window)
                : (typeof fetch === 'function' ? fetch : null);

            if (opts.accessToken && apiKey && env && fetchFn) {
                var dest = validarDestinoRpc(env, sb, rpcName);
                if (!dest.ok) {
                    return {
                        data: null,
                        error: dest.error,
                        httpStatus: null,
                        pgCode: null,
                        fuente: 'destino_bloqueado',
                        errorNombre: 'DestinationValidationError',
                        esTimeoutOAbort: false
                    };
                }
                var bodyStr = JSON.stringify(params && Object.keys(params).length > 0 ? params : {});
                var httpResp = await fetchFn(dest.endpoint, {
                    method: 'POST',
                    redirect: 'error',
                    headers: {
                        'apikey': apiKey,
                        'Authorization': 'Bearer ' + opts.accessToken,
                        'Content-Type': 'application/json',
                        'Accept': 'application/json'
                    },
                    body: bodyStr
                });
                var httpStatusFetch = httpResp.status;
                var rawText = await httpResp.text();
                var parsedBody = null;
                var parseErr = false;
                if (rawText && rawText.trim() !== '') {
                    try {
                        parsedBody = JSON.parse(rawText);
                    } catch (_) {
                        parseErr = true;
                    }
                }
                if (!httpResp.ok) {
                    var errMsgF = (parsedBody && typeof parsedBody.message === 'string' && parsedBody.message.trim() !== '')
                        ? parsedBody.message.trim()
                        : (parsedBody && typeof parsedBody.error === 'string' && parsedBody.error.trim() !== '')
                            ? parsedBody.error.trim()
                            : ('HTTP ' + httpStatusFetch + ' al invocar ' + rpcName);
                    var pgCodeF = (parsedBody && parsedBody.code) ? String(parsedBody.code) : null;
                    return {
                        data: null,
                        error: errMsgF,
                        httpStatus: httpStatusFetch,
                        pgCode: pgCodeF,
                        fuente: parseErr ? 'respuesta_invalida' : 'postgrest_http_error',
                        errorNombre: null,
                        esTimeoutOAbort: false
                    };
                }
                if (parseErr || !parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
                    return {
                        data: null,
                        error: 'Respuesta HTTP ' + httpStatusFetch + ' vacia o con JSON invalido del servidor.',
                        httpStatus: httpStatusFetch,
                        pgCode: null,
                        fuente: 'respuesta_invalida',
                        errorNombre: 'InvalidResponseShape',
                        esTimeoutOAbort: false
                    };
                }
                if (typeof parsedBody.error === 'string' && parsedBody.error.trim() !== '') {
                    return {
                        data: parsedBody,
                        error: parsedBody.error.trim(),
                        httpStatus: httpStatusFetch,
                        pgCode: null,
                        fuente: 'rpc_json_error',
                        errorNombre: null,
                        esTimeoutOAbort: false
                    };
                }
                return {
                    data: parsedBody,
                    error: null,
                    httpStatus: httpStatusFetch,
                    pgCode: null,
                    fuente: 'rpc_ok',
                    errorNombre: null,
                    esTimeoutOAbort: false
                };
            }

            if (opts.requiereIdentidadVinculada === true) {
                registrarLogServicio('WARN', 'rpc_identidad_no_vinculada', {
                    resultado: 'bloqueado',
                    errorCodigo: 'IDENTIDAD_NO_VINCULADA',
                    detalles: { fuente: 'identidad_no_vinculada', motivo: rpcName }
                });
                return {
                    data: null,
                    error: 'Se requiere token vinculado, clave publica y fetch hacia destino validado para mutaciones protegidas.',
                    httpStatus: null,
                    pgCode: null,
                    fuente: 'identidad_no_vinculada',
                    errorNombre: 'IdentityBindingError',
                    esTimeoutOAbort: false
                };
            }

            // Ruta alternativa exclusiva para lecturas o entornos sin identidad vinculada requerida
            if (opts.usuarioIdEsperado && sb && sb.auth && typeof sb.auth.getSession === 'function') {
                var sesSync = await leerSesionYTokenActivo(sb);
                if (!sesSync.usuarioId || sesSync.usuarioId !== opts.usuarioIdEsperado) {
                    return {
                        data: null,
                        error: 'La sesion cambio inmediatamente antes de invocar sb.rpc().',
                        httpStatus: null,
                        pgCode: null,
                        fuente: 'cambio_sesion_pre_rpc',
                        errorNombre: 'SessionMismatchPreRpc',
                        esTimeoutOAbort: false
                    };
                }
            }

            var resp = params && Object.keys(params).length > 0
                ? await sb.rpc(rpcName, params)
                : await sb.rpc(rpcName);

            var httpStatus = (resp && typeof resp.status === 'number') ? resp.status : null;
            var rpcError = (resp && resp.error) ? resp.error : null;
            var rpcData = resp ? resp.data : null;

            if (rpcError) {
                var msg = String(rpcError.message || 'Error de comunicacion con el servidor');
                var code = rpcError.code ? String(rpcError.code) : null;
                var nameErr = rpcError.name ? String(rpcError.name) : null;
                var msgLower = msg.toLowerCase();
                var esAbort = nameErr === 'AbortError' || msgLower.indexOf('abort') !== -1 || msgLower.indexOf('timeout') !== -1;
                var esParseJson = nameErr === 'SyntaxError' || msgLower.indexOf('json') !== -1 || msgLower.indexOf('unexpected token') !== -1 || msgLower.indexOf('unexpected end') !== -1;
                var esRed = httpStatus === 0 || (httpStatus === null && !code) || esMensajeTransporte(msg);

                var fuente = 'postgrest_http_error';
                if (esAbort || esRed) fuente = 'transporte';
                else if (esParseJson) fuente = 'respuesta_invalida';

                return {
                    data: null,
                    error: msg,
                    httpStatus: httpStatus,
                    pgCode: code,
                    fuente: fuente,
                    errorNombre: nameErr,
                    esTimeoutOAbort: esAbort
                };
            }

            if (!rpcData || typeof rpcData !== 'object' || Array.isArray(rpcData)) {
                return {
                    data: null,
                    error: 'Respuesta vacia o con formato JSON inesperado del servidor.',
                    httpStatus: httpStatus,
                    pgCode: null,
                    fuente: 'respuesta_invalida',
                    errorNombre: 'InvalidResponseShape',
                    esTimeoutOAbort: false
                };
            }

            if (typeof rpcData.error === 'string' && rpcData.error.trim() !== '') {
                return {
                    data: rpcData,
                    error: rpcData.error.trim(),
                    httpStatus: httpStatus,
                    pgCode: null,
                    fuente: 'rpc_json_error',
                    errorNombre: null,
                    esTimeoutOAbort: false
                };
            }

            return {
                data: rpcData,
                error: null,
                httpStatus: httpStatus,
                pgCode: null,
                fuente: 'rpc_ok',
                errorNombre: null,
                esTimeoutOAbort: false
            };
        } catch (e) {
            var errName = (e && e.name) ? String(e.name) : 'Error';
            var errMsg = String((e && e.message) || 'Error de transporte al invocar RPC.');
            var esAb = errName === 'AbortError' || errMsg.toLowerCase().indexOf('timeout') !== -1;
            var esJson = errName === 'SyntaxError' || errMsg.toLowerCase().indexOf('json') !== -1;
            return {
                data: null,
                error: errMsg,
                httpStatus: null,
                pgCode: null,
                fuente: esJson ? 'respuesta_invalida' : 'transporte',
                errorNombre: errName,
                esTimeoutOAbort: esAb
            };
        }
    }

    // Validador estructural especifico por RPC para evitar aceptar HTTP 200 corruptos/incompletos
    function validarEstructuraRespuestaRpc(rpcName, data) {
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
            return { ok: false, motivo: 'La respuesta no es un objeto JSON.' };
        }
        if (data.exito !== true) {
            return { ok: false, motivo: 'Falta bandera exito === true en respuesta HTTP 200.' };
        }
        if (data.idempotente !== undefined && typeof data.idempotente !== 'boolean') {
            return { ok: false, motivo: 'Campo idempotente invalido en respuesta.' };
        }
        switch (rpcName) {
            case 'fn_listar_mesas_estado':
                if (!Array.isArray(data.mesas) || !Array.isArray(data.para_llevar_activas)) {
                    return { ok: false, motivo: 'fn_listar_mesas_estado debe devolver arreglos mesas y para_llevar_activas.' };
                }
                return { ok: true };
            case 'fn_obtener_comanda_detalle':
                if (!data.comanda || typeof data.comanda !== 'object' || !esUuidValido(data.comanda.id)) {
                    return { ok: false, motivo: 'Detalle de comanda sin comanda.id UUID valido.' };
                }
                if (!validarVersionSegura(data.comanda.version_fila, 'comanda.version_fila').ok) {
                    return { ok: false, motivo: 'Detalle de comanda sin comanda.version_fila segura.' };
                }
                if (!data.resumen || typeof data.resumen !== 'object' || !validarFirmaCuenta(data.resumen.firma_cuenta).ok) {
                    return { ok: false, motivo: 'Detalle de comanda sin resumen.firma_cuenta SHA-256 valida.' };
                }
                if (!Array.isArray(data.items) || !Array.isArray(data.lotes)) {
                    return { ok: false, motivo: 'Detalle de comanda sin arreglos items y lotes.' };
                }
                for (var i = 0; i < data.items.length; i++) {
                    var it = data.items[i];
                    if (!it || !esUuidValido(it.id) || !validarVersionSegura(it.version_fila, 'items[' + i + '].version_fila').ok) {
                        return { ok: false, motivo: 'Item en detalle sin id UUID o version_fila segura.' };
                    }
                }
                return { ok: true };
            case 'fn_cocina_obtener_cola':
                if (typeof data.solo_lectura !== 'boolean' || !Array.isArray(data.data)) {
                    return { ok: false, motivo: 'fn_cocina_obtener_cola debe devolver solo_lectura booleano y arreglo data.' };
                }
                return { ok: true };
            case 'fn_admin_configurar_modulo_mesas':
                if (typeof data.valor_booleano !== 'boolean' || !validarVersionSegura(data.version_fila, 'version_fila').ok) {
                    return { ok: false, motivo: 'fn_admin_configurar_modulo_mesas sin valor_booleano o version_fila segura.' };
                }
                return { ok: true };
            case 'fn_admin_guardar_mesa':
                if (!data.mesa || typeof data.mesa !== 'object' || !esUuidValido(data.mesa.id) || !validarVersionSegura(data.mesa.version_fila, 'mesa.version_fila').ok) {
                    return { ok: false, motivo: 'fn_admin_guardar_mesa sin mesa.id o mesa.version_fila segura.' };
                }
                return { ok: true };
            case 'fn_abrir_comanda':
                if (!esUuidValido(data.comanda_id) || typeof data.codigo_comanda !== 'string' || !validarVersionSegura(data.version_fila, 'version_fila').ok) {
                    return { ok: false, motivo: 'fn_abrir_comanda sin comanda_id, codigo_comanda o version_fila valida.' };
                }
                return { ok: true };
            case 'fn_comanda_agregar_item':
            case 'fn_comanda_editar_borrador':
                if (!esUuidValido(data.detalle_id) || !validarVersionSegura(data.version_fila, 'version_fila').ok) {
                    return { ok: false, motivo: rpcName + ' sin detalle_id o version_fila valida.' };
                }
                return { ok: true };
            case 'fn_comanda_retirar_borrador':
                if (!esUuidValido(data.detalle_id) || data.retirado !== true) {
                    return { ok: false, motivo: 'fn_comanda_retirar_borrador sin detalle_id o retirado === true.' };
                }
                return { ok: true };
            case 'fn_comanda_enviar_a_cocina':
                if (!esUuidValido(data.lote_id) || !Number.isInteger(data.items_enviados) || data.items_enviados < 1) {
                    return { ok: false, motivo: 'fn_comanda_enviar_a_cocina sin lote_id o items_enviados validos.' };
                }
                return { ok: true };
            case 'fn_comanda_anular_item_enviado':
                if (!esUuidValido(data.detalle_id) || data.estado_item !== 'anulado') {
                    return { ok: false, motivo: 'fn_comanda_anular_item_enviado sin detalle_id o estado_item === "anulado".' };
                }
                return { ok: true };
            case 'fn_comanda_solicitar_cuenta':
                if (!esUuidValido(data.comanda_id) || data.estado !== 'cuenta_solicitada') {
                    return { ok: false, motivo: 'fn_comanda_solicitar_cuenta sin comanda_id o estado cuenta_solicitada.' };
                }
                return { ok: true };
            case 'fn_comanda_reabrir_cuenta':
                if (!esUuidValido(data.comanda_id) || data.estado !== 'abierta') {
                    return { ok: false, motivo: 'fn_comanda_reabrir_cuenta sin comanda_id o estado abierta.' };
                }
                return { ok: true };
            case 'fn_comanda_cancelar':
                if (!esUuidValido(data.comanda_id) || data.estado !== 'cancelada') {
                    return { ok: false, motivo: 'fn_comanda_cancelar sin comanda_id o estado cancelada.' };
                }
                return { ok: true };
            case 'fn_cerrar_y_cobrar_comanda':
                if (
                    !esUuidValido(data.venta_id) ||
                    !esUuidValido(data.comanda_id) ||
                    parsearMontoACentavos(data.total) === null ||
                    !validarMetodoPago(data.forma_pago).ok
                ) {
                    return { ok: false, motivo: 'fn_cerrar_y_cobrar_comanda sin venta_id, comanda_id, total o forma_pago validos.' };
                }
                return { ok: true };
            case 'fn_liberar_mesa':
                if (!esUuidValido(data.comanda_id) || !esUuidValido(data.mesa_id) || !esUuidValido(data.venta_id)) {
                    return { ok: false, motivo: 'fn_liberar_mesa sin comanda_id, mesa_id o venta_id validos.' };
                }
                return { ok: true };
            case 'fn_cocina_actualizar_estado':
                if (!esUuidValido(data.origen_id) || typeof data.estado_preparacion !== 'string') {
                    return { ok: false, motivo: 'fn_cocina_actualizar_estado sin origen_id o estado_preparacion.' };
                }
                return { ok: true };
            case 'fn_cocina_marcar_lote_entregado':
                if (!esUuidValido(data.lote_id) || !esUuidValido(data.comanda_id)) {
                    return { ok: false, motivo: 'fn_cocina_marcar_lote_entregado sin lote_id o comanda_id.' };
                }
                return { ok: true };
            case 'fn_cocina_confirmar_aviso_anulacion':
                if (!esUuidValido(data.lote_id) || typeof data.detalles_confirmados !== 'number') {
                    return { ok: false, motivo: 'fn_cocina_confirmar_aviso_anulacion sin lote_id o detalles_confirmados.' };
                }
                return { ok: true };
            default:
                return { ok: true };
        }
    }

    function clasificarRespuestaRpc(rpcName, rawResp, contexto) {
        var esReintento = Boolean(contexto && contexto.esReintento);
        var huboInciertoPrevio = Boolean(contexto && contexto.huboInciertoPrevio);
        var puedeEliminarEnRechazo = !esReintento && !huboInciertoPrevio;

        // Soportar tanto la envoltura interna de invocarRpcCrudo como una respuesta cruda tipo Supabase { data, error, status }
        var httpStatus = null;
        if (rawResp && typeof rawResp.httpStatus === 'number') httpStatus = rawResp.httpStatus;
        else if (rawResp && typeof rawResp.status === 'number') httpStatus = rawResp.status;

        var pgCode = null;
        if (rawResp && rawResp.pgCode) pgCode = String(rawResp.pgCode);
        else if (rawResp && rawResp.error && typeof rawResp.error === 'object' && rawResp.error.code) pgCode = String(rawResp.error.code);

        var fuente = (rawResp && rawResp.fuente) ? String(rawResp.fuente) : '';
        var errMsg = '';
        if (rawResp && typeof rawResp.error === 'string') errMsg = rawResp.error.trim();
        else if (rawResp && rawResp.error && typeof rawResp.error === 'object' && rawResp.error.message) errMsg = String(rawResp.error.message).trim();
        else if (rawResp && rawResp.data && typeof rawResp.data.error === 'string') errMsg = rawResp.data.error.trim();

        if (!fuente && rawResp) {
            if (rawResp.error) {
                fuente = 'postgrest_error';
            } else if (rawResp.data && typeof rawResp.data === 'object' && typeof rawResp.data.error === 'string') {
                fuente = 'rpc_json_error';
            } else if (rawResp.data && typeof rawResp.data === 'object') {
                fuente = 'rpc_ok';
            } else {
                fuente = 'respuesta_invalida';
            }
        }

        // 1. Contrato incompatible (PGRST202, PGRST203, PGRST204, 42883, HTTP 404 — JAMAS denegacion de permisos!)
        if (
            httpStatus === 404 ||
            pgCode === 'PGRST202' ||
            pgCode === 'PGRST203' ||
            pgCode === 'PGRST204' ||
            pgCode === '42883' ||
            /could not find the function|could not choose the best candidate function|function .* does not exist/i.test(errMsg)
        ) {
            return {
                estado: ESTADOS_RESULTADO.CONTRATO_INCOMPATIBLE,
                ok: false,
                esIncierto: false,
                esContratoIncompatible: true,
                puedeEliminarOperacion: false,
                httpStatus: httpStatus,
                pgCode: pgCode,
                error: errMsg || 'Contrato RPC incompatible o funcion inexistente en PostgREST (' + rpcName + ').'
            };
        }

        // 2. Respuesta HTTP 2xx exitosa -> validar estructura estricta del contrato
        if (
            fuente === 'rpc_ok' &&
            (httpStatus === null || (httpStatus >= 200 && httpStatus < 300)) &&
            !rawResp.error
        ) {
            var check = validarEstructuraRespuestaRpc(rpcName, rawResp.data);
            if (!check.ok) {
                return {
                    estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                    ok: false,
                    esIncierto: true,
                    puedeEliminarOperacion: false,
                    httpStatus: httpStatus,
                    pgCode: pgCode,
                    motivoIncoherencia: check.motivo,
                    error: 'Respuesta HTTP 200 incoherente con el contrato de ' + rpcName + ': ' + check.motivo
                };
            }
            var esIdemp = rawResp.data.idempotente === true;
            return {
                estado: esIdemp ? ESTADOS_RESULTADO.EXITO_IDEMPOTENTE : ESTADOS_RESULTADO.EXITO_CONFIRMADO,
                ok: true,
                esIncierto: false,
                esIdempotente: esIdemp,
                versionPuedeNoSerActual: esIdemp,
                requiereRecargaRecomendada: true,
                puedeEliminarOperacion: true,
                httpStatus: httpStatus,
                pgCode: null,
                data: rawResp.data,
                error: null
            };
        }

        // 3. Transporte, timeout, 5xx o respuesta JSON invalida -> RESULTADO_INCIERTO
        if (
            fuente === 'transporte' ||
            fuente === 'respuesta_invalida' ||
            (rawResp && rawResp.esTimeoutOAbort === true) ||
            httpStatus === 0 ||
            httpStatus === 408 ||
            httpStatus === 429 ||
            (httpStatus !== null && httpStatus >= 500)
        ) {
            return {
                estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                ok: false,
                esIncierto: true,
                puedeEliminarOperacion: false,
                httpStatus: httpStatus,
                pgCode: pgCode,
                error: errMsg || 'Interrupcion de red, timeout o error del servidor; el resultado de la operacion es incierto.'
            };
        }

        // 4. Errores internos genericos de WHEN OTHERS en PostgreSQL -> RESULTADO_INCIERTO
        if (
            fuente === 'rpc_json_error' &&
            /^No se pudo (completar|abrir|agregar|editar|retirar|enviar|anular|solicitar|reabrir|cancelar|liberar|guardar|actualizar|registrar|confirmar|consultar)/i.test(errMsg)
        ) {
            return {
                estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                ok: false,
                esIncierto: true,
                puedeEliminarOperacion: false,
                httpStatus: httpStatus,
                pgCode: pgCode,
                error: errMsg
            };
        }

        // 5. Conflicto optimista de version o firma de cuenta obsoleta -> CONFLICTO_VERSION
        if (
            fuente === 'rpc_json_error' &&
            (
                (rawResp && rawResp.data && rawResp.data.codigo === 'CONFLICTO_VERSION') ||
                /(modificad[oa]\s+concurrentemente|version\s+actual|version_fila|firma_cuenta|firma\s+de\s+(la\s+)?cuenta|composicion\s+de\s+la\s+cuenta|total\s+esperado\s+.*difiere|actualice\s+.*antes\s+de)/i.test(errMsg)
            )
        ) {
            return {
                estado: ESTADOS_RESULTADO.CONFLICTO_VERSION,
                ok: false,
                esIncierto: !puedeEliminarEnRechazo,
                puedeEliminarOperacion: puedeEliminarEnRechazo,
                requiereRecarga: true,
                requiereNuevaAutorizacion: true,
                httpStatus: httpStatus,
                pgCode: pgCode,
                error: errMsg
            };
        }

        // 6. Permisos HTTP 401/403 o PG 42501 o acceso denegado RPC
        // REGLA ESTRICTA: tras un resultado incierto previo, 403/401 NO demuestra que la operacion nunca se ejecuto!
        if (
            httpStatus === 401 ||
            httpStatus === 403 ||
            pgCode === '42501' ||
            (fuente === 'rpc_json_error' && /acceso denegado|usuario no autenticado|solo un administrador|solo cocina|solo el personal|solo supervisor/i.test(errMsg))
        ) {
            return {
                estado: puedeEliminarEnRechazo ? ESTADOS_RESULTADO.RECHAZO_NEGOCIO : ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                ok: false,
                esErrorPermisos: true,
                esIncierto: !puedeEliminarEnRechazo,
                puedeEliminarOperacion: puedeEliminarEnRechazo,
                httpStatus: httpStatus,
                pgCode: pgCode,
                error: errMsg || 'Acceso denegado por falta de permisos o sesion invalida.'
            };
        }

        // 7. Conflicto de idempotencia -> conservar operacion para revision (nunca borrar)
        if (
            fuente === 'rpc_json_error' &&
            /clave de idempotencia (pertenece a otro usuario|ya fue utilizada)|no se encuentra completada/i.test(errMsg)
        ) {
            return {
                estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                ok: false,
                esConflictoIdempotencia: true,
                esIncierto: false,
                puedeEliminarOperacion: false,
                httpStatus: httpStatus,
                pgCode: pgCode,
                error: errMsg
            };
        }

        // 8. Rechazo de negocio confirmado del contrato RPC
        if (fuente === 'rpc_json_error' && errMsg) {
            return {
                estado: puedeEliminarEnRechazo ? ESTADOS_RESULTADO.RECHAZO_NEGOCIO : ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                ok: false,
                esIncierto: !puedeEliminarEnRechazo,
                puedeEliminarOperacion: puedeEliminarEnRechazo,
                httpStatus: httpStatus,
                pgCode: pgCode,
                error: errMsg
            };
        }

        // Fallback conservador: todo caso no clasificado inequívocamente es incierto
        return {
            estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
            ok: false,
            esIncierto: true,
            puedeEliminarOperacion: false,
            httpStatus: httpStatus,
            pgCode: pgCode,
            error: errMsg || 'Respuesta inesperada del servidor; resultado incierto.'
        };
    }

    // -------------------------------------------------------------------------
    // Controlador de lecturas monotónico (proteccion contra respuestas fuera de orden)
    // -------------------------------------------------------------------------
    function crearControladorLecturas() {
        var secuencias = Object.create(null);
        return {
            iniciar: function (claveLectura) {
                var k = String(claveLectura || 'default');
                var next = (secuencias[k] || 0) + 1;
                secuencias[k] = next;
                return next;
            },
            esVigente: function (claveLectura, secuencia) {
                var k = String(claveLectura || 'default');
                return secuencias[k] === secuencia;
            },
            obtenerSecuenciaActual: function (claveLectura) {
                var k = String(claveLectura || 'default');
                return secuencias[k] || 0;
            }
        };
    }

    var _controladorLecturasGlobal = crearControladorLecturas();

    // -------------------------------------------------------------------------
    // Lecturas y construccion de snapshots inmutables (Seccion 8)
    // -------------------------------------------------------------------------
    async function ejecutarLectura(rpcName, params, claveSecuencia, opciones) {
        var ctx = await obtenerContextoUsuario({ validarRemoto: false });
        if (!ctx.ok) {
            return {
                ok: false,
                estado: ctx.estado,
                codigo: ctx.codigo,
                error: ctx.error,
                data: null,
                obsoleta: false
            };
        }
        var ctrl = (opciones && opciones.controladorLecturas) ? opciones.controladorLecturas : _controladorLecturasGlobal;
        var seq = ctrl.iniciar(claveSecuencia);

        var raw = await invocarRpcCrudo(ctx.sb, rpcName, params);
        var clasif = clasificarRespuestaRpc(rpcName, raw, { esReintento: false, huboInciertoPrevio: false });
        var esVigente = ctrl.esVigente(claveSecuencia, seq);

        if (!clasif.ok) {
            return {
                ok: false,
                estado: clasif.estado,
                httpStatus: clasif.httpStatus,
                pgCode: clasif.pgCode,
                error: clasif.error,
                data: null,
                secuencia: seq,
                obsoleta: !esVigente
            };
        }

        return {
            ok: true,
            estado: clasif.estado,
            httpStatus: clasif.httpStatus,
            data: congelarProfundo(clonarPuro(clasif.data)),
            error: null,
            secuencia: seq,
            obsoleta: !esVigente,
            consultadoEn: new Date().toISOString()
        };
    }

    async function listarMesasEstado(opciones) {
        return await ejecutarLectura('fn_listar_mesas_estado', null, 'listar_mesas_estado', opciones);
    }

    async function obtenerComandaDetalle(comandaId, opciones) {
        var idVal = normalizarUuid(comandaId, 'p_comanda_id');
        if (!idVal.ok) {
            return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: idVal.error, data: null, snapshot: null };
        }
        var res = await ejecutarLectura(
            'fn_obtener_comanda_detalle',
            { p_comanda_id: idVal.valor },
            'comanda_detalle:' + idVal.valor,
            opciones
        );
        if (!res.ok) {
            return Object.assign({}, res, { snapshot: null });
        }
        var d = res.data;
        var totalCent = parsearMontoACentavos(d.resumen.total_acumulado);
        var snapshot = congelarProfundo({
            origen_snapshot: 'fn_obtener_comanda_detalle',
            capturado_en: res.consultadoEn,
            secuencia_lectura: res.secuencia,
            comanda: d.comanda,
            venta: d.venta || null,
            lotes: d.lotes,
            items: d.items,
            resumen: Object.assign({}, d.resumen, {
                total_acumulado_centavos: totalCent
            })
        });
        return Object.assign({}, res, { snapshot: snapshot });
    }

    async function obtenerColaCocina(opciones) {
        var res = await ejecutarLectura('fn_cocina_obtener_cola', null, 'cocina_cola', opciones);
        if (!res.ok) return res;
        // Normalizar diferenciacion inequivoca de origen sin exponer montos ni PII
        var colaNormalizada = (res.data.data || []).map(function (el) {
            var esDelivery = el.origen_tipo === 'delivery_web';
            return {
                origen_tipo: el.origen_tipo,
                tipo_servicio: esDelivery ? 'delivery_web' : (el.tipo_servicio || 'mesa'),
                origen_id: el.origen_id,
                lote_id: esDelivery ? null : (el.lote_id || el.origen_id),
                comanda_id: esDelivery ? null : (el.comanda_id || null),
                codigo: el.codigo,
                etiqueta_origen: el.etiqueta_origen,
                referencia_operativa: el.referencia_operativa || null,
                numero_lote: el.numero_lote,
                es_adicional: Boolean(el.es_adicional),
                estado_preparacion: el.estado_preparacion,
                comanda_pagada: Boolean(el.comanda_pagada),
                retirado_en: el.retirado_en || null,
                aviso_cancelacion_pendiente: Boolean(el.aviso_cancelacion_pendiente),
                hora: el.hora,
                creado_en: el.creado_en,
                notas_preparacion: el.notas_preparacion || null,
                platillos: Array.isArray(el.platillos) ? el.platillos : [],
                avisos_anulacion: Array.isArray(el.avisos_anulacion) ? el.avisos_anulacion : []
            };
        });
        return Object.assign({}, res, {
            soloLectura: res.data.solo_lectura === true,
            items: congelarProfundo(colaNormalizada)
        });
    }

    async function consultarConfiguracionModuloMesas(opciones) {
        return await ejecutarLectura(
            'fn_admin_configurar_modulo_mesas',
            { p_bloquear_venta_directa_mesas: null, p_version_esperada: null },
            'admin_config_mesas',
            opciones
        );
    }

    // Construir snapshot inmutable de autorizacion de envio a cocina (sin releer borradores nuevos!)
    function crearSnapshotEnvioCocina(detalleSnapshot, detalleIdsSeleccionados) {
        if (!detalleSnapshot || !detalleSnapshot.comanda || !Array.isArray(detalleSnapshot.items)) {
            return { ok: false, error: 'Snapshot de detalle de comanda invalido.' };
        }
        var cidVal = normalizarUuid(detalleSnapshot.comanda.id, 'comanda.id');
        if (!cidVal.ok) return cidVal;

        var porId = Object.create(null);
        for (var i = 0; i < detalleSnapshot.items.length; i++) {
            var it = detalleSnapshot.items[i];
            if (it && it.id) {
                porId[String(it.id).toLowerCase()] = it;
            }
        }

        var idsObjetivo;
        if (Array.isArray(detalleIdsSeleccionados)) {
            if (detalleIdsSeleccionados.length === 0) {
                return { ok: false, error: 'Debe seleccionar al menos un borrador del snapshot observado.' };
            }
            idsObjetivo = detalleIdsSeleccionados;
        } else {
            // Tomar exclusivamente los borradores presentes en el snapshot observado (nunca consultar BD!)
            idsObjetivo = detalleSnapshot.items
                .filter(function (x) { return x && x.estado_item === 'borrador'; })
                .map(function (x) { return x.id; });
            if (idsObjetivo.length === 0) {
                return { ok: false, error: 'El snapshot observado no contiene items en borrador.' };
            }
        }

        var itemsAutorizados = [];
        var vistos = Object.create(null);
        for (var j = 0; j < idsObjetivo.length; j++) {
            var u = normalizarUuid(idsObjetivo[j], 'detalleIdsSeleccionados[' + j + ']');
            if (!u.ok) return u;
            if (vistos[u.valor]) {
                return { ok: false, error: 'Seleccion de envio contiene detalle_id duplicado: ' + u.valor };
            }
            vistos[u.valor] = true;
            var itemSnap = porId[u.valor];
            if (!itemSnap) {
                return { ok: false, error: 'El item ' + u.valor + ' no pertenece al snapshot observado por el operador.' };
            }
            if (itemSnap.estado_item !== 'borrador') {
                return { ok: false, error: 'El item ' + u.valor + ' no se encuentra en borrador en el snapshot.' };
            }
            var ver = validarVersionSegura(itemSnap.version_fila, 'version_fila');
            if (!ver.ok) return ver;
            itemsAutorizados.push({
                detalleId: u.valor,
                versionEsperada: ver.valor,
                nombreProducto: itemSnap.nombre_producto_snapshot || null,
                cantidad: itemSnap.cantidad
            });
        }

        return {
            ok: true,
            snapshot: congelarProfundo({
                tipo: 'snapshot_envio_cocina',
                comandaId: cidVal.valor,
                comandaVersion: detalleSnapshot.comanda.version_fila,
                capturadoEn: detalleSnapshot.capturado_en || new Date().toISOString(),
                items: itemsAutorizados
            })
        };
    }

    // Construir snapshot inmutable de autorizacion de cobro (autoridad: PostgreSQL, nunca catalogo local!)
    function crearSnapshotCobro(detalleSnapshot) {
        if (!detalleSnapshot || !detalleSnapshot.comanda || !detalleSnapshot.resumen) {
            return { ok: false, error: 'Snapshot de detalle de comanda invalido para preparar cobro.' };
        }
        var cidVal = normalizarUuid(detalleSnapshot.comanda.id, 'comanda.id');
        if (!cidVal.ok) return cidVal;
        var verVal = validarVersionSegura(detalleSnapshot.resumen.version_fila !== undefined ? detalleSnapshot.resumen.version_fila : detalleSnapshot.comanda.version_fila, 'version_fila');
        if (!verVal.ok) return verVal;
        var firmaVal = validarFirmaCuenta(detalleSnapshot.resumen.firma_cuenta);
        if (!firmaVal.ok) return firmaVal;
        var totalVal = validarImporteCobro(detalleSnapshot.resumen.total_acumulado);
        if (!totalVal.ok) {
            return { ok: false, error: 'La comanda en el snapshot no tiene importe cobrable valido (> 0).' };
        }
        return {
            ok: true,
            snapshot: congelarProfundo({
                tipo: 'snapshot_cobro',
                comandaId: cidVal.valor,
                codigoComanda: detalleSnapshot.comanda.codigo_comanda || null,
                estadoComanda: detalleSnapshot.comanda.estado,
                tipoServicio: detalleSnapshot.comanda.tipo_servicio,
                mesaId: detalleSnapshot.comanda.mesa_id || null,
                totalEsperado: totalVal.valor,
                totalEsperadoCentavos: totalVal.centavos,
                firmaCuenta: firmaVal.valor,
                versionEsperada: verVal.valor,
                itemsBorrador: Number(detalleSnapshot.resumen.items_borrador || 0),
                lotesCocinaPendientes: Number(detalleSnapshot.resumen.lotes_cocina_pendientes || 0),
                requiereConfirmacionCocina: Boolean(detalleSnapshot.resumen.requiere_confirmacion_cocina),
                puedeCobrar: Boolean(detalleSnapshot.resumen.puede_cobrar),
                capturadoEn: detalleSnapshot.capturado_en || new Date().toISOString()
            })
        };
    }

    // -------------------------------------------------------------------------
    // Motor comun para mutaciones idempotentes (persiste -> bloquea -> RPC -> clasifica)
    // -------------------------------------------------------------------------
    async function ejecutarMutacionIdempotente(spec) {
        // spec: { accion, entidadId, lockAlcance, claveIdempotencia, payload, metadatosLocales }
        var meta = METADATOS_ACCION[spec.accion];
        if (!meta) {
            return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'ACCION_DESCONOCIDA', error: 'Accion no soportada: ' + spec.accion };
        }

        if (!verificarWebCryptoDisponible()) {
            return {
                ok: false,
                estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                codigo: 'WEBCRYPTO_NO_DISPONIBLE',
                error: 'Web Crypto API no disponible; mutacion idempotente bloqueada (fail-closed).'
            };
        }
        if (!verificarWebLocksDisponible()) {
            return {
                ok: false,
                estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                codigo: 'WEBLOCKS_NO_DISPONIBLE',
                error: 'Web Locks API no disponible; mutacion idempotente bloqueada (fail-closed).'
            };
        }

        // Clave de idempotencia
        var clave;
        if (spec.claveIdempotencia !== undefined && spec.claveIdempotencia !== null) {
            var kVal = validarClaveIdempotencia(spec.claveIdempotencia);
            if (!kVal.ok) {
                return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'CLAVE_INVALIDA', error: kVal.error };
            }
            clave = kVal.valor;
        } else {
            clave = generarClaveIdempotencia(meta.dominio);
        }

        // Inyectar clave en payload exacto
        var payloadExacto = clonarPuro(spec.payload);
        payloadExacto.p_clave_idempotencia = clave;

        // Validar entorno e identidad autenticada ANTES del bloqueo
        var ctxPre = await obtenerContextoUsuario({ validarRemoto: false });
        if (!ctxPre.ok) {
            return { ok: false, estado: ctxPre.estado, codigo: ctxPre.codigo, error: ctxPre.error, claveIdempotencia: clave };
        }

        // Punto A: Resolver alcance comercial canonico (comanda:<id> / mesa:<id> / lote:<id> / para_llevar:<clave>)
        // verificando pertenencia real detalle->comanda / lote->comanda cuando aplica.
        var alcRes = await resolverAlcanceCanonicoParaMutacion(
            { accion: spec.accion, payload: payloadExacto, metadatosLocales: spec.metadatosLocales, solicitudGrupoId: spec.solicitudGrupoId },
            clave,
            ctxPre
        );
        if (!alcRes.ok) {
            return { ok: false, estado: alcRes.estado, codigo: alcRes.codigo, error: alcRes.error, rpcNoEnviada: Boolean(alcRes.rpcNoEnviada), claveIdempotencia: clave };
        }

        // Punto B: Lock unificado en el alcance canonico (mismo lock usado por reconciliar, reintentar y descartar!)
        var lockAlcance = alcRes.alcanceCanonico;
        var lockRes = await ejecutarConBloqueo(ctxPre.usuarioId, lockAlcance, ctxPre.env, async function () {
            // Punto E (Check 1): Revalidar entorno y sesion DENTRO del bloqueo antes de firmar/persistir
            var sesPre = await verificarSesionActivaCoincide(ctxPre.usuarioId, ctxPre.env);
            if (!sesPre.ok) {
                return {
                    ok: false,
                    estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                    codigo: 'CAMBIO_SESION_ANTES_ENVIO',
                    rpcNoEnviada: true,
                    error: sesPre.error
                };
            }
            var ctxIn = { usuarioId: ctxPre.usuarioId, env: sesPre.env, sb: sesPre.sb };

            // Leer operaciones pendientes validas y corruptas del contexto actual
            var existentes = await leerOperacionesDeContexto(ctxIn.usuarioId, ctxIn.env);
            if (!existentes.ok) {
                return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'STORAGE_READ_ERROR', error: existentes.error };
            }

            // Punto F (Fail-closed ante registros corruptos): conservar registros, permitir lecturas, bloquear mutaciones del alcance o conservadoramente del contexto!
            if (existentes.corruptas.length > 0) {
                var corruptoBloqueante = existentes.corruptas.find(function (c) {
                    return c.alcanceIndeterminable || (c.alcanceDetectado && c.alcanceDetectado === alcRes.alcanceCanonico);
                });
                if (corruptoBloqueante) {
                    return {
                        ok: false,
                        estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                        codigo: 'REGISTRO_PENDIENTE_CORRUPTO_BLOQUEO',
                        registrosCorruptos: existentes.corruptas.length,
                        error: 'Existe al menos un registro de operacion pendiente corrupto o alterado en almacenamiento local (' + corruptoBloqueante.motivo + '). Mutaciones bloqueadas de forma conservadora (fail-closed); las lecturas siguen permitidas.'
                    };
                }
            }

            // Punto A: Verificar conflictos de alcance canonico (ej. edicion incierta de detalle bloquea cobro/envio de la misma comanda, sin bloquear otras comandas!)
            var bloqueoEntidad = existentes.validas.find(function (op) {
                return operacionesEnConflictoDeAlcance(op, alcRes, clave);
            });
            if (bloqueoEntidad) {
                return {
                    ok: false,
                    estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                    codigo: 'OPERACION_PENDIENTE_EN_ENTIDAD',
                    alcanceCanonico: alcRes.alcanceCanonico,
                    operacionBloqueante: bloqueoEntidad,
                    error: 'Existe una operacion pendiente sin resolver (' + bloqueoEntidad.accion + ', clave ' + bloqueoEntidad.clave_idempotencia + ') dentro del alcance ' + alcRes.alcanceCanonico + '. Reconcilie o reintente antes de iniciar otra mutacion.'
                };
            }

            // Construir registro persistido SIN JWTs ni contraseñas (v1b compatible con v1)
            var ahoraIso = new Date().toISOString();
            var registroBase = {
                version: FORMATO_OP_COMANDA_VERSION,
                entorno_id: ctxIn.env.envId,
                entorno_origen: ctxIn.env.canonicalOrigin,
                entorno_nombre: ctxIn.env.entorno,
                usuario_id: ctxIn.usuarioId,
                dominio: meta.dominio,
                accion: spec.accion,
                rpc: meta.rpc,
                entidad_tipo: meta.entidadTipo,
                entidad_id: spec.entidadId || null,
                alcance_canonico: alcRes.alcanceCanonico,
                comanda_id: alcRes.comandaId || null,
                mesa_id: alcRes.mesaId || null,
                alcance_indeterminado: Boolean(alcRes.alcanceIndeterminado),
                clave_idempotencia: clave,
                payload: payloadExacto,
                critica_financiera: meta.criticaFinanciera,
                firma_local_algoritmo: FIRMA_LOCAL_ALGORITMO,
                firma_local: null,
                creado_en: ahoraIso,
                actualizado_en: ahoraIso,
                estado_operacion: 'pendiente_envio',
                intentos: 1,
                hubo_resultado_incierto: false,
                ultima_clasificacion: null,
                ultimo_error: null,
                metadatos: spec.metadatosLocales ? clonarPuro(spec.metadatosLocales) : null
            };
            registroBase.firma_local = await calcularFirmaLocal(registroBase, FIRMA_LOCAL_ALGORITMO);

            // Persistir y verificar readback ANTES de invocar PostgREST (fail-closed!)
            var pers = await persistirOperacionConReadback(registroBase, ctxIn.usuarioId, ctxIn.env);
            if (!pers.ok) {
                return {
                    ok: false,
                    estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                    codigo: pers.codigo,
                    error: pers.error,
                    claveIdempotencia: clave
                };
            }

            // Punto E (Check 2): Revalidar identidad INMEDIATAMENTE ANTES del envio RPC!
            // Jamas enviar una operacion del usuario A con la sesion del usuario B.
            var sesPreEnvio = await verificarSesionActivaCoincide(ctxIn.usuarioId, ctxIn.env);
            if (!sesPreEnvio.ok) {
                // La RPC nunca salio a red en este primer intento -> limpiar reserva local del usuario original
                eliminarOperacionConReadback(ctxIn.usuarioId, clave, ctxIn.env);
                return {
                    ok: false,
                    estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                    codigo: 'CAMBIO_SESION_ANTES_ENVIO',
                    rpcNoEnviada: true,
                    claveIdempotencia: clave,
                    error: 'Envio cancelado antes de llamar al servidor: ' + sesPreEnvio.error
                };
            }

            // Invocar RPC real vinculando en memoria el token/identidad del propietario verificado
            var raw = await invocarRpcCrudo(sesPreEnvio.sb, meta.rpc, payloadExacto, {
                env: sesPreEnvio.env,
                usuarioIdEsperado: ctxIn.usuarioId,
                accessToken: sesPreEnvio.accessToken,
                requiereIdentidadVinculada: true
            });
            if (raw && (raw.fuente === 'cambio_sesion_pre_rpc' || raw.fuente === 'identidad_no_vinculada')) {
                eliminarOperacionConReadback(ctxIn.usuarioId, clave, ctxIn.env);
                return {
                    ok: false,
                    estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                    codigo: raw.fuente === 'identidad_no_vinculada' ? 'IDENTIDAD_NO_VINCULADA' : 'CAMBIO_SESION_ANTES_ENVIO',
                    rpcNoEnviada: true,
                    claveIdempotencia: clave,
                    error: raw.error
                };
            }
            if (raw && raw.fuente === 'destino_bloqueado') {
                eliminarOperacionConReadback(ctxIn.usuarioId, clave, ctxIn.env);
                return {
                    ok: false,
                    estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                    codigo: 'DESTINO_RPC_BLOQUEADO',
                    rpcNoEnviada: true,
                    claveIdempotencia: clave,
                    error: raw.error
                };
            }

            // Punto E (Check 3): Revalidar identidad inmediatamente al recibir respuesta antes de limpiar/procesar!
            var sesPostEnvio = await verificarSesionActivaCoincide(ctxIn.usuarioId, ctxIn.env);
            if (!sesPostEnvio.ok) {
                // La RPC ya salio a red y la sesion cambio durante el transito -> conservar pendiente en contexto ORIGINAL de A!
                registroBase.actualizado_en = new Date().toISOString();
                registroBase.estado_operacion = 'resultado_incierto';
                registroBase.hubo_resultado_incierto = true;
                registroBase.ultima_clasificacion = ESTADOS_RESULTADO.RESULTADO_INCIERTO;
                registroBase.ultimo_error = 'Cambio de sesion durante transito HTTP: ' + sesPostEnvio.error;
                await persistirOperacionConReadback(registroBase, ctxIn.usuarioId, ctxIn.env);
                return {
                    ok: false,
                    estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                    codigo: 'CAMBIO_SESION_DURANTE_TRANSITO',
                    accion: spec.accion,
                    rpc: meta.rpc,
                    claveIdempotencia: clave,
                    alcanceCanonico: alcRes.alcanceCanonico,
                    esIncierto: true,
                    cambioSesionDuranteTransito: true,
                    pendientePersistida: true,
                    pendienteConservada: true,
                    error: 'La sesion cambio durante el transito de la operacion. El pendiente fue conservado en su contexto original para reconciliacion.'
                };
            }

            var clasif = clasificarRespuestaRpc(meta.rpc, raw, { esReintento: false, huboInciertoPrevio: false });

            // Actualizar o limpiar almacenamiento segun clasificacion estricta
            if (clasif.puedeEliminarOperacion) {
                var delRes = eliminarOperacionConReadback(ctxIn.usuarioId, clave, ctxIn.env);
                var marcarRes = null;
                if (!delRes.ok && clasif.ok) {
                    marcarRes = await marcarConfirmadaPendienteLimpieza(registroBase, ctxIn.usuarioId, ctxIn.env, delRes.error);
                }
                var dobleFallo = Boolean(!delRes.ok && clasif.ok && marcarRes && !marcarRes.ok);
                var estadoLimpiezaLocal = delRes.ok
                    ? 'eliminada'
                    : (clasif.ok
                        ? (dobleFallo ? 'fallo_limpieza_y_persistencia' : 'confirmada_pendiente_limpieza')
                        : 'pendiente_conservada');
                var respFinal = {
                    ok: clasif.ok,
                    estado: clasif.estado,
                    accion: spec.accion,
                    rpc: meta.rpc,
                    claveIdempotencia: clave,
                    alcanceCanonico: alcRes.alcanceCanonico,
                    exitoServidorConfirmado: Boolean(clasif.ok),
                    esIdempotente: Boolean(clasif.esIdempotente),
                    versionPuedeNoSerActual: Boolean(clasif.versionPuedeNoSerActual),
                    requiereRecargaRecomendada: Boolean(clasif.requiereRecargaRecomendada),
                    requiereRecarga: Boolean(clasif.requiereRecarga),
                    requiereNuevaAutorizacion: Boolean(clasif.requiereNuevaAutorizacion),
                    httpStatus: clasif.httpStatus,
                    pgCode: clasif.pgCode,
                    data: clasif.data ? congelarProfundo(clonarPuro(clasif.data)) : null,
                    error: clasif.error || null,
                    pendienteEliminada: delRes.ok,
                    pendientePersistida: !delRes.ok,
                    falloLimpiezaLocal: !delRes.ok,
                    estadoLimpiezaLocal: estadoLimpiezaLocal,
                    estadoPendienteLimpiezaPersistido: Boolean(!delRes.ok && clasif.ok && marcarRes && marcarRes.ok),
                    dobleFalloAlmacenamiento: dobleFallo,
                    codigoLimpiezaLocal: (!delRes.ok && clasif.ok)
                        ? (dobleFallo ? 'DOBLE_FALLO_ALMACENAMIENTO_POST_CONFIRMACION' : 'CONFIRMACION_PENDIENTE_LIMPIEZA_LOCAL')
                        : null,
                    errorLimpiezaLocal: delRes.ok ? null : delRes.error,
                    errorPersistenciaEstadoLimpieza: dobleFallo ? marcarRes.error : null
                };
                if (spec.accion === 'liberar_mesa' && clasif.ok) {
                    respFinal.requiereRecargaEstadoMesas = true;
                    respFinal.advertenciaIdempotenteMesaPuedeEstarOcupada = Boolean(clasif.esIdempotente || (clasif.data && clasif.data.ya_liberada === true));
                }
                return respFinal;
            }

            // Conservar operacion pendiente (resultado incierto, contrato incompatible o conflicto de idempotencia)
            registroBase.actualizado_en = new Date().toISOString();
            registroBase.estado_operacion = clasif.esIncierto ? 'resultado_incierto' : 'pendiente_revision';
            registroBase.hubo_resultado_incierto = Boolean(clasif.esIncierto);
            registroBase.ultima_clasificacion = clasif.estado;
            registroBase.ultimo_error = clasif.error || null;
            await persistirOperacionConReadback(registroBase, ctxIn.usuarioId, ctxIn.env);

            return {
                ok: false,
                estado: clasif.estado,
                accion: spec.accion,
                rpc: meta.rpc,
                claveIdempotencia: clave,
                alcanceCanonico: alcRes.alcanceCanonico,
                esIncierto: Boolean(clasif.esIncierto),
                requiereReconciliacion: Boolean(clasif.esIncierto),
                requiereRecarga: Boolean(clasif.requiereRecarga),
                requiereNuevaAutorizacion: Boolean(clasif.requiereNuevaAutorizacion),
                httpStatus: clasif.httpStatus,
                pgCode: clasif.pgCode,
                data: null,
                error: clasif.error,
                pendientePersistida: true,
                pendienteConservada: true,
                operacionPendiente: congelarProfundo(clonarPuro(registroBase))
            };
        });

        if (!lockRes.adquirido) {
            return {
                ok: false,
                estado: lockRes.estado,
                codigo: lockRes.codigo,
                error: lockRes.error,
                claveIdempotencia: clave
            };
        }
        return lockRes.resultado;
    }

    // -------------------------------------------------------------------------
    // Metodos publicos para mutaciones de mesas, comandas y cocina (19 RPCs)
    // -------------------------------------------------------------------------

    // 4. fn_abrir_comanda
    async function abrirComanda(params) {
        var p = params || {};
        var tipoVal = validarTipoServicio(p.tipoServicio !== undefined ? p.tipoServicio : p.tipo_servicio);
        if (!tipoVal.ok) {
            return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: tipoVal.error };
        }
        var mesaId = null;
        if (tipoVal.valor === 'mesa') {
            var mVal = normalizarUuid(p.mesaId !== undefined ? p.mesaId : p.mesa_id, 'p_mesa_id');
            if (!mVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: mVal.error };
            mesaId = mVal.valor;
        } else {
            var rawMesa = p.mesaId !== undefined ? p.mesaId : p.mesa_id;
            if (rawMesa !== null && rawMesa !== undefined && rawMesa !== '') {
                return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: 'Una comanda para_llevar no debe indicar p_mesa_id.' };
            }
        }
        var refVal = validarReferenciaCliente(p.referenciaCliente !== undefined ? p.referenciaCliente : p.referencia_cliente);
        if (!refVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: refVal.error };

        return await ejecutarMutacionIdempotente({
            accion: 'abrir_comanda',
            entidadId: mesaId,
            lockAlcance: mesaId ? ('mesa:' + mesaId) : null,
            solicitudGrupoId: p.solicitudGrupoId || p.solicitud_grupo_id || null,
            claveIdempotencia: p.claveIdempotencia,
            payload: {
                p_tipo_servicio: tipoVal.valor,
                p_mesa_id: mesaId,
                p_referencia_cliente: refVal.valor
            },
            metadatosLocales: { tipo_servicio: tipoVal.valor, mesa_id: mesaId }
        });
    }

    // 6. fn_comanda_agregar_item
    async function agregarItemComanda(params) {
        var p = params || {};
        var cVal = normalizarUuid(p.comandaId !== undefined ? p.comandaId : p.comanda_id, 'p_comanda_id');
        if (!cVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: cVal.error };
        var prodVal = normalizarUuid(p.productoId !== undefined ? p.productoId : p.producto_id, 'p_producto_id');
        if (!prodVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: prodVal.error };

        var rawVar = p.varianteId !== undefined ? p.varianteId : p.variante_id;
        var varId = null;
        if (rawVar !== null && rawVar !== undefined && rawVar !== '') {
            var vVal = normalizarUuid(rawVar, 'p_variante_id');
            if (!vVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: vVal.error };
            varId = vVal.valor;
        }
        var cantVal = validarCantidad(p.cantidad !== undefined ? p.cantidad : 1);
        if (!cantVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: cantVal.error };
        var obsVal = validarObservaciones(p.observaciones);
        if (!obsVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: obsVal.error };

        return await ejecutarMutacionIdempotente({
            accion: 'agregar_item',
            entidadId: cVal.valor,
            lockAlcance: 'comanda:' + cVal.valor,
            claveIdempotencia: p.claveIdempotencia,
            payload: {
                p_comanda_id: cVal.valor,
                p_producto_id: prodVal.valor,
                p_variante_id: varId,
                p_cantidad: cantVal.valor,
                p_observaciones: obsVal.valor
            },
            metadatosLocales: { comanda_id: cVal.valor, producto_id: prodVal.valor, cantidad: cantVal.valor }
        });
    }

    // 7. fn_comanda_editar_borrador
    async function editarBorrador(params) {
        var p = params || {};
        var dVal = normalizarUuid(p.detalleId !== undefined ? p.detalleId : p.detalle_id, 'p_detalle_id');
        if (!dVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: dVal.error };
        var cantVal = validarCantidad(p.cantidad);
        if (!cantVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: cantVal.error };
        var obsVal = validarObservaciones(p.observaciones);
        if (!obsVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: obsVal.error };
        var verVal = validarVersionSegura(p.versionEsperada !== undefined ? p.versionEsperada : p.version_esperada, 'p_version_esperada');
        if (!verVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: verVal.codigo, error: verVal.error };

        var comandaIdRef = null;
        if (p.comandaId) {
            var cRef = normalizarUuid(p.comandaId, 'comandaId');
            if (cRef.ok) comandaIdRef = cRef.valor;
        }

        return await ejecutarMutacionIdempotente({
            accion: 'editar_borrador',
            entidadId: dVal.valor,
            lockAlcance: comandaIdRef ? ('comanda:' + comandaIdRef) : ('detalle:' + dVal.valor),
            claveIdempotencia: p.claveIdempotencia,
            payload: {
                p_detalle_id: dVal.valor,
                p_cantidad: cantVal.valor,
                p_observaciones: obsVal.valor,
                p_version_esperada: verVal.valor
            },
            metadatosLocales: { detalle_id: dVal.valor, comanda_id: comandaIdRef, version_esperada: verVal.valor }
        });
    }

    // 8. fn_comanda_retirar_borrador
    async function retirarBorrador(params) {
        var p = params || {};
        var dVal = normalizarUuid(p.detalleId !== undefined ? p.detalleId : p.detalle_id, 'p_detalle_id');
        if (!dVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: dVal.error };
        var verVal = validarVersionSegura(p.versionEsperada !== undefined ? p.versionEsperada : p.version_esperada, 'p_version_esperada');
        if (!verVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: verVal.codigo, error: verVal.error };

        var comandaIdRef = null;
        if (p.comandaId) {
            var cRef = normalizarUuid(p.comandaId, 'comandaId');
            if (cRef.ok) comandaIdRef = cRef.valor;
        }

        return await ejecutarMutacionIdempotente({
            accion: 'retirar_borrador',
            entidadId: dVal.valor,
            lockAlcance: comandaIdRef ? ('comanda:' + comandaIdRef) : ('detalle:' + dVal.valor),
            claveIdempotencia: p.claveIdempotencia,
            payload: {
                p_detalle_id: dVal.valor,
                p_version_esperada: verVal.valor
            },
            metadatosLocales: { detalle_id: dVal.valor, comanda_id: comandaIdRef, version_esperada: verVal.valor }
        });
    }

    // 9. fn_comanda_enviar_a_cocina (Seccion 10 — pares exactos ID/version, cero recarga silenciosa)
    async function enviarACocina(params) {
        var p = params || {};
        var snap = p.snapshotAutorizado || null;
        var comandaIdRaw = p.comandaId !== undefined ? p.comandaId : (snap ? snap.comandaId : p.comanda_id);
        var cVal = normalizarUuid(comandaIdRaw, 'p_comanda_id');
        if (!cVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: cVal.error };

        var fuentePares = (snap && snap.tipo === 'snapshot_envio_cocina' && !p.items && !p.detalleIds)
            ? { items: snap.items }
            : {
                items: p.items,
                detalleIds: p.detalleIds !== undefined ? p.detalleIds : p.p_detalle_ids,
                versionesEsperadas: p.versionesEsperadas !== undefined ? p.versionesEsperadas : p.p_versiones_esperadas
            };

        var norm = normalizarParesEnvioCocina(fuentePares, { ordenar: p.ordenarCanonicamente !== false });
        if (!norm.ok) {
            return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: norm.codigo || 'VALIDACION', error: norm.error };
        }

        // Si se paso snapshotAutorizado junto con items explicitos, verificar que TODOS pertenezcan al snapshot!
        if (snap && snap.tipo === 'snapshot_envio_cocina') {
            if (snap.comandaId !== cVal.valor) {
                return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'SNAPSHOT_INCOHERENTE', error: 'El snapshot autorizado corresponde a otra comanda.' };
            }
            var mapaSnap = Object.create(null);
            for (var i = 0; i < snap.items.length; i++) {
                mapaSnap[snap.items[i].detalleId] = snap.items[i].versionEsperada;
            }
            for (var j = 0; j < norm.pares.length; j++) {
                if (mapaSnap[norm.pares[j].id] === undefined) {
                    return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'ITEM_NO_AUTORIZADO', error: 'El item ' + norm.pares[j].id + ' no pertenecia al snapshot autorizado por el operador.' };
                }
                if (mapaSnap[norm.pares[j].id] !== norm.pares[j].version) {
                    return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VERSION_SNAPSHOT_INCOHERENTE', error: 'La version enviada para ' + norm.pares[j].id + ' difiere del snapshot autorizado.' };
                }
            }
        }

        return await ejecutarMutacionIdempotente({
            accion: 'enviar_a_cocina',
            entidadId: cVal.valor,
            lockAlcance: 'comanda:' + cVal.valor,
            claveIdempotencia: p.claveIdempotencia,
            payload: {
                p_comanda_id: cVal.valor,
                p_detalle_ids: norm.detalleIds,
                p_versiones_esperadas: norm.versionesEsperadas
            },
            metadatosLocales: {
                comanda_id: cVal.valor,
                cantidad_items: norm.detalleIds.length
            }
        });
    }

    // 10. fn_comanda_anular_item_enviado
    async function anularItemEnviado(params) {
        var p = params || {};
        var dVal = normalizarUuid(p.detalleId !== undefined ? p.detalleId : p.detalle_id, 'p_detalle_id');
        if (!dVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: dVal.error };
        var motVal = validarMotivo(p.motivo);
        if (!motVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: motVal.error };
        var verVal = validarVersionSegura(p.versionEsperada !== undefined ? p.versionEsperada : p.version_esperada, 'p_version_esperada');
        if (!verVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: verVal.codigo, error: verVal.error };

        var comandaIdRef = null;
        if (p.comandaId) {
            var cRef = normalizarUuid(p.comandaId, 'comandaId');
            if (cRef.ok) comandaIdRef = cRef.valor;
        }

        return await ejecutarMutacionIdempotente({
            accion: 'anular_item_enviado',
            entidadId: dVal.valor,
            lockAlcance: comandaIdRef ? ('comanda:' + comandaIdRef) : ('detalle:' + dVal.valor),
            claveIdempotencia: p.claveIdempotencia,
            payload: {
                p_detalle_id: dVal.valor,
                p_motivo: motVal.valor,
                p_version_esperada: verVal.valor
            },
            metadatosLocales: { detalle_id: dVal.valor, comanda_id: comandaIdRef, version_esperada: verVal.valor }
        });
    }

    // 11. fn_comanda_solicitar_cuenta
    async function solicitarCuenta(params) {
        var p = params || {};
        var cVal = normalizarUuid(p.comandaId !== undefined ? p.comandaId : p.comanda_id, 'p_comanda_id');
        if (!cVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: cVal.error };
        var verVal = validarVersionSegura(p.versionEsperada !== undefined ? p.versionEsperada : p.version_esperada, 'p_version_esperada');
        if (!verVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: verVal.codigo, error: verVal.error };

        return await ejecutarMutacionIdempotente({
            accion: 'solicitar_cuenta',
            entidadId: cVal.valor,
            lockAlcance: 'comanda:' + cVal.valor,
            claveIdempotencia: p.claveIdempotencia,
            payload: {
                p_comanda_id: cVal.valor,
                p_version_esperada: verVal.valor
            },
            metadatosLocales: { comanda_id: cVal.valor, version_esperada: verVal.valor }
        });
    }

    // 12. fn_comanda_reabrir_cuenta
    async function reabrirCuenta(params) {
        var p = params || {};
        var cVal = normalizarUuid(p.comandaId !== undefined ? p.comandaId : p.comanda_id, 'p_comanda_id');
        if (!cVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: cVal.error };
        var verVal = validarVersionSegura(p.versionEsperada !== undefined ? p.versionEsperada : p.version_esperada, 'p_version_esperada');
        if (!verVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: verVal.codigo, error: verVal.error };

        return await ejecutarMutacionIdempotente({
            accion: 'reabrir_cuenta',
            entidadId: cVal.valor,
            lockAlcance: 'comanda:' + cVal.valor,
            claveIdempotencia: p.claveIdempotencia,
            payload: {
                p_comanda_id: cVal.valor,
                p_version_esperada: verVal.valor
            },
            metadatosLocales: { comanda_id: cVal.valor, version_esperada: verVal.valor }
        });
    }

    // 13. fn_comanda_cancelar
    async function cancelarComanda(params) {
        var p = params || {};
        var cVal = normalizarUuid(p.comandaId !== undefined ? p.comandaId : p.comanda_id, 'p_comanda_id');
        if (!cVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: cVal.error };
        var motVal = validarMotivo(p.motivo);
        if (!motVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: motVal.error };
        var verVal = validarVersionSegura(p.versionEsperada !== undefined ? p.versionEsperada : p.version_esperada, 'p_version_esperada');
        if (!verVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: verVal.codigo, error: verVal.error };

        return await ejecutarMutacionIdempotente({
            accion: 'cancelar_comanda',
            entidadId: cVal.valor,
            lockAlcance: 'comanda:' + cVal.valor,
            claveIdempotencia: p.claveIdempotencia,
            payload: {
                p_comanda_id: cVal.valor,
                p_motivo: motVal.valor,
                p_version_esperada: verVal.valor
            },
            metadatosLocales: { comanda_id: cVal.valor, version_esperada: verVal.valor }
        });
    }

    // 14. fn_cerrar_y_cobrar_comanda (Seccion 11 — total, SHA-256 firma, version, sin sobrescrituras silenciosas)
    async function cerrarYCobrarComanda(params) {
        var p = params || {};
        var snap = p.snapshotAutorizado || null;

        var cVal = normalizarUuid(
            p.comandaId !== undefined ? p.comandaId : (snap ? snap.comandaId : p.comanda_id),
            'p_comanda_id'
        );
        if (!cVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: cVal.error };

        var fpVal = validarMetodoPago(p.formaPago !== undefined ? p.formaPago : p.forma_pago);
        if (!fpVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: fpVal.error };

        var totVal = validarImporteCobro(
            p.totalEsperado !== undefined ? p.totalEsperado : (snap ? snap.totalEsperado : p.total_esperado)
        );
        if (!totVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: totVal.error };

        var firmaVal = validarFirmaCuenta(
            p.firmaCuenta !== undefined ? p.firmaCuenta : (snap ? snap.firmaCuenta : p.firma_cuenta)
        );
        if (!firmaVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: firmaVal.error };

        var verVal = validarVersionSegura(
            p.versionEsperada !== undefined ? p.versionEsperada : (snap ? snap.versionEsperada : p.version_esperada),
            'p_version_esperada'
        );
        if (!verVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: verVal.codigo, error: verVal.error };

        var rawConfirmar = p.confirmarCocinaPendiente !== undefined ? p.confirmarCocinaPendiente : p.confirmar_cocina_pendiente;
        if (rawConfirmar !== undefined && typeof rawConfirmar !== 'boolean') {
            return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: 'p_confirmar_cocina_pendiente debe ser booleano.' };
        }
        var confirmarCocina = rawConfirmar === true;

        // Guardas explicitas del snapshot observado (jamás auto-convertir confirmarCocina en true ni sustituir firma/total!)
        if (snap && snap.tipo === 'snapshot_cobro') {
            if (snap.comandaId !== cVal.valor || snap.firmaCuenta !== firmaVal.valor || snap.versionEsperada !== verVal.valor || snap.totalEsperadoCentavos !== totVal.centavos) {
                return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'SNAPSHOT_COBRO_INCOHERENTE', error: 'Los parametros de cobro difieren del snapshot autorizado por el operador.' };
            }
            if (snap.itemsBorrador > 0) {
                return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'BORRADORES_PENDIENTES', error: 'El snapshot indica ' + snap.itemsBorrador + ' item(s) en borrador; envielos a cocina o retirelos antes de cobrar.' };
            }
            if (snap.requiereConfirmacionCocina && !confirmarCocina) {
                return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'CONFIRMACION_COCINA_REQUERIDA', error: 'Existen lotes pendientes en cocina en el snapshot; se requiere confirmacion explicita del operador.' };
            }
        }

        return await ejecutarMutacionIdempotente({
            accion: 'cerrar_y_cobrar_comanda',
            entidadId: cVal.valor,
            lockAlcance: 'comanda:' + cVal.valor,
            claveIdempotencia: p.claveIdempotencia,
            payload: {
                p_comanda_id: cVal.valor,
                p_forma_pago: fpVal.valor,
                p_confirmar_cocina_pendiente: confirmarCocina,
                p_total_esperado: totVal.valor,
                p_firma_cuenta: firmaVal.valor,
                p_version_esperada: verVal.valor
            },
            metadatosLocales: {
                comanda_id: cVal.valor,
                forma_pago: fpVal.valor,
                total_esperado_centavos: totVal.centavos,
                firma_cuenta: firmaVal.valor,
                version_esperada: verVal.valor
            }
        });
    }

    // 15. fn_liberar_mesa (Seccion 19 — exige comandaId exacto, nunca por numero de mesa)
    async function liberarMesa(params) {
        var p = params || {};
        var cVal = normalizarUuid(p.comandaId !== undefined ? p.comandaId : p.comanda_id, 'p_comanda_id');
        if (!cVal.ok) {
            return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: 'Se requiere p_comanda_id UUID exacto de la comanda pagada para liberar la mesa.' };
        }
        var rawMesa = p.mesaId !== undefined ? p.mesaId : p.mesa_id;
        var mesaId = null;
        if (rawMesa !== null && rawMesa !== undefined && rawMesa !== '') {
            var mVal = normalizarUuid(rawMesa, 'p_mesa_id');
            if (!mVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: mVal.error };
            mesaId = mVal.valor;
        }

        return await ejecutarMutacionIdempotente({
            accion: 'liberar_mesa',
            entidadId: cVal.valor,
            lockAlcance: 'comanda:' + cVal.valor,
            claveIdempotencia: p.claveIdempotencia,
            payload: {
                p_comanda_id: cVal.valor,
                p_mesa_id: mesaId
            },
            metadatosLocales: { comanda_id: cVal.valor, mesa_id: mesaId }
        });
    }

    // 17. fn_cocina_actualizar_estado (naturalmente idempotente en PostgreSQL, sin clave de idempotencia)
    async function actualizarEstadoCocina(params) {
        var p = params || {};
        var tipoVal = validarOrigenCocina(p.origenTipo !== undefined ? p.origenTipo : p.origen_tipo);
        if (!tipoVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: tipoVal.error };
        var idVal = normalizarUuid(p.origenId !== undefined ? p.origenId : p.origen_id, 'p_origen_id');
        if (!idVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: idVal.error };
        var estVal = validarEstadoCocinaDestino(p.nuevoEstado !== undefined ? p.nuevoEstado : p.nuevo_estado);
        if (!estVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: estVal.error };

        var ctx = await obtenerContextoUsuario({ validarRemoto: false });
        if (!ctx.ok) return { ok: false, estado: ctx.estado, codigo: ctx.codigo, error: ctx.error };

        var lockRes = await ejecutarConBloqueo(ctx.usuarioId, 'cocina:' + tipoVal.valor + ':' + idVal.valor, ctx.env, async function () {
            var sesPre = await verificarSesionActivaCoincide(ctx.usuarioId, ctx.env);
            if (!sesPre.ok) {
                return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'CAMBIO_SESION_ANTES_ENVIO', rpcNoEnviada: true, error: sesPre.error };
            }
            var payload = {
                p_origen_tipo: tipoVal.valor,
                p_origen_id: idVal.valor,
                p_nuevo_estado: estVal.valor
            };
            var raw = await invocarRpcCrudo(sesPre.sb, 'fn_cocina_actualizar_estado', payload, {
                env: sesPre.env,
                usuarioIdEsperado: ctx.usuarioId,
                accessToken: sesPre.accessToken,
                requiereIdentidadVinculada: true
            });
            if (raw && (raw.fuente === 'cambio_sesion_pre_rpc' || raw.fuente === 'destino_bloqueado' || raw.fuente === 'identidad_no_vinculada')) {
                return {
                    ok: false,
                    estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                    codigo: raw.fuente === 'identidad_no_vinculada' ? 'IDENTIDAD_NO_VINCULADA' : (raw.fuente === 'destino_bloqueado' ? 'DESTINO_RPC_BLOQUEADO' : 'CAMBIO_SESION_ANTES_ENVIO'),
                    rpcNoEnviada: true,
                    error: raw.error
                };
            }
            var sesPost = await verificarSesionActivaCoincide(ctx.usuarioId, ctx.env);
            if (!sesPost.ok) {
                return { ok: false, estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO, codigo: 'CAMBIO_SESION_DURANTE_TRANSITO', error: 'La sesion cambio durante la operacion de cocina.' };
            }
            var clasif = clasificarRespuestaRpc('fn_cocina_actualizar_estado', raw, { esReintento: false, huboInciertoPrevio: false });
            return {
                ok: clasif.ok,
                estado: clasif.estado,
                rpc: 'fn_cocina_actualizar_estado',
                esIdempotente: Boolean(clasif.esIdempotente),
                httpStatus: clasif.httpStatus,
                pgCode: clasif.pgCode,
                data: clasif.data ? congelarProfundo(clonarPuro(clasif.data)) : null,
                error: clasif.error || null
            };
        });
        return lockRes.adquirido ? lockRes.resultado : { ok: false, estado: lockRes.estado, codigo: lockRes.codigo, error: lockRes.error };
    }

    // 18. fn_cocina_marcar_lote_entregado
    async function marcarLoteEntregado(params) {
        var p = params || {};
        var lVal = normalizarUuid(p.loteId !== undefined ? p.loteId : p.lote_id, 'p_lote_id');
        if (!lVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: lVal.error };

        return await ejecutarMutacionIdempotente({
            accion: 'marcar_lote_entregado',
            entidadId: lVal.valor,
            lockAlcance: 'lote:' + lVal.valor,
            claveIdempotencia: p.claveIdempotencia,
            payload: { p_lote_id: lVal.valor },
            metadatosLocales: { lote_id: lVal.valor }
        });
    }

    // 19. fn_cocina_confirmar_aviso_anulacion (no retroactivo: solo IDs exactos visualizados)
    async function confirmarAvisoAnulacionCocina(params) {
        var p = params || {};
        var lVal = normalizarUuid(p.loteId !== undefined ? p.loteId : p.lote_id, 'p_lote_id');
        if (!lVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: lVal.error };

        var confirmarLote = p.confirmarCancelacionLote === true || p.confirmar_cancelacion_lote === true;
        var rawIds = p.detalleIds !== undefined ? p.detalleIds : p.detalle_ids;
        var detalleIds = null;

        if (rawIds !== null && rawIds !== undefined) {
            if (!Array.isArray(rawIds)) {
                return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: 'p_detalle_ids debe ser un arreglo de UUIDs o null.' };
            }
            if (rawIds.length > 0) {
                var vistos = Object.create(null);
                detalleIds = [];
                for (var i = 0; i < rawIds.length; i++) {
                    var u = normalizarUuid(rawIds[i], 'p_detalle_ids[' + i + ']');
                    if (!u.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: u.error };
                    if (!vistos[u.valor]) {
                        vistos[u.valor] = true;
                        detalleIds.push(u.valor);
                    }
                }
                detalleIds.sort();
            }
        }

        if ((!detalleIds || detalleIds.length === 0) && !confirmarLote) {
            return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: 'Debe indicar al menos un detalle_id anulado visualizado o confirmarCancelacionLote=true.' };
        }

        return await ejecutarMutacionIdempotente({
            accion: 'confirmar_aviso_anulacion',
            entidadId: lVal.valor,
            lockAlcance: 'lote:' + lVal.valor,
            claveIdempotencia: p.claveIdempotencia,
            payload: {
                p_lote_id: lVal.valor,
                p_detalle_ids: detalleIds,
                p_confirmar_cancelacion_lote: confirmarLote
            },
            metadatosLocales: { lote_id: lVal.valor, confirmar_cancelacion_lote: confirmarLote }
        });
    }

    // -------------------------------------------------------------------------
    // Administracion de mesas y configuracion (Seccion 18 — sin clave idempotente)
    // -------------------------------------------------------------------------

    // 2. fn_admin_guardar_mesa
    async function guardarMesaAdmin(params) {
        var p = params || {};
        var rawMesaId = p.mesaId !== undefined ? p.mesaId : p.mesa_id;
        var esEdicion = rawMesaId !== null && rawMesaId !== undefined && rawMesaId !== '';
        var mesaId = null;
        var versionEsperada = null;

        if (esEdicion) {
            var mVal = normalizarUuid(rawMesaId, 'p_mesa_id');
            if (!mVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: mVal.error };
            mesaId = mVal.valor;
            var vVal = validarVersionSegura(p.versionEsperada !== undefined ? p.versionEsperada : p.version_esperada, 'p_version_esperada');
            if (!vVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: vVal.codigo, error: vVal.error };
            versionEsperada = vVal.valor;
        }

        var numero = null;
        if (p.numero !== undefined && p.numero !== null) {
            var nVal = validarNumeroMesa(p.numero);
            if (!nVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: nVal.error };
            numero = nVal.valor;
        } else if (!esEdicion) {
            return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: 'Al crear una mesa nueva, p_numero (1..99) es obligatorio.' };
        }

        var nombre = null;
        if (p.nombre !== undefined && p.nombre !== null) {
            var nomVal = validarNombreMesa(p.nombre);
            if (!nomVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: nomVal.error };
            nombre = nomVal.valor;
        }

        var capacidad = 4;
        if (p.capacidad !== undefined && p.capacidad !== null) {
            var capVal = validarCapacidadMesa(p.capacidad);
            if (!capVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: capVal.error };
            capacidad = capVal.valor;
        } else if (esEdicion) {
            capacidad = null;
        }

        var zona = esEdicion ? null : 'Salón';
        if (p.zona !== undefined && p.zona !== null) {
            var zVal = validarZonaMesa(p.zona);
            if (!zVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: zVal.error };
            zona = zVal.valor;
        }

        var orden = null;
        if (p.orden !== undefined && p.orden !== null) {
            var oVal = validarOrdenMesa(p.orden);
            if (!oVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: oVal.error };
            orden = oVal.valor;
        }

        var activa = esEdicion ? null : true;
        if (p.activa !== undefined && p.activa !== null) {
            if (typeof p.activa !== 'boolean') {
                return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: 'p_activa debe ser booleano.' };
            }
            activa = p.activa;
        }

        var ctx = await obtenerContextoUsuario({ validarRemoto: false });
        if (!ctx.ok) return { ok: false, estado: ctx.estado, codigo: ctx.codigo, error: ctx.error };

        var lockScope = esEdicion ? ('admin_mesa:' + mesaId) : ('admin_mesa_crear:' + numero);
        var lockRes = await ejecutarConBloqueo(ctx.usuarioId, lockScope, ctx.env, async function () {
            var sesPre = await verificarSesionActivaCoincide(ctx.usuarioId, ctx.env);
            if (!sesPre.ok) {
                return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'CAMBIO_SESION_ANTES_ENVIO', rpcNoEnviada: true, error: sesPre.error };
            }
            var payload = {
                p_mesa_id: mesaId,
                p_numero: numero,
                p_nombre: nombre,
                p_capacidad: capacidad,
                p_zona: zona,
                p_orden: orden,
                p_activa: activa,
                p_version_esperada: versionEsperada
            };
            var raw = await invocarRpcCrudo(sesPre.sb, 'fn_admin_guardar_mesa', payload, {
                env: sesPre.env,
                usuarioIdEsperado: ctx.usuarioId,
                accessToken: sesPre.accessToken,
                requiereIdentidadVinculada: true
            });
            if (raw && (raw.fuente === 'cambio_sesion_pre_rpc' || raw.fuente === 'destino_bloqueado' || raw.fuente === 'identidad_no_vinculada')) {
                return {
                    ok: false,
                    estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                    codigo: raw.fuente === 'identidad_no_vinculada' ? 'IDENTIDAD_NO_VINCULADA' : (raw.fuente === 'destino_bloqueado' ? 'DESTINO_RPC_BLOQUEADO' : 'CAMBIO_SESION_ANTES_ENVIO'),
                    rpcNoEnviada: true,
                    error: raw.error
                };
            }
            var sesPost = await verificarSesionActivaCoincide(ctx.usuarioId, ctx.env);
            if (!sesPost.ok) {
                return { ok: false, estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO, codigo: 'CAMBIO_SESION_DURANTE_TRANSITO', requiereVerificacionPosterior: true, error: 'La sesion cambio durante el guardado de mesa.' };
            }
            var clasif = clasificarRespuestaRpc('fn_admin_guardar_mesa', raw, { esReintento: false, huboInciertoPrevio: false });
            return {
                ok: clasif.ok,
                estado: clasif.estado,
                rpc: 'fn_admin_guardar_mesa',
                esEdicion: esEdicion,
                esIncierto: Boolean(clasif.esIncierto),
                requiereVerificacionPosterior: Boolean(clasif.esIncierto),
                requiereRecarga: Boolean(clasif.requiereRecarga),
                requiereNuevaAutorizacion: Boolean(clasif.requiereNuevaAutorizacion),
                httpStatus: clasif.httpStatus,
                pgCode: clasif.pgCode,
                data: clasif.data ? congelarProfundo(clonarPuro(clasif.data)) : null,
                error: clasif.error || null
            };
        });

        return lockRes.adquirido ? lockRes.resultado : { ok: false, estado: lockRes.estado, codigo: lockRes.codigo, error: lockRes.error };
    }

    // 3. fn_admin_configurar_modulo_mesas (mutacion — exclusiva admin, con version_fila, sin reintento automatico)
    async function configurarModuloMesasAdmin(params) {
        var p = params || {};
        var valBool = p.bloquearVentaDirectaMesas !== undefined ? p.bloquearVentaDirectaMesas : p.bloquear_venta_directa_mesas;
        if (typeof valBool !== 'boolean') {
            return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: 'bloquearVentaDirectaMesas debe ser booleano (use consultarConfiguracionModuloMesas para solo lectura).' };
        }
        var verVal = validarVersionSegura(p.versionEsperada !== undefined ? p.versionEsperada : p.version_esperada, 'p_version_esperada');
        if (!verVal.ok) return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: verVal.codigo, error: verVal.error };

        var ctx = await obtenerContextoUsuario({ validarRemoto: false });
        if (!ctx.ok) return { ok: false, estado: ctx.estado, codigo: ctx.codigo, error: ctx.error };

        var lockRes = await ejecutarConBloqueo(ctx.usuarioId, 'admin_config_modulo_mesas', ctx.env, async function () {
            var sesPre = await verificarSesionActivaCoincide(ctx.usuarioId, ctx.env);
            if (!sesPre.ok) {
                return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'CAMBIO_SESION_ANTES_ENVIO', rpcNoEnviada: true, error: sesPre.error };
            }
            var payload = {
                p_bloquear_venta_directa_mesas: valBool,
                p_version_esperada: verVal.valor
            };
            var raw = await invocarRpcCrudo(sesPre.sb, 'fn_admin_configurar_modulo_mesas', payload, {
                env: sesPre.env,
                usuarioIdEsperado: ctx.usuarioId,
                accessToken: sesPre.accessToken,
                requiereIdentidadVinculada: true
            });
            if (raw && (raw.fuente === 'cambio_sesion_pre_rpc' || raw.fuente === 'destino_bloqueado' || raw.fuente === 'identidad_no_vinculada')) {
                return {
                    ok: false,
                    estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                    codigo: raw.fuente === 'identidad_no_vinculada' ? 'IDENTIDAD_NO_VINCULADA' : (raw.fuente === 'destino_bloqueado' ? 'DESTINO_RPC_BLOQUEADO' : 'CAMBIO_SESION_ANTES_ENVIO'),
                    rpcNoEnviada: true,
                    error: raw.error
                };
            }
            var sesPost = await verificarSesionActivaCoincide(ctx.usuarioId, ctx.env);
            if (!sesPost.ok) {
                return { ok: false, estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO, codigo: 'CAMBIO_SESION_DURANTE_TRANSITO', requiereVerificacionPosterior: true, error: 'La sesion cambio durante la configuracion del modulo.' };
            }
            var clasif = clasificarRespuestaRpc('fn_admin_configurar_modulo_mesas', raw, { esReintento: false, huboInciertoPrevio: false });
            return {
                ok: clasif.ok,
                estado: clasif.estado,
                rpc: 'fn_admin_configurar_modulo_mesas',
                esIncierto: Boolean(clasif.esIncierto),
                requiereVerificacionPosterior: Boolean(clasif.esIncierto),
                requiereRecarga: Boolean(clasif.requiereRecarga),
                requiereNuevaAutorizacion: Boolean(clasif.requiereNuevaAutorizacion),
                httpStatus: clasif.httpStatus,
                pgCode: clasif.pgCode,
                data: clasif.data ? congelarProfundo(clonarPuro(clasif.data)) : null,
                error: clasif.error || null
            };
        });

        return lockRes.adquirido ? lockRes.resultado : { ok: false, estado: lockRes.estado, codigo: lockRes.codigo, error: lockRes.error };
    }

    // Verificacion post-incertidumbre para administracion de mesas (consulta antes de reintentar creacion/edicion)
    async function verificarEstadoMesaTrasIncertidumbre(criterio) {
        var c = criterio || {};
        var ctx = await obtenerContextoUsuario({ validarRemoto: false });
        if (!ctx.ok) return { ok: false, estado: ctx.estado, error: ctx.error, mesa: null };
        try {
            var q = ctx.sb.from('mesas').select('id, numero, codigo, nombre, capacidad, zona, orden, activa, version_fila, actualizado_en');
            if (c.mesaId && esUuidValido(c.mesaId)) {
                q = q.eq('id', c.mesaId.trim().toLowerCase());
            } else if (c.numero !== undefined && validarNumeroMesa(c.numero).ok) {
                q = q.eq('numero', validarNumeroMesa(c.numero).valor);
            } else {
                return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, error: 'Indique mesaId UUID o numero de mesa (1..99) para verificar.', mesa: null };
            }
            var res = await q;
            if (res.error) {
                return { ok: false, estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO, error: res.error.message, mesa: null };
            }
            var filas = Array.isArray(res.data) ? res.data : [];
            return {
                ok: true,
                estado: ESTADOS_RESULTADO.EXITO_CONFIRMADO,
                encontrada: filas.length === 1,
                mesa: filas.length === 1 ? congelarProfundo(clonarPuro(filas[0])) : null,
                notaAuditoria: 'Un registro coincidente muestra el estado observado actual; no demuestra por si solo que sesion ejecuto el cambio.'
            };
        } catch (err) {
            return { ok: false, estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO, error: 'Error de red al verificar estado de mesa.', mesa: null };
        }
    }

    async function verificarConfiguracionTrasIncertidumbre() {
        var r = await consultarConfiguracionModuloMesas();
        if (!r.ok) return r;
        return Object.assign({}, r, {
            notaAuditoria: 'Muestra el valor y version_fila actuales de configuracion_operativa; coincidencia de valor no prueba inequivocamente autoria sin revisar actualizado_por y actualizado_en.'
        });
    }

    // -------------------------------------------------------------------------
    // Gestion de operaciones pendientes, reconciliacion (solo lectura) y reintento explicito
    // -------------------------------------------------------------------------
    async function listarOperacionesPendientes() {
        var ctx = await obtenerContextoUsuario({ validarRemoto: false });
        if (!ctx.ok) {
            return { ok: false, estado: ctx.estado, error: ctx.error, operaciones: [], corruptas: [] };
        }
        var res = await leerOperacionesDeContexto(ctx.usuarioId, ctx.env);
        if (!res.ok) {
            return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, error: res.error, operaciones: [], corruptas: [] };
        }
        return {
            ok: true,
            entornoId: ctx.env.envId,
            usuarioId: ctx.usuarioId,
            operaciones: res.validas,
            corruptas: res.corruptas
        };
    }

    async function obtenerOperacionPendiente(claveIdempotencia) {
        var kVal = validarClaveIdempotencia(claveIdempotencia);
        if (!kVal.ok) {
            return { ok: false, encontrada: false, error: kVal.error, operacion: null };
        }
        var ctx = await obtenerContextoUsuario({ validarRemoto: false });
        if (!ctx.ok) {
            return { ok: false, encontrada: false, error: ctx.error, operacion: null };
        }
        var storage = obtenerStorageLocal();
        if (!storage) return { ok: false, encontrada: false, error: 'localStorage no disponible.', operacion: null };
        var key = construirClaveStorage(ctx.usuarioId, kVal.valor, ctx.env);
        var raw = storage.getItem(key);
        if (raw === null) return { ok: true, encontrada: false, operacion: null };
        try {
            var parsed = JSON.parse(raw);
            var val = await validarRegistroPersistido(parsed, ctx.usuarioId, ctx.env);
            if (!val.ok) {
                return { ok: false, encontrada: true, corrupta: true, motivo: val.motivo, error: val.error, operacion: null };
            }
            return { ok: true, encontrada: true, operacion: congelarProfundo(clonarPuro(val.registro)) };
        } catch (_) {
            return { ok: false, encontrada: true, corrupta: true, error: 'Registro corrupto (JSON invalido).', operacion: null };
        }
    }

    // Pre-lectura de solo lectura para obtener el alcance canonico de bloqueo ANTES de adquirir Web Lock (Punto B)
    // Garantiza que ejecucion inicial, reconciliacion, reintento y descarte compitan por el MISMO lock exclusivo, sin locks anidados.
    async function preResolverLockAlcanceParaClave(usuarioId, clave, env) {
        var fallback = 'op:' + clave;
        var storage = obtenerStorageLocal();
        if (!storage) return fallback;
        var key = construirClaveStorage(usuarioId, clave, env);
        if (!key) return fallback;
        try {
            var raw = storage.getItem(key);
            if (raw === null) return fallback;
            var parsed = JSON.parse(raw);
            var val = await validarRegistroPersistido(parsed, usuarioId, env);
            if (!val.ok) return fallback;
            var der = derivarAlcanceCanonicoDeRegistro(val.registro);
            if (der && der.alcanceCanonico) return der.alcanceCanonico;
        } catch (_) {}
        return fallback;
    }

    function rechazoLockAlcanceInconsistente(op, lockAlcance, lockInner) {
        return {
            ok: false,
            resuelta: false,
            estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
            codigo: 'LOCK_ALCANCE_INCONSISTENTE',
            rpcNoEnviada: true,
            pendienteConservada: true,
            claveIdempotencia: op && op.clave_idempotencia ? op.clave_idempotencia : null,
            error: 'El alcance validado (' + lockInner + ') no coincide con el lock adquirido (' + lockAlcance + '); pendiente conservado. Utilice reintento explicito.'
        };
    }

    // Reconciliacion de SOLO LECTURA (Seccion 16 + Fase 5B Puntos B, C, E, G)
    // - Jamas ejecuta INSERT/UPDATE/DELETE directos.
    // - Usa el MISMO Web Lock canonico que la ejecucion inicial, reintento y descarte.
    // - Verifica firma_payload segun la canonicalizacion real de PostgreSQL (jsonb::TEXT + MD5), sin asumir equivalencia con JSON.stringify.
    // - Si firma_payload no coincide o no puede verificarse con certeza, conserva el pendiente y exige reintento explicito.
    // - Para cobros, cruza ventas + detalle_ventas (cada linea en centavos) + comandas + firma_payload.
    // - Para cocina (sin SELECT RLS en comanda_operaciones_idempotentes), informa limite real y sugiere reintento explicito seguro.
    async function reconciliarOperacionPendiente(claveIdempotencia) {
        var kVal = validarClaveIdempotencia(claveIdempotencia);
        if (!kVal.ok) {
            return { ok: false, resuelta: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, error: kVal.error };
        }
        var ctx = await obtenerContextoUsuario({ validarRemoto: false, cargarPerfil: true });
        if (!ctx.ok) {
            return { ok: false, resuelta: false, estado: ctx.estado, error: ctx.error };
        }

        var lockAlcance = await preResolverLockAlcanceParaClave(ctx.usuarioId, kVal.valor, ctx.env);
        var lockRes = await ejecutarConBloqueo(ctx.usuarioId, lockAlcance, ctx.env, async function () {
            var sesPre = await verificarSesionActivaCoincide(ctx.usuarioId, ctx.env);
            if (!sesPre.ok) {
                return { ok: false, resuelta: false, estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO, codigo: 'CAMBIO_SESION_ANTES_RECONCILIAR', pendienteConservada: true, error: sesPre.error };
            }

            var storage = obtenerStorageLocal();
            if (!storage) {
                return { ok: false, resuelta: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, error: 'localStorage inaccesible.' };
            }
            var storageKey = construirClaveStorage(ctx.usuarioId, kVal.valor, ctx.env);
            var raw = storage.getItem(storageKey);
            if (raw === null) {
                return { ok: true, resuelta: false, encontradaEnLocal: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, error: 'No existe operacion pendiente local con esa clave para el usuario y entorno actuales.' };
            }
            var op;
            try {
                var parsed = JSON.parse(raw);
                var val = await validarRegistroPersistido(parsed, ctx.usuarioId, ctx.env);
                if (!val.ok) {
                    return { ok: false, resuelta: false, corrupta: true, estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO, error: val.error };
                }
                op = val.registro;
            } catch (_) {
                return { ok: false, resuelta: false, corrupta: true, estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO, error: 'Operacion local corrupta.' };
            }

            var derLock = derivarAlcanceCanonicoDeRegistro(op);
            if (!derLock.alcanceCanonico || derLock.alcanceCanonico !== lockAlcance) {
                return rechazoLockAlcanceInconsistente(op, lockAlcance, derLock.alcanceCanonico || 'indeterminado');
            }

            // Verificar si el rol es cocina (RLS de comanda_operaciones_idempotentes no otorga SELECT a cocina)
            var rolActual = ctx.perfil ? ctx.perfil.rol : null;
            if (rolActual === 'cocina') {
                return {
                    ok: false,
                    resuelta: false,
                    estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                    reconciliacionLimitadaPorRlsCocina: true,
                    puedeReintentarExplicitamente: true,
                    pendienteConservada: true,
                    claveIdempotencia: op.clave_idempotencia,
                    error: 'El rol cocina no posee permiso SELECT sobre comanda_operaciones_idempotentes por RLS. Utilice reintentarOperacionPendiente(clave) para recuperacion idempotente segura en PostgreSQL.'
                };
            }

            // 1. Consulta de solo lectura en public.comanda_operaciones_idempotentes (INCLUYENDO firma_payload!)
            var opRows;
            try {
                var qOp = await ctx.sb
                    .from('comanda_operaciones_idempotentes')
                    .select('clave_idempotencia, usuario_id, accion, entidad_tipo, solicitud_objetivo_id, entidad_id, firma_payload, estado_operacion, respuesta_json, creado_en')
                    .eq('clave_idempotencia', op.clave_idempotencia);
                if (qOp.error) {
                    return {
                        ok: false,
                        resuelta: false,
                        estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                        error: 'Error al consultar comanda_operaciones_idempotentes: ' + String(qOp.error.message || 'error de red'),
                        pendienteConservada: true
                    };
                }
                opRows = Array.isArray(qOp.data) ? qOp.data : [];
            } catch (err) {
                return {
                    ok: false,
                    resuelta: false,
                    estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                    error: 'Error de transporte durante la reconciliacion de solo lectura.',
                    pendienteConservada: true
                };
            }

            // Punto E: Verificar que la sesion no cambio durante la consulta de reconciliacion
            var sesPostQ = await verificarSesionActivaCoincide(ctx.usuarioId, ctx.env);
            if (!sesPostQ.ok) {
                return {
                    ok: false,
                    resuelta: false,
                    estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                    codigo: 'CAMBIO_SESION_DURANTE_RECONCILIACION',
                    pendienteConservada: true,
                    error: 'La sesion cambio durante la reconciliacion; pendiente conservado en su contexto original.'
                };
            }

            // Sin filas encontradas -> NO afirmar que nunca se ejecuto! Conservar pendiente y sugerir reintento explicito.
            if (opRows.length === 0) {
                return {
                    ok: true,
                    resuelta: false,
                    evidenciaEncontrada: false,
                    estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                    puedeReintentarExplicitamente: true,
                    pendienteConservada: true,
                    claveIdempotencia: op.clave_idempotencia,
                    notaAuditoria: 'No se encontro fila visible en comanda_operaciones_idempotentes. Esto NO demuestra automaticamente que la operacion nunca se ejecuto; conserve el registro y utilice reintento explicito con la misma clave.'
                };
            }

            var row = opRows[0];
            if (
                String(row.usuario_id || '').toLowerCase() !== ctx.usuarioId ||
                row.accion !== op.accion ||
                row.entidad_tipo !== op.entidad_tipo ||
                row.estado_operacion !== 'completada' ||
                !row.respuesta_json ||
                row.respuesta_json.exito !== true
            ) {
                return {
                    ok: false,
                    resuelta: false,
                    estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                    codigo: 'IDENTIDAD_OPERACION_NO_COINCIDE',
                    pendienteConservada: true,
                    requiereReintentoExplicito: true,
                    error: 'La fila encontrada en comanda_operaciones_idempotentes no coincide con usuario/accion/estado completada; operacion conservada para revision.'
                };
            }

            // Punto C: Verificar firma_payload segun canonicalizacion real de PostgreSQL (jsonb::TEXT + MD5)
            // Jamas asumir equivalencia con JSON.stringify; si no coincide o no es verificable, conservar pendiente y exigir reintento explicito!
            var firmaRow = typeof row.firma_payload === 'string' ? row.firma_payload.trim().toLowerCase() : '';
            if (!MD5_HEX_REGEX.test(firmaRow)) {
                return {
                    ok: false,
                    resuelta: false,
                    estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                    codigo: 'FIRMA_PAYLOAD_AUSENTE_O_INVALIDA',
                    firmaPayloadVerificada: false,
                    requiereReintentoExplicito: true,
                    pendienteConservada: true,
                    error: 'La fila en comanda_operaciones_idempotentes no contiene firma_payload MD5 valida; conserve el pendiente y ejecute reintento explicito.'
                };
            }

            var firmaPg = calcularFirmaPayloadPostgres(op);
            if (!firmaPg.ok) {
                return {
                    ok: false,
                    resuelta: false,
                    estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                    codigo: 'FIRMA_PAYLOAD_NO_VERIFICABLE',
                    firmaPayloadVerificada: false,
                    requiereReintentoExplicito: true,
                    pendienteConservada: true,
                    error: 'No se pudo verificar firma_payload con certeza absoluta en cliente (' + firmaPg.motivo + '). Conserve el pendiente y ejecute reintento explicito con la misma clave y payload.'
                };
            }

            // Verificar correspondencia estricta de solicitud_objetivo_id (incluyendo NULL exacto para para_llevar)
            var objetivoRow = row.solicitud_objetivo_id ? String(row.solicitud_objetivo_id).trim().toLowerCase() : null;
            if (objetivoRow !== firmaPg.objetivoEsperado) {
                return {
                    ok: false,
                    resuelta: false,
                    estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                    codigo: 'OBJETIVO_NO_COINCIDE',
                    firmaPayloadVerificada: false,
                    requiereReintentoExplicito: true,
                    pendienteConservada: true,
                    error: 'El solicitud_objetivo_id en BD no coincide con la operacion pendiente local.'
                };
            }

            if (firmaRow !== firmaPg.firmaEsperada) {
                return {
                    ok: false,
                    resuelta: false,
                    estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                    codigo: 'FIRMA_PAYLOAD_NO_COINCIDE',
                    firmaPayloadVerificada: false,
                    requiereReintentoExplicito: true,
                    pendienteConservada: true,
                    error: 'firma_payload en BD difiere del payload local canonico (posible reutilizacion de clave con payload incompatible). Pendiente conservado; ejecute reintento explicito para validacion autoritativa en PostgreSQL.'
                };
            }

            // 2. Verificacion financiera cruzada OBLIGATORIA para cerrar_y_cobrar_comanda
            var evidenciaFinanciera = null;
            if (op.accion === 'cerrar_y_cobrar_comanda') {
                var ventaId = row.respuesta_json.venta_id;
                if (!esUuidValido(ventaId)) {
                    return {
                        ok: false,
                        resuelta: false,
                        estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                        pendienteConservada: true,
                        error: 'La respuesta idempotente del cobro no contiene venta_id UUID valido.'
                    };
                }
                try {
                    var qVenta = await ctx.sb
                        .from('ventas')
                        .select('id, comanda_origen, total, forma_pago, clave_idempotencia, firma_operacion, registrado_por, detalle_ventas(id, cantidad, precio_unitario, subtotal)')
                        .eq('id', ventaId);
                    var qCom = await ctx.sb
                        .from('comandas')
                        .select('id, estado, estado_pago, forma_pago, total_final, mesa_liberada_en, version_fila')
                        .eq('id', op.payload.p_comanda_id);

                    if (qVenta.error || qCom.error) {
                        return {
                            ok: false,
                            resuelta: false,
                            estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                            pendienteConservada: true,
                            error: 'Error al verificar ventas/comandas durante la reconciliacion financiera.'
                        };
                    }
                    var vRows = Array.isArray(qVenta.data) ? qVenta.data : [];
                    var cRows = Array.isArray(qCom.data) ? qCom.data : [];
                    if (vRows.length !== 1 || cRows.length !== 1) {
                        return {
                            ok: false,
                            resuelta: false,
                            estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                            pendienteConservada: true,
                            error: 'Evidencia incompleta en ventas o comandas para confirmar el cobro; operacion conservada.'
                        };
                    }
                    var vRow = vRows[0];
                    var cRow = cRows[0];
                    var totVentaCent = parsearMontoACentavos(vRow.total);
                    var totEspCent = parsearMontoACentavos(op.payload.p_total_esperado);
                    var totComCent = parsearMontoACentavos(cRow.total_final);
                    var detalles = Array.isArray(vRow.detalle_ventas) ? vRow.detalle_ventas : [];
                    var sumaDetCent = 0;
                    var detallesValidos = detalles.length > 0;
                    for (var dIdx = 0; dIdx < detalles.length; dIdx++) {
                        var det = detalles[dIdx];
                        var sc = parsearMontoACentavos(det.subtotal);
                        var pu = parsearMontoACentavos(det.precio_unitario);
                        var cant = Number(det.cantidad);
                        if (sc === null || sc < 0 || pu === null || pu < 0 || !Number.isInteger(cant) || cant < 1 || sc !== pu * cant) {
                            detallesValidos = false;
                            break;
                        }
                        sumaDetCent += sc;
                    }

                    var coincideVenta =
                        String(vRow.comanda_origen || '').toLowerCase() === String(op.payload.p_comanda_id).toLowerCase() &&
                        String(vRow.clave_idempotencia || '') === op.clave_idempotencia &&
                        String(vRow.registrado_por || '').toLowerCase() === ctx.usuarioId &&
                        String(vRow.forma_pago || '').toLowerCase() === String(op.payload.p_forma_pago).toLowerCase() &&
                        String(cRow.forma_pago || '').toLowerCase() === String(op.payload.p_forma_pago).toLowerCase() &&
                        totVentaCent !== null &&
                        totVentaCent === totEspCent &&
                        totVentaCent === totComCent &&
                        detallesValidos &&
                        sumaDetCent === totVentaCent &&
                        cRow.estado === 'pagada' &&
                        cRow.estado_pago === 'pagado';

                    if (!coincideVenta) {
                        return {
                            ok: false,
                            resuelta: false,
                            estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                            pendienteConservada: true,
                            error: 'Los registros financieros en ventas/detalle_ventas/comandas no coinciden plenamente con el cobro pendiente; conservado para revision.'
                        };
                    }

                    evidenciaFinanciera = congelarProfundo({
                        venta_id: vRow.id,
                        comanda_origen: vRow.comanda_origen,
                        total_centavos: totVentaCent,
                        forma_pago: vRow.forma_pago,
                        detalles_count: detalles.length,
                        estado_comanda: cRow.estado,
                        estado_pago: cRow.estado_pago,
                        mesa_liberada: Boolean(cRow.mesa_liberada_en),
                        firma_payload_verificada: true
                    });
                } catch (err) {
                    return {
                        ok: false,
                        resuelta: false,
                        estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                        pendienteConservada: true,
                        error: 'Error de transporte al cruzar evidencia financiera en ventas/comandas.'
                    };
                }
            }

            // Revalidar sesion justo antes de limpiar localStorage
            var sesPreLim = await verificarSesionActivaCoincide(ctx.usuarioId, ctx.env);
            if (!sesPreLim.ok) {
                return {
                    ok: false,
                    resuelta: false,
                    estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                    codigo: 'CAMBIO_SESION_DURANTE_RECONCILIACION',
                    pendienteConservada: true,
                    error: 'La sesion cambio antes de completar la limpieza local; pendiente conservado en su contexto original.'
                };
            }

            // Reconciliacion confirmada con evidencia suficiente -> limpiar registro pendiente con readback
            var delRes = eliminarOperacionConReadback(ctx.usuarioId, op.clave_idempotencia, ctx.env);
            var marcarRec = null;
            if (!delRes.ok) {
                marcarRec = await marcarConfirmadaPendienteLimpieza(op, ctx.usuarioId, ctx.env, delRes.error);
            }
            var dobleFalloRec = Boolean(!delRes.ok && marcarRec && !marcarRec.ok);
            var respuestaConfirmada = Object.assign({}, clonarPuro(row.respuesta_json), { idempotente: true });

            return {
                ok: true,
                resuelta: true,
                evidenciaEncontrada: true,
                exitoServidorConfirmado: true,
                firmaPayloadVerificada: true,
                estado: ESTADOS_RESULTADO.EXITO_IDEMPOTENTE,
                accion: op.accion,
                rpc: op.rpc,
                claveIdempotencia: op.clave_idempotencia,
                data: congelarProfundo(respuestaConfirmada),
                evidenciaFinanciera: evidenciaFinanciera,
                versionPuedeNoSerActual: true,
                requiereRecargaRecomendada: true,
                pendienteEliminada: delRes.ok,
                pendientePersistida: !delRes.ok,
                falloLimpiezaLocal: !delRes.ok,
                estadoLimpiezaLocal: delRes.ok
                    ? 'eliminada'
                    : (dobleFalloRec ? 'fallo_limpieza_y_persistencia' : 'confirmada_pendiente_limpieza'),
                estadoPendienteLimpiezaPersistido: Boolean(!delRes.ok && marcarRec && marcarRec.ok),
                dobleFalloAlmacenamiento: dobleFalloRec,
                codigoLimpiezaLocal: !delRes.ok
                    ? (dobleFalloRec ? 'DOBLE_FALLO_ALMACENAMIENTO_POST_CONFIRMACION' : 'CONFIRMACION_PENDIENTE_LIMPIEZA_LOCAL')
                    : null,
                errorLimpiezaLocal: delRes.ok ? null : delRes.error,
                errorPersistenciaEstadoLimpieza: dobleFalloRec ? marcarRec.error : null,
                advertenciaIdempotenteMesaPuedeEstarOcupada: op.accion === 'liberar_mesa'
            };
        });

        return lockRes.adquirido ? lockRes.resultado : { ok: false, resuelta: false, estado: lockRes.estado, codigo: lockRes.codigo, error: lockRes.error };
    }

    // Reintento EXPLICITO (Seccion 17 + Fase 5B Puntos B, E, G)
    // - Usa el MISMO Web Lock canonico que la ejecucion inicial y reconciliacion.
    // - Verifica readback ANTES de reenviar; si falla persistencia, NO envia RPC.
    // - Revalida sesion ANTES y DESPUES del envio RPC.
    // - Preserva exactamente clave, payload, versiones, firma, total y confirmaciones.
    async function reintentarOperacionPendiente(claveIdempotencia) {
        var kVal = validarClaveIdempotencia(claveIdempotencia);
        if (!kVal.ok) {
            return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'VALIDACION', error: kVal.error };
        }
        var ctx = await obtenerContextoUsuario({ validarRemoto: false });
        if (!ctx.ok) {
            return { ok: false, estado: ctx.estado, codigo: ctx.codigo, error: ctx.error };
        }

        var lockAlcance = await preResolverLockAlcanceParaClave(ctx.usuarioId, kVal.valor, ctx.env);
        var lockRes = await ejecutarConBloqueo(ctx.usuarioId, lockAlcance, ctx.env, async function () {
            var sesPre = await verificarSesionActivaCoincide(ctx.usuarioId, ctx.env);
            if (!sesPre.ok) {
                return { ok: false, estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO, codigo: 'CAMBIO_SESION_ANTES_ENVIO', rpcNoEnviada: true, pendienteConservada: true, error: sesPre.error };
            }

            var storage = obtenerStorageLocal();
            if (!storage) {
                return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, error: 'localStorage no disponible.' };
            }
            var storageKey = construirClaveStorage(ctx.usuarioId, kVal.valor, ctx.env);
            var raw = storage.getItem(storageKey);
            if (raw === null) {
                return { ok: false, estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO, codigo: 'OPERACION_NO_ENCONTRADA', error: 'No existe operacion pendiente para este usuario y entorno con esa clave.' };
            }

            var op;
            try {
                var parsed = JSON.parse(raw);
                var val = await validarRegistroPersistido(parsed, ctx.usuarioId, ctx.env);
                if (!val.ok) {
                    return { ok: false, estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO, codigo: 'INTEGRIDAD_FALLIDA', error: val.error };
                }
                op = val.registro;
            } catch (_) {
                return { ok: false, estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO, codigo: 'REGISTRO_CORRUPTO', error: 'Registro pendiente corrupto en localStorage.' };
            }

            var derLockRetry = derivarAlcanceCanonicoDeRegistro(op);
            if (!derLockRetry.alcanceCanonico || derLockRetry.alcanceCanonico !== lockAlcance) {
                return rechazoLockAlcanceInconsistente(op, lockAlcance, derLockRetry.alcanceCanonico || 'indeterminado');
            }
            if (op.usuario_id !== ctx.usuarioId) {
                return {
                    ok: false,
                    estado: ESTADOS_RESULTADO.RECHAZO_NEGOCIO,
                    codigo: 'SESION_NO_ES_PROPIETARIO',
                    rpcNoEnviada: true,
                    pendienteConservada: true,
                    error: 'La sesion activa no es el propietario de la operacion pendiente; RPC no enviada.'
                };
            }

            // Punto G: Verificar persistencia con readback ANTES de reenviar el RPC (fail-closed!)
            op.intentos = Number(op.intentos || 1) + 1;
            op.actualizado_en = new Date().toISOString();
            var persRetry = await persistirOperacionConReadback(op, ctx.usuarioId, ctx.env);
            if (!persRetry.ok) {
                return {
                    ok: false,
                    estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                    codigo: persRetry.codigo,
                    error: 'Reintento cancelado antes de llamar al servidor: ' + persRetry.error,
                    rpcNoEnviada: true,
                    pendienteConservada: true
                };
            }

            // Punto E: Revalidar sesion INMEDIATAMENTE ANTES del envio RPC!
            var sesPreEnv = await verificarSesionActivaCoincide(ctx.usuarioId, ctx.env);
            if (!sesPreEnv.ok) {
                return {
                    ok: false,
                    estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                    codigo: 'CAMBIO_SESION_ANTES_ENVIO',
                    rpcNoEnviada: true,
                    pendienteConservada: true,
                    error: 'Reintento cancelado antes del envio: ' + sesPreEnv.error
                };
            }

            // Reenviar EXACTAMENTE el mismo RPC y payload persistido, vinculando el token/identidad del propietario
            var rawResp = await invocarRpcCrudo(sesPreEnv.sb, op.rpc, op.payload, {
                env: sesPreEnv.env,
                usuarioIdEsperado: ctx.usuarioId,
                accessToken: sesPreEnv.accessToken,
                requiereIdentidadVinculada: true
            });
            if (rawResp && (rawResp.fuente === 'cambio_sesion_pre_rpc' || rawResp.fuente === 'destino_bloqueado' || rawResp.fuente === 'identidad_no_vinculada')) {
                return {
                    ok: false,
                    estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                    codigo: rawResp.fuente === 'cambio_sesion_pre_rpc'
                        ? 'CAMBIO_SESION_ANTES_ENVIO'
                        : (rawResp.fuente === 'identidad_no_vinculada' ? 'IDENTIDAD_NO_VINCULADA' : 'DESTINO_RPC_BLOQUEADO'),
                    rpcNoEnviada: true,
                    pendienteConservada: true,
                    error: rawResp.error
                };
            }

            // Punto E: Revalidar sesion al recibir respuesta antes de limpiar/procesar!
            var sesPostEnv = await verificarSesionActivaCoincide(ctx.usuarioId, ctx.env);
            if (!sesPostEnv.ok) {
                op.actualizado_en = new Date().toISOString();
                op.estado_operacion = 'resultado_incierto';
                op.hubo_resultado_incierto = true;
                op.ultima_clasificacion = ESTADOS_RESULTADO.RESULTADO_INCIERTO;
                op.ultimo_error = 'Cambio de sesion durante transito de reintento: ' + sesPostEnv.error;
                await persistirOperacionConReadback(op, ctx.usuarioId, ctx.env);
                return {
                    ok: false,
                    estado: ESTADOS_RESULTADO.RESULTADO_INCIERTO,
                    codigo: 'CAMBIO_SESION_DURANTE_TRANSITO',
                    cambioSesionDuranteTransito: true,
                    pendienteConservada: true,
                    error: 'La sesion cambio durante el transito del reintento; pendiente conservado en su contexto original.'
                };
            }

            var clasif = clasificarRespuestaRpc(op.rpc, rawResp, {
                esReintento: true,
                huboInciertoPrevio: Boolean(op.hubo_resultado_incierto)
            });

            if (clasif.ok) {
                var delRes = eliminarOperacionConReadback(ctx.usuarioId, op.clave_idempotencia, ctx.env);
                var marcarRetry = null;
                if (!delRes.ok) {
                    marcarRetry = await marcarConfirmadaPendienteLimpieza(op, ctx.usuarioId, ctx.env, delRes.error);
                }
                var dobleFalloR = Boolean(!delRes.ok && marcarRetry && !marcarRetry.ok);
                var ejecutadoPrimeraVez = !clasif.esIdempotente;
                var salida = {
                    ok: true,
                    exitoServidorConfirmado: true,
                    estado: clasif.estado,
                    accion: op.accion,
                    rpc: op.rpc,
                    claveIdempotencia: op.clave_idempotencia,
                    esIdempotente: Boolean(clasif.esIdempotente),
                    recuperadoIdempotentemente: Boolean(clasif.esIdempotente),
                    ejecutadoPorPrimeraVezEnReintento: ejecutadoPrimeraVez,
                    versionPuedeNoSerActual: Boolean(clasif.esIdempotente),
                    requiereRecargaRecomendada: true,
                    httpStatus: clasif.httpStatus,
                    data: congelarProfundo(clonarPuro(clasif.data)),
                    error: null,
                    pendienteEliminada: delRes.ok,
                    pendientePersistida: !delRes.ok,
                    falloLimpiezaLocal: !delRes.ok,
                    estadoLimpiezaLocal: delRes.ok
                        ? 'eliminada'
                        : (dobleFalloR ? 'fallo_limpieza_y_persistencia' : 'confirmada_pendiente_limpieza'),
                    estadoPendienteLimpiezaPersistido: Boolean(!delRes.ok && marcarRetry && marcarRetry.ok),
                    dobleFalloAlmacenamiento: dobleFalloR,
                    codigoLimpiezaLocal: !delRes.ok
                        ? (dobleFalloR ? 'DOBLE_FALLO_ALMACENAMIENTO_POST_CONFIRMACION' : 'CONFIRMACION_PENDIENTE_LIMPIEZA_LOCAL')
                        : null,
                    errorLimpiezaLocal: delRes.ok ? null : delRes.error,
                    errorPersistenciaEstadoLimpieza: dobleFalloR ? marcarRetry.error : null
                };
                if (op.accion === 'liberar_mesa') {
                    salida.requiereRecargaEstadoMesas = true;
                    salida.advertenciaIdempotenteMesaPuedeEstarOcupada = Boolean(clasif.esIdempotente || (clasif.data && clasif.data.ya_liberada === true));
                }
                return salida;
            }

            // En reintento fallido/rechazado/incierto: NUNCA borrar automaticamente la operacion pendiente!
            op.actualizado_en = new Date().toISOString();
            op.estado_operacion = clasif.esIncierto ? 'resultado_incierto' : 'pendiente_revision';
            op.hubo_resultado_incierto = true;
            op.ultima_clasificacion = clasif.estado;
            op.ultimo_error = clasif.error || null;
            await persistirOperacionConReadback(op, ctx.usuarioId, ctx.env);

            return {
                ok: false,
                estado: clasif.estado,
                accion: op.accion,
                rpc: op.rpc,
                claveIdempotencia: op.clave_idempotencia,
                esIncierto: Boolean(clasif.esIncierto),
                requiereRecarga: Boolean(clasif.requiereRecarga),
                requiereNuevaAutorizacion: Boolean(clasif.requiereNuevaAutorizacion),
                httpStatus: clasif.httpStatus,
                pgCode: clasif.pgCode,
                error: clasif.error,
                pendienteConservada: true,
                operacionPendiente: congelarProfundo(clonarPuro(op))
            };
        });

        return lockRes.adquirido ? lockRes.resultado : { ok: false, estado: lockRes.estado, codigo: lockRes.codigo, error: lockRes.error };
    }

    // Descarte controlado (Fase 5B Punto D):
    // - ELIMINADO el bypass confirmarDescarteFinancieroAuditado.
    // - PROHIBIDO descartar cobros inciertos sin resolucion concluyente (reconciliacion o reintento explicito).
    // - PROHIBIDO descartar operaciones no financieras inciertas (ausencia de fila no demuestra ausencia de ejecucion).
    // - Unicamente permite limpiar registros ya marcados como 'confirmada_pendiente_limpieza' (confirmados por servidor).
    async function descartarOperacionPendiente(claveIdempotencia) {
        var kVal = validarClaveIdempotencia(claveIdempotencia);
        if (!kVal.ok) return { ok: false, codigo: 'VALIDACION', error: kVal.error };
        var ctx = await obtenerContextoUsuario({ validarRemoto: false });
        if (!ctx.ok) return { ok: false, codigo: ctx.codigo, error: ctx.error };

        var lockAlcance = await preResolverLockAlcanceParaClave(ctx.usuarioId, kVal.valor, ctx.env);
        var lockRes = await ejecutarConBloqueo(ctx.usuarioId, lockAlcance, ctx.env, async function () {
            var sesPre = await verificarSesionActivaCoincide(ctx.usuarioId, ctx.env);
            if (!sesPre.ok) {
                return { ok: false, codigo: 'CAMBIO_SESION', error: sesPre.error };
            }
            var opRes = await obtenerOperacionPendiente(kVal.valor);
            if (!opRes.ok || !opRes.encontrada) {
                return { ok: false, codigo: opRes.corrupta ? 'REGISTRO_CORRUPTO' : 'OPERACION_NO_ENCONTRADA', error: opRes.error || 'Operacion no encontrada.' };
            }
            var derLockDesc = derivarAlcanceCanonicoDeRegistro(opRes.operacion);
            if (!derLockDesc.alcanceCanonico || derLockDesc.alcanceCanonico !== lockAlcance) {
                return rechazoLockAlcanceInconsistente(opRes.operacion, lockAlcance, derLockDesc.alcanceCanonico || 'indeterminado');
            }
            if (opRes.operacion.estado_operacion === 'confirmada_pendiente_limpieza') {
                var delConf = eliminarOperacionConReadback(ctx.usuarioId, kVal.valor, ctx.env);
                return { ok: delConf.ok, limpiezaConfirmada: delConf.ok, error: delConf.ok ? null : delConf.error };
            }
            if (opRes.operacion.critica_financiera) {
                return {
                    ok: false,
                    codigo: 'DESCARTE_FINANCIERO_BLOQUEADO',
                    error: 'Descarte prohibido: un cobro pendiente o incierto nunca puede descartarse localmente. Utilice reconciliarOperacionPendiente(clave) o reintentarOperacionPendiente(clave).'
                };
            }
            return {
                ok: false,
                codigo: 'DESCARTE_INCIERTO_BLOQUEADO',
                error: 'No se permite descartar una operacion pendiente incierta (ausencia de fila no demuestra ausencia de ejecucion). Utilice reconciliarOperacionPendiente(clave) o reintentarOperacionPendiente(clave).'
            };
        });
        return lockRes.adquirido ? lockRes.resultado : { ok: false, codigo: lockRes.codigo, error: lockRes.error };
    }

    // -------------------------------------------------------------------------
    // Exportacion publica inmutable del servicio
    // -------------------------------------------------------------------------
    var api = {
        // Constantes y contratos
        ESTADOS_RESULTADO: ESTADOS_RESULTADO,
        DOMINIOS_OPERACION: DOMINIOS_OPERACION,
        METODOS_PAGO_VALIDOS: METODOS_PAGO_VALIDOS,
        TIPOS_SERVICIO_VALIDOS: TIPOS_SERVICIO_VALIDOS,
        ESTADOS_COCINA_DESTINO: ESTADOS_COCINA_DESTINO,
        MAPA_RPCS_19: MAPA_RPCS_19,
        FORMATO_OP_COMANDA_VERSION: FORMATO_OP_COMANDA_VERSION,
        PREFIJO_STORAGE_OP: PREFIJO_STORAGE_OP,

        // Lecturas y snapshots inmutables (4 RPC de lectura/consulta)
        listarMesasEstado: listarMesasEstado,
        obtenerComandaDetalle: obtenerComandaDetalle,
        obtenerColaCocina: obtenerColaCocina,
        consultarConfiguracionModuloMesas: consultarConfiguracionModuloMesas,
        crearSnapshotEnvioCocina: crearSnapshotEnvioCocina,
        crearSnapshotCobro: crearSnapshotCobro,
        crearControladorLecturas: crearControladorLecturas,

        // Mutaciones de comandas y mesas (11 RPC)
        abrirComanda: abrirComanda,
        agregarItemComanda: agregarItemComanda,
        editarBorrador: editarBorrador,
        retirarBorrador: retirarBorrador,
        enviarACocina: enviarACocina,
        anularItemEnviado: anularItemEnviado,
        solicitarCuenta: solicitarCuenta,
        reabrirCuenta: reabrirCuenta,
        cancelarComanda: cancelarComanda,
        cerrarYCobrarComanda: cerrarYCobrarComanda,
        liberarMesa: liberarMesa,

        // Mutaciones de cocina unificada (3 RPC)
        actualizarEstadoCocina: actualizarEstadoCocina,
        marcarLoteEntregado: marcarLoteEntregado,
        confirmarAvisoAnulacionCocina: confirmarAvisoAnulacionCocina,

        // Administracion optimista (2 RPC + verificadores post-incertidumbre)
        guardarMesaAdmin: guardarMesaAdmin,
        configurarModuloMesasAdmin: configurarModuloMesasAdmin,
        verificarEstadoMesaTrasIncertidumbre: verificarEstadoMesaTrasIncertidumbre,
        verificarConfiguracionTrasIncertidumbre: verificarConfiguracionTrasIncertidumbre,

        // Operaciones pendientes, reconciliacion de solo lectura y reintento explicito
        listarOperacionesPendientes: listarOperacionesPendientes,
        obtenerOperacionPendiente: obtenerOperacionPendiente,
        reconciliarOperacionPendiente: reconciliarOperacionPendiente,
        reintentarOperacionPendiente: reintentarOperacionPendiente,
        descartarOperacionPendiente: descartarOperacionPendiente,

        // Utilidades puras y validadores expuestos para pruebas unitarias y UI futura
        generarClaveIdempotencia: generarClaveIdempotencia,
        parsearMontoACentavos: parsearMontoACentavos,
        centavosAMonto: centavosAMonto,
        normalizarParesEnvioCocina: normalizarParesEnvioCocina,
        clasificarRespuestaRpc: clasificarRespuestaRpc,
        validarEstructuraRespuestaRpc: validarEstructuraRespuestaRpc,
        serializarJsonCanonico: serializarJsonCanonico,
        serializarJsonbPostgres: serializarJsonbPostgres,
        calcularFirmaPayloadPostgres: calcularFirmaPayloadPostgres,
        derivarAlcanceCanonicoDeRegistro: derivarAlcanceCanonicoDeRegistro,
        calcularFirmaLocal: calcularFirmaLocal,
        obtenerPrefijoStorage: obtenerPrefijoStorage,
        construirClaveStorage: construirClaveStorage,
        construirNombreLock: construirNombreLock,
        esErrorTransporte: esErrorTransporte,
        validadores: Object.freeze({
            esUuidValido: esUuidValido,
            normalizarUuid: normalizarUuid,
            validarTipoServicio: validarTipoServicio,
            validarNumeroMesa: validarNumeroMesa,
            validarCapacidadMesa: validarCapacidadMesa,
            validarOrdenMesa: validarOrdenMesa,
            validarNombreMesa: validarNombreMesa,
            validarZonaMesa: validarZonaMesa,
            validarReferenciaCliente: validarReferenciaCliente,
            validarCantidad: validarCantidad,
            validarObservaciones: validarObservaciones,
            validarMotivo: validarMotivo,
            validarMetodoPago: validarMetodoPago,
            validarEstadoCocinaDestino: validarEstadoCocinaDestino,
            validarOrigenCocina: validarOrigenCocina,
            validarVersionSegura: validarVersionSegura,
            validarClaveIdempotencia: validarClaveIdempotencia,
            validarFirmaCuenta: validarFirmaCuenta,
            validarImporteCobro: validarImporteCobro
        })
    };

    window.dm.mesasComandasService = Object.freeze(api);
})();
