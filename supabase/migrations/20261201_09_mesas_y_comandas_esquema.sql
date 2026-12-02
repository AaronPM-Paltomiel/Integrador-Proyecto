
BEGIN;


-- 1. Extension minima en public.variantes_producto

ALTER TABLE public.variantes_producto
    ADD CONSTRAINT variantes_producto_producto_id_uk UNIQUE (producto_id, id);


-- 2. Tabla A: public.mesas

CREATE TABLE public.mesas (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    numero         SMALLINT NOT NULL,
    codigo         VARCHAR(20) NOT NULL,
    nombre         VARCHAR(50) NOT NULL,
    capacidad      SMALLINT NOT NULL DEFAULT 4,
    zona           VARCHAR(40) NOT NULL DEFAULT 'Salón',
    orden          SMALLINT NOT NULL DEFAULT 0,
    activa         BOOLEAN NOT NULL DEFAULT TRUE,
    creado_en      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    actualizado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT mesas_numero_unique UNIQUE (numero),
    CONSTRAINT mesas_codigo_unique UNIQUE (codigo),
    CONSTRAINT mesas_numero_rango_check CHECK (numero BETWEEN 1 AND 99),
    CONSTRAINT mesas_codigo_coherencia_check CHECK (codigo = ('Mesa ' || numero::TEXT)),
    CONSTRAINT mesas_nombre_check CHECK (LENGTH(TRIM(nombre)) >= 2 AND nombre = TRIM(nombre)),
    CONSTRAINT mesas_capacidad_check CHECK (capacidad BETWEEN 1 AND 30),
    CONSTRAINT mesas_zona_check CHECK (LENGTH(TRIM(zona)) >= 2 AND zona = TRIM(zona)),
    CONSTRAINT mesas_orden_check CHECK (orden >= 0)
);

CREATE TRIGGER trg_mesas_updated_at
    BEFORE UPDATE ON public.mesas
    FOR EACH ROW
    EXECUTE FUNCTION public.fn_set_updated_at();


-- 3. Secuencia y Tabla B: public.seq_numero_comanda + public.comandas
--    Sin referencia circular comandas.venta_id (enlace 1:1 unidireccional en ventas).

CREATE SEQUENCE public.seq_numero_comanda
    AS BIGINT
    START WITH 1
    INCREMENT BY 1
    MINVALUE 1
    NO MAXVALUE
    CACHE 1;

CREATE TABLE public.comandas (
    id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    codigo_comanda        VARCHAR(16) NOT NULL,
    tipo_servicio         VARCHAR(20) NOT NULL,
    mesa_id               UUID NULL REFERENCES public.mesas(id) ON DELETE RESTRICT,
    referencia_cliente    VARCHAR(80) NULL,
    estado                VARCHAR(24) NOT NULL DEFAULT 'abierta',
    estado_pago           VARCHAR(20) NOT NULL DEFAULT 'pendiente',
    forma_pago            VARCHAR(30) NULL,
    total_final           NUMERIC(10,2) NULL,
    hubo_envios_cocina    BOOLEAN NOT NULL DEFAULT FALSE,
    motivo_cancelacion    VARCHAR(200) NULL,
    abierta_por           UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    abierta_en            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    cuenta_solicitada_por UUID NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    cuenta_solicitada_en  TIMESTAMPTZ NULL,
    cerrada_por           UUID NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    cerrada_en            TIMESTAMPTZ NULL,
    mesa_liberada_por     UUID NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    mesa_liberada_en      TIMESTAMPTZ NULL,
    actualizado_en        TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT comandas_codigo_unique UNIQUE (codigo_comanda),
    CONSTRAINT comandas_codigo_formato_check CHECK (codigo_comanda ~ '^C-[0-9]{4,12}$'),
    CONSTRAINT comandas_tipo_servicio_check CHECK (tipo_servicio IN ('mesa', 'para_llevar')),
    CONSTRAINT comandas_referencia_cliente_check CHECK (
        referencia_cliente IS NULL OR (LENGTH(TRIM(referencia_cliente)) BETWEEN 1 AND 80)
    ),
    CONSTRAINT comandas_estado_check CHECK (estado IN ('abierta', 'cuenta_solicitada', 'pagada', 'cancelada')),
    CONSTRAINT comandas_estado_pago_check CHECK (estado_pago IN ('pendiente', 'pagado', 'no_aplica')),
    CONSTRAINT comandas_forma_pago_check CHECK (
        forma_pago IS NULL OR forma_pago IN ('efectivo', 'tarjeta', 'yape', 'plin')
    ),
    CONSTRAINT comandas_total_final_check CHECK (
        total_final IS NULL
        OR (
            total_final >= 0
            AND total_final <= 99999999.99
            AND total_final <> 'NaN'::NUMERIC
        )
    ),
    CONSTRAINT comandas_servicio_mesa_check CHECK (
        (tipo_servicio = 'mesa' AND mesa_id IS NOT NULL)
        OR (
            tipo_servicio = 'para_llevar'
            AND mesa_id IS NULL
            AND mesa_liberada_en IS NULL
            AND mesa_liberada_por IS NULL
        )
    ),
    CONSTRAINT comandas_cuenta_solicitada_auditoria_check CHECK (
        (cuenta_solicitada_en IS NULL) = (cuenta_solicitada_por IS NULL)
        AND (
            estado <> 'cuenta_solicitada'
            OR (cuenta_solicitada_en IS NOT NULL AND cuenta_solicitada_por IS NOT NULL)
        )
        AND (cuenta_solicitada_en IS NULL OR cuenta_solicitada_en >= abierta_en)
    ),
    CONSTRAINT comandas_cierre_auditoria_check CHECK (
        (cerrada_en IS NULL) = (cerrada_por IS NULL)
        AND (cerrada_en IS NULL OR cerrada_en >= abierta_en)
    ),
    CONSTRAINT comandas_liberacion_auditoria_check CHECK (
        (mesa_liberada_en IS NULL) = (mesa_liberada_por IS NULL)
        AND (mesa_liberada_en IS NULL OR (cerrada_en IS NOT NULL AND mesa_liberada_en >= cerrada_en))
    ),
    CONSTRAINT comandas_estado_coherencia_check CHECK (
        (
            estado IN ('abierta', 'cuenta_solicitada')
            AND estado_pago = 'pendiente'
            AND forma_pago IS NULL
            AND total_final IS NULL
            AND cerrada_en IS NULL
            AND cerrada_por IS NULL
            AND motivo_cancelacion IS NULL
            AND mesa_liberada_en IS NULL
            AND mesa_liberada_por IS NULL
        )
        OR (
            estado = 'pagada'
            AND estado_pago = 'pagado'
            AND forma_pago IS NOT NULL
            AND total_final IS NOT NULL
            AND cerrada_en IS NOT NULL
            AND cerrada_por IS NOT NULL
            AND motivo_cancelacion IS NULL
        )
        OR (
            estado = 'cancelada'
            AND estado_pago = 'no_aplica'
            AND forma_pago IS NULL
            AND total_final IS NULL
            AND cerrada_en IS NOT NULL
            AND cerrada_por IS NOT NULL
            AND motivo_cancelacion IS NOT NULL
            AND LENGTH(TRIM(motivo_cancelacion)) >= 5
            AND (
                tipo_servicio = 'para_llevar'
                OR (mesa_liberada_en IS NOT NULL AND mesa_liberada_por IS NOT NULL)
            )
        )
    )
);

CREATE TRIGGER trg_comandas_updated_at
    BEFORE UPDATE ON public.comandas
    FOR EACH ROW
    EXECUTE FUNCTION public.fn_set_updated_at();


-- 4. Tabla C: public.comanda_lotes_cocina

CREATE TABLE public.comanda_lotes_cocina (
    id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    comanda_id                  UUID NOT NULL REFERENCES public.comandas(id) ON DELETE RESTRICT,
    numero_lote                 SMALLINT NOT NULL,
    estado_preparacion          VARCHAR(20) NOT NULL DEFAULT 'Pendiente',
    clave_envio_idempotencia    VARCHAR(64) NOT NULL,
    enviado_por                 UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    enviado_en                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    iniciado_por                UUID NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    iniciado_en                 TIMESTAMPTZ NULL,
    listo_por                   UUID NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    listo_en                    TIMESTAMPTZ NULL,
    retirado_por                UUID NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    retirado_en                 TIMESTAMPTZ NULL,
    cancelado_por               UUID NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    cancelado_en                TIMESTAMPTZ NULL,
    aviso_cancelacion_visto_por UUID NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    aviso_cancelacion_visto_en  TIMESTAMPTZ NULL,
    actualizado_en              TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT comanda_lotes_cocina_comanda_numero_uk UNIQUE (comanda_id, numero_lote),
    CONSTRAINT comanda_lotes_cocina_comanda_id_uk UNIQUE (comanda_id, id),
    CONSTRAINT comanda_lotes_cocina_clave_envio_uk UNIQUE (clave_envio_idempotencia),
    CONSTRAINT comanda_lotes_cocina_numero_check CHECK (numero_lote >= 1),
    CONSTRAINT comanda_lotes_cocina_clave_formato_check CHECK (
        LENGTH(TRIM(clave_envio_idempotencia)) BETWEEN 8 AND 64
        AND clave_envio_idempotencia = TRIM(clave_envio_idempotencia)
        AND clave_envio_idempotencia !~ '[[:space:]]'
    ),
    CONSTRAINT comanda_lotes_cocina_estado_check CHECK (
        estado_preparacion IN ('Pendiente', 'En preparación', 'Listo', 'Cancelado')
    ),
    CONSTRAINT comanda_lotes_cocina_pares_auditoria_check CHECK (
        (iniciado_en IS NULL) = (iniciado_por IS NULL)
        AND (listo_en IS NULL) = (listo_por IS NULL)
        AND (retirado_en IS NULL) = (retirado_por IS NULL)
        AND (cancelado_en IS NULL) = (cancelado_por IS NULL)
        AND (aviso_cancelacion_visto_en IS NULL) = (aviso_cancelacion_visto_por IS NULL)
    ),
    CONSTRAINT comanda_lotes_cocina_cronologia_check CHECK (
        (iniciado_en IS NULL OR iniciado_en >= enviado_en)
        AND (listo_en IS NULL OR (iniciado_en IS NOT NULL AND listo_en >= iniciado_en))
        AND (retirado_en IS NULL OR (listo_en IS NOT NULL AND retirado_en >= listo_en))
        AND (cancelado_en IS NULL OR cancelado_en >= enviado_en)
        AND (
            aviso_cancelacion_visto_en IS NULL
            OR (cancelado_en IS NOT NULL AND aviso_cancelacion_visto_en >= cancelado_en)
        )
    ),
    CONSTRAINT comanda_lotes_cocina_estado_coherencia_check CHECK (
        (
            estado_preparacion = 'Pendiente'
            AND iniciado_en IS NULL
            AND listo_en IS NULL
            AND retirado_en IS NULL
            AND cancelado_en IS NULL
            AND aviso_cancelacion_visto_en IS NULL
        )
        OR (
            estado_preparacion = 'En preparación'
            AND iniciado_en IS NOT NULL
            AND listo_en IS NULL
            AND retirado_en IS NULL
            AND cancelado_en IS NULL
            AND aviso_cancelacion_visto_en IS NULL
        )
        OR (
            estado_preparacion = 'Listo'
            AND iniciado_en IS NOT NULL
            AND listo_en IS NOT NULL
            AND cancelado_en IS NULL
            AND aviso_cancelacion_visto_en IS NULL
        )
        OR (
            estado_preparacion = 'Cancelado'
            AND cancelado_en IS NOT NULL
            AND (retirado_en IS NULL OR (listo_en IS NOT NULL AND listo_por IS NOT NULL))
        )
    )
);

CREATE TRIGGER trg_comanda_lotes_cocina_updated_at
    BEFORE UPDATE ON public.comanda_lotes_cocina
    FOR EACH ROW
    EXECUTE FUNCTION public.fn_set_updated_at();


-- 5. Tabla D: public.detalle_comandas

CREATE TABLE public.detalle_comandas (
    id                         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    comanda_id                 UUID NOT NULL REFERENCES public.comandas(id) ON DELETE RESTRICT,
    lote_cocina_id             UUID NULL,
    producto_id                UUID NOT NULL REFERENCES public.productos(id) ON DELETE RESTRICT,
    variante_id                UUID NULL,
    nombre_producto_snapshot   VARCHAR(200) NOT NULL,
    variante_snapshot          VARCHAR(100) NULL,
    cantidad                   INTEGER NOT NULL,
    precio_unitario_snapshot   NUMERIC(8,2) NOT NULL,
    subtotal_snapshot          NUMERIC(10,2) NOT NULL,
    observaciones              VARCHAR(200) NULL,
    estado_item                VARCHAR(20) NOT NULL DEFAULT 'borrador',
    estado_anterior_anulacion  VARCHAR(20) NULL,
    motivo_anulacion           VARCHAR(200) NULL,
    agregado_por               UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    creado_en                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    anulado_por                UUID NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    anulado_en                 TIMESTAMPTZ NULL,
    anulacion_vista_cocina_por UUID NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    anulacion_vista_cocina_en  TIMESTAMPTZ NULL,
    actualizado_en             TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT detalle_comandas_lote_misma_comanda_fk
        FOREIGN KEY (comanda_id, lote_cocina_id)
        REFERENCES public.comanda_lotes_cocina (comanda_id, id)
        ON DELETE RESTRICT,
    CONSTRAINT detalle_comandas_variante_mismo_producto_fk
        FOREIGN KEY (producto_id, variante_id)
        REFERENCES public.variantes_producto (producto_id, id)
        ON DELETE RESTRICT,
    CONSTRAINT detalle_comandas_nombre_producto_check CHECK (
        LENGTH(TRIM(nombre_producto_snapshot)) >= 1
    ),
    CONSTRAINT detalle_comandas_variante_coherencia_check CHECK (
        (variante_id IS NULL AND variante_snapshot IS NULL)
        OR (variante_id IS NOT NULL AND variante_snapshot IS NOT NULL AND LENGTH(TRIM(variante_snapshot)) >= 1)
    ),
    CONSTRAINT detalle_comandas_cantidad_check CHECK (cantidad BETWEEN 1 AND 50),
    CONSTRAINT detalle_comandas_precio_unitario_check CHECK (
        precio_unitario_snapshot >= 0
        AND precio_unitario_snapshot <= 999999.99
        AND precio_unitario_snapshot <> 'NaN'::NUMERIC
    ),
    CONSTRAINT detalle_comandas_subtotal_check CHECK (
        subtotal_snapshot >= 0
        AND subtotal_snapshot <= 99999999.99
        AND subtotal_snapshot <> 'NaN'::NUMERIC
        AND subtotal_snapshot = ROUND(precio_unitario_snapshot * cantidad, 2)
    ),
    CONSTRAINT detalle_comandas_observaciones_check CHECK (
        observaciones IS NULL OR LENGTH(TRIM(observaciones)) BETWEEN 1 AND 200
    ),
    CONSTRAINT detalle_comandas_estado_item_check CHECK (
        estado_item IN ('borrador', 'enviado', 'en_preparacion', 'listo', 'anulado')
    ),
    CONSTRAINT detalle_comandas_estado_anterior_check CHECK (
        estado_anterior_anulacion IS NULL
        OR estado_anterior_anulacion IN ('enviado', 'en_preparacion', 'listo')
    ),
    CONSTRAINT detalle_comandas_lote_coherencia_check CHECK (
        (estado_item = 'borrador' AND lote_cocina_id IS NULL)
        OR (estado_item IN ('enviado', 'en_preparacion', 'listo', 'anulado') AND lote_cocina_id IS NOT NULL)
    ),
    CONSTRAINT detalle_comandas_anulacion_auditoria_check CHECK (
        (anulado_en IS NULL) = (anulado_por IS NULL)
        AND (anulacion_vista_cocina_en IS NULL) = (anulacion_vista_cocina_por IS NULL)
        AND (anulado_en IS NULL OR anulado_en >= creado_en)
        AND (
            anulacion_vista_cocina_en IS NULL
            OR (anulado_en IS NOT NULL AND anulacion_vista_cocina_en >= anulado_en)
        )
        AND (
            (
                estado_item <> 'anulado'
                AND estado_anterior_anulacion IS NULL
                AND motivo_anulacion IS NULL
                AND anulado_por IS NULL
                AND anulado_en IS NULL
                AND anulacion_vista_cocina_por IS NULL
                AND anulacion_vista_cocina_en IS NULL
            )
            OR (
                estado_item = 'anulado'
                AND lote_cocina_id IS NOT NULL
                AND estado_anterior_anulacion IS NOT NULL
                AND motivo_anulacion IS NOT NULL
                AND LENGTH(TRIM(motivo_anulacion)) >= 5
                AND anulado_por IS NOT NULL
                AND anulado_en IS NOT NULL
            )
        )
    )
);

CREATE TRIGGER trg_detalle_comandas_updated_at
    BEFORE UPDATE ON public.detalle_comandas
    FOR EACH ROW
    EXECUTE FUNCTION public.fn_set_updated_at();


-- 6. Tabla E: public.comanda_operaciones_idempotentes

CREATE TABLE public.comanda_operaciones_idempotentes (
    clave_idempotencia    VARCHAR(64) PRIMARY KEY,
    usuario_id            UUID NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    accion                VARCHAR(50) NOT NULL,
    entidad_tipo          VARCHAR(30) NOT NULL,
    solicitud_objetivo_id UUID NULL,
    entidad_id            UUID NULL,
    firma_payload         TEXT NOT NULL,
    estado_operacion      VARCHAR(20) NOT NULL DEFAULT 'completada',
    respuesta_json        JSONB NULL,
    creado_en             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    actualizado_en        TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT comanda_op_idemp_clave_formato_check CHECK (
        LENGTH(TRIM(clave_idempotencia)) BETWEEN 8 AND 64
        AND clave_idempotencia = TRIM(clave_idempotencia)
        AND clave_idempotencia !~ '[[:space:]]'
    ),
    CONSTRAINT comanda_op_idemp_accion_check CHECK (
        LENGTH(TRIM(accion)) BETWEEN 3 AND 50
        AND accion = TRIM(accion)
        AND accion !~ '[[:space:]]'
    ),
    CONSTRAINT comanda_op_idemp_entidad_tipo_check CHECK (
        entidad_tipo IN ('mesa', 'comanda', 'lote_cocina', 'detalle_comanda', 'configuracion')
    ),
    CONSTRAINT comanda_op_idemp_firma_check CHECK (
        LENGTH(TRIM(firma_payload)) BETWEEN 32 AND 128
        AND firma_payload = TRIM(firma_payload)
        AND firma_payload !~ '[[:space:]]'
    ),
    CONSTRAINT comanda_op_idemp_estado_check CHECK (
        estado_operacion IN ('en_progreso', 'completada')
    ),
    CONSTRAINT comanda_op_idemp_coherencia_estado_check CHECK (
        (
            estado_operacion = 'en_progreso'
            AND respuesta_json IS NULL
        )
        OR (
            estado_operacion = 'completada'
            AND entidad_id IS NOT NULL
            AND respuesta_json IS NOT NULL
            AND jsonb_typeof(respuesta_json) = 'object'
        )
    )
);

CREATE TRIGGER trg_comanda_op_idemp_updated_at
    BEFORE UPDATE ON public.comanda_operaciones_idempotentes
    FOR EACH ROW
    EXECUTE FUNCTION public.fn_set_updated_at();

-- 7. Tabla F: public.configuracion_operativa

CREATE TABLE public.configuracion_operativa (
    clave           VARCHAR(60) PRIMARY KEY,
    valor_booleano  BOOLEAN NOT NULL DEFAULT FALSE,
    descripcion     TEXT NOT NULL,
    actualizado_por UUID NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
    actualizado_en  TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    CONSTRAINT config_operativa_clave_formato_check CHECK (
        clave ~ '^[a-z][a-z0-9_]{2,59}$'
    ),
    CONSTRAINT config_operativa_descripcion_check CHECK (
        LENGTH(TRIM(descripcion)) >= 10
    )
);

CREATE TRIGGER trg_config_operativa_updated_at
    BEFORE UPDATE ON public.configuracion_operativa
    FOR EACH ROW
    EXECUTE FUNCTION public.fn_set_updated_at();

-- 8. Extensiones minimas retrocompatibles en public.ventas

ALTER TABLE public.ventas
    ADD COLUMN comanda_origen UUID NULL REFERENCES public.comandas(id) ON DELETE RESTRICT;

ALTER TABLE public.ventas
    ADD CONSTRAINT ventas_comanda_origen_unique UNIQUE (comanda_origen);

ALTER TABLE public.ventas
    ADD CONSTRAINT ventas_origen_exclusivo_check CHECK (
        NOT (pedido_origen IS NOT NULL AND comanda_origen IS NOT NULL)
    );

ALTER TABLE public.ventas
    DROP CONSTRAINT ventas_origen_check;

ALTER TABLE public.ventas
    ADD CONSTRAINT ventas_origen_check CHECK (
        origen IN ('Para Llevar', 'Delivery / Pedido')
        OR origen ~ '^Mesa [1-9][0-9]?$'
    );

-- 9. Indices de concurrencia y consulta (sin indices redundantes)

CREATE UNIQUE INDEX idx_comandas_mesa_reservada_unica
    ON public.comandas (mesa_id)
    WHERE mesa_id IS NOT NULL
      AND estado IN ('abierta', 'cuenta_solicitada', 'pagada')
      AND mesa_liberada_en IS NULL;

CREATE INDEX idx_comandas_activas_operativas
    ON public.comandas (estado, abierta_en DESC)
    WHERE estado IN ('abierta', 'cuenta_solicitada')
       OR (estado = 'pagada' AND tipo_servicio = 'mesa' AND mesa_liberada_en IS NULL);

CREATE INDEX idx_comandas_mesa_historial
    ON public.comandas (mesa_id, abierta_en DESC)
    WHERE mesa_id IS NOT NULL;

CREATE INDEX idx_detalle_comandas_comanda_estado
    ON public.detalle_comandas (comanda_id, estado_item, creado_en);

CREATE INDEX idx_detalle_comandas_lote
    ON public.detalle_comandas (lote_cocina_id)
    WHERE lote_cocina_id IS NOT NULL;

CREATE INDEX idx_detalle_comandas_anulados_pendientes_cocina
    ON public.detalle_comandas (anulado_en ASC)
    WHERE estado_item = 'anulado' AND anulacion_vista_cocina_en IS NULL;

CREATE INDEX idx_comanda_lotes_cola_cocina
    ON public.comanda_lotes_cocina (estado_preparacion, enviado_en ASC)
    WHERE estado_preparacion IN ('Pendiente', 'En preparación')
       OR (estado_preparacion = 'Listo' AND retirado_en IS NULL)
       OR (estado_preparacion = 'Cancelado' AND aviso_cancelacion_visto_en IS NULL);

CREATE INDEX idx_comanda_op_idemp_usuario_creado
    ON public.comanda_operaciones_idempotentes (usuario_id, creado_en DESC);


-- 10. RLS y privilegios minimos (neutralizando pg_default_acl de Supabase)

ALTER TABLE public.mesas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.comandas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.comanda_lotes_cocina ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.detalle_comandas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.comanda_operaciones_idempotentes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.configuracion_operativa ENABLE ROW LEVEL SECURITY;

REVOKE ALL PRIVILEGES ON TABLE
    public.mesas,
    public.comandas,
    public.comanda_lotes_cocina,
    public.detalle_comandas,
    public.comanda_operaciones_idempotentes,
    public.configuracion_operativa
FROM PUBLIC, anon, authenticated;

REVOKE ALL PRIVILEGES ON SEQUENCE public.seq_numero_comanda
FROM PUBLIC, anon, authenticated;

GRANT SELECT ON TABLE
    public.mesas,
    public.comandas,
    public.comanda_lotes_cocina,
    public.detalle_comandas,
    public.comanda_operaciones_idempotentes,
    public.configuracion_operativa
TO authenticated;

-- Politicas RLS (cero escrituras directas; cocina sin acceso a importes financieros;
-- cliente e inactivos excluidos porque fn_obtener_rol() exige activo = TRUE).
CREATE POLICY mesas_lectura_cajero
    ON public.mesas
    FOR SELECT
    TO authenticated
    USING (public.fn_es_cajero());

CREATE POLICY comandas_lectura_cajero
    ON public.comandas
    FOR SELECT
    TO authenticated
    USING (public.fn_es_cajero());

CREATE POLICY comanda_lotes_cocina_lectura_cajero
    ON public.comanda_lotes_cocina
    FOR SELECT
    TO authenticated
    USING (public.fn_es_cajero());

CREATE POLICY detalle_comandas_lectura_cajero
    ON public.detalle_comandas
    FOR SELECT
    TO authenticated
    USING (public.fn_es_cajero());

CREATE POLICY comanda_op_idemp_lectura_propia_o_supervisor
    ON public.comanda_operaciones_idempotentes
    FOR SELECT
    TO authenticated
    USING (
        public.fn_es_supervisor()
        OR (public.fn_es_cajero() AND usuario_id = auth.uid())
    );

CREATE POLICY configuracion_operativa_lectura_personal
    ON public.configuracion_operativa
    FOR SELECT
    TO authenticated
    USING (public.fn_es_personal_activo());


-- 11. Siembra inicial obligatoria (sin comandas, lotes ni detalles ficticios)

INSERT INTO public.mesas (numero, codigo, nombre, capacidad, zona, orden, activa)
VALUES
    (1,  'Mesa 1',  'Mesa 1',  4, 'Salón', 1,  TRUE),
    (2,  'Mesa 2',  'Mesa 2',  4, 'Salón', 2,  TRUE),
    (3,  'Mesa 3',  'Mesa 3',  4, 'Salón', 3,  TRUE),
    (4,  'Mesa 4',  'Mesa 4',  4, 'Salón', 4,  TRUE),
    (5,  'Mesa 5',  'Mesa 5',  4, 'Salón', 5,  TRUE),
    (6,  'Mesa 6',  'Mesa 6',  4, 'Salón', 6,  TRUE),
    (7,  'Mesa 7',  'Mesa 7',  4, 'Salón', 7,  TRUE),
    (8,  'Mesa 8',  'Mesa 8',  4, 'Salón', 8,  TRUE),
    (9,  'Mesa 9',  'Mesa 9',  4, 'Salón', 9,  TRUE),
    (10, 'Mesa 10', 'Mesa 10', 4, 'Salón', 10, TRUE);

INSERT INTO public.configuracion_operativa (clave, valor_booleano, descripcion)
VALUES (
    'bloquear_venta_directa_mesas',
    FALSE,
    'Cuando es TRUE, fn_registrar_venta_pos rechaza nuevas ventas directas con origen Mesa 1..99 (preservando Para Llevar, delivery y recuperaciones idempotentes previas).'
);

COMMIT;
