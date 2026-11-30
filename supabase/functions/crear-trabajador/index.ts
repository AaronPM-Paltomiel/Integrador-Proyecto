import { serve } from "https://deno.land/std@0.168.0/http/server.ts";

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.0";

// CONFIGURACIÓN CORS

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

// RESPUESTA JSON

function responder(
  status: number,
  contenido: Record<string, unknown>,
): Response {
  return new Response(
    JSON.stringify(contenido),
    {
      status,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json",
      },
    },
  );
}

// FUNCIÓN PRINCIPAL

serve(async (req: Request) => {

  // 1. Permitir preflight CORS
  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: corsHeaders,
    });
  }

  // 2. Solo permitir POST
  if (req.method !== "POST") {
    return responder(405, {
      exito: false,
      error: "Método no permitido. Utiliza POST.",
    });
  }

  try {

    // 3. OBTENER TOKEN JWT

    const authHeader =
      req.headers.get("Authorization") || "";

    const coincidencia = authHeader.match(
      /^Bearer\s+(.+)$/i
    );

    if (!coincidencia) {
      return responder(401, {
        exito: false,
        error:
          "Autenticación requerida. Token de sesión no proporcionado.",
      });
    }

    const token = coincidencia[1].trim();

    if (!token) {
      return responder(401, {
        exito: false,
        error: "El token de sesión está vacío.",
      });
    }

    // 4. VARIABLES DEL SERVIDOR

    const supabaseUrl =
      Deno.env.get("SUPABASE_URL");

    const supabaseAnonKey =
      Deno.env.get("SUPABASE_ANON_KEY");

    const supabaseServiceRoleKey =
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    if (
      !supabaseUrl ||
      !supabaseAnonKey ||
      !supabaseServiceRoleKey
    ) {
      console.error(
        "Faltan variables de entorno de Supabase."
      );

      return responder(500, {
        exito: false,
        error:
          "Error interno de configuración del servidor.",
      });
    }

    // 5. VALIDAR SESIÓN DEL SOLICITANTE

    const callerClient = createClient(
      supabaseUrl,
      supabaseAnonKey,
      {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
        },
      },
    );

    /*
     * CORRECCIÓN PRINCIPAL:
     *
     * Validar el JWT recibido explícitamente.
     * No depender de una sesión almacenada
     * dentro de la Edge Function.
     */

    const {
      data: { user: callerUser },
      error: callerAuthError,
    } = await callerClient.auth.getUser(token);

    if (callerAuthError || !callerUser) {
      console.error(
        "No se pudo validar el JWT del solicitante:",
        callerAuthError?.message || "Usuario no encontrado"
      );

      return responder(401, {
        exito: false,
        error:
          "Sesión no válida o expirada. Inicia sesión nuevamente.",
      });
    }

    // 6. CLIENTE ADMINISTRATIVO

    /*
     * La clave service_role permanece
     * exclusivamente en el servidor.
     */

    const adminClient = createClient(
      supabaseUrl,
      supabaseServiceRoleKey,
      {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
        },
      },
    );

    // 7. VERIFICAR ADMINISTRADOR ACTIVO

    const {
      data: callerProfile,
      error: profileCheckError,
    } = await adminClient
      .from("perfiles_usuarios")
      .select("id, rol, activo")
      .eq("id", callerUser.id)
      .single();

    if (
      profileCheckError ||
      !callerProfile ||
      callerProfile.rol !== "admin" ||
      callerProfile.activo !== true
    ) {
      return responder(403, {
        exito: false,
        error:
          "Acceso denegado: solo administradores activos pueden crear trabajadores.",
      });
    }

    // 8. LEER DATOS DEL FORMULARIO

    let body: unknown;

    try {
      body = await req.json();
    } catch {
      return responder(400, {
        exito: false,
        error: "El cuerpo debe contener JSON válido.",
      });
    }

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body)
    ) {
      return responder(400, {
        exito: false,
        error: "Datos del trabajador inválidos.",
      });
    }

    const datos = body as Record<string, unknown>;

    const nombre =
      typeof datos.nombre === "string"
        ? datos.nombre.trim()
        : "";

    const email =
      typeof datos.email === "string"
        ? datos.email.trim().toLowerCase()
        : "";

    const rol =
      typeof datos.rol === "string"
        ? datos.rol.trim().toLowerCase()
        : "";

    const turno =
      typeof datos.turno === "string"
        ? datos.turno.trim().toLowerCase()
        : "manana";

    // 9. VALIDAR NOMBRE

    if (
      nombre.length < 2 ||
      nombre.length > 100
    ) {
      return responder(400, {
        exito: false,
        error:
          "El nombre completo debe tener entre 2 y 100 caracteres.",
      });
    }

    // 10. VALIDAR CORREO

    const emailRegex =
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    if (
      !emailRegex.test(email) ||
      email.length > 150
    ) {
      return responder(400, {
        exito: false,
        error:
          "El correo electrónico no tiene un formato válido.",
      });
    }

    // 11. VALIDAR ROL

    const rolesPermitidos = [
      "supervisor",
      "cajero",
      "cocina",
    ];

    if (!rolesPermitidos.includes(rol)) {
      return responder(400, {
        exito: false,
        error:
          "Rol no permitido. Solo se pueden crear supervisores, cajeros o personal de cocina.",
      });
    }

    // 12. VALIDAR TURNO

    const turnosPermitidos = [
      "manana",
      "tarde",
      "noche",
    ];

    if (!turnosPermitidos.includes(turno)) {
      return responder(400, {
        exito: false,
        error:
          "Turno no permitido. Utiliza manana, tarde o noche.",
      });
    }

    // 13. REDIRECCIÓN DE INVITACIÓN

    const rawRedirect =
      Deno.env.get("INVITE_REDIRECT_URL") ||
      (
        Deno.env.get("SITE_URL")
          ? `${
              Deno.env.get("SITE_URL")!
                .replace(/\/$/, "")
            }/login.html`
          : null
      );

    if (!rawRedirect) {
      return responder(500, {
        exito: false,
        error:
          "Falta configurar INVITE_REDIRECT_URL o SITE_URL en Supabase.",
      });
    }

    const inviteRedirectUrl = rawRedirect.trim();

    let redirectUrl: URL;

    try {
      redirectUrl = new URL(inviteRedirectUrl);

      if (
        redirectUrl.protocol !== "https:" &&
        !(
          redirectUrl.protocol === "http:" &&
          ["localhost", "127.0.0.1"].includes(
            redirectUrl.hostname
          )
        )
      ) {
        throw new Error("Protocolo no permitido");
      }
    } catch {
      return responder(500, {
        exito: false,
        error:
          "La URL de invitación configurada en el servidor no es válida.",
      });
    }

    // 14. INVITAR USUARIO EN SUPABASE AUTH

    /*
     * Supabase genera el UUID.
     *
     * El trigger trg_crear_perfil_usuario
     * crea automáticamente su perfil inicial
     * con rol 'cliente'.
     */

    const {
      data: inviteData,
      error: inviteError,
    } = await adminClient.auth.admin.inviteUserByEmail(
      email,
      {
        redirectTo: redirectUrl.toString(),
        data: {
          nombre,
          rol,
          turno,
        },
      },
    );

    if (inviteError) {
      const mensaje =
        (inviteError.message || "").toLowerCase();

      if (
        mensaje.includes("already") ||
        mensaje.includes("registered") ||
        inviteError.status === 422
      ) {
        return responder(409, {
          exito: false,
          error:
            "Ya existe una cuenta registrada con este correo electrónico.",
        });
      }

      console.error(
        "Error al generar invitación:",
        inviteError.message
      );

      return responder(400, {
        exito: false,
        error:
          "No se pudo generar la invitación. Comprueba la configuración de correo de Supabase.",
      });
    }

    const nuevoUsuarioId =
      inviteData?.user?.id;

    if (!nuevoUsuarioId) {
      return responder(500, {
        exito: false,
        error:
          "La invitación fue procesada, pero no se recibió el identificador del usuario. Verifica Supabase Auth antes de reintentar.",
      });
    }

    // 15. CONSULTAR PERFIL DEL TRIGGER

    const {
      data: perfilInicial,
      error: perfilConsultaError,
    } = await adminClient
      .from("perfiles_usuarios")
      .select("id, rol, nombre, activo")
      .eq("id", nuevoUsuarioId)
      .maybeSingle();

    if (
      perfilConsultaError ||
      !perfilInicial
    ) {
      console.error(
        "No se encontró el perfil inicial:",
        perfilConsultaError?.message
      );

      return responder(500, {
        exito: false,
        error:
          "La cuenta se creó en Authentication, pero no se encontró su perfil laboral. Utiliza el formulario de asignación manual.",
        usuario_id: nuevoUsuarioId,
        requiere_reconciliacion: true,
      });
    }

    // 16. VERIFICAR PERFIL INICIAL

    if (
      perfilInicial.id !== nuevoUsuarioId ||
      perfilInicial.rol !== "cliente"
    ) {
      return responder(409, {
        exito: false,
        error:
          "El perfil inicial no tiene el estado esperado. No se modificó por seguridad.",
        usuario_id: nuevoUsuarioId,
        requiere_reconciliacion: true,
      });
    }
    // 17. CONFIGURAR PERFIL LABORAL

    /*
     * Actualiza únicamente el perfil
     * generado para este usuario.
     *
     * No utiliza INSERT ni UPSERT.
     */

    const {
      data: perfilActualizado,
      error: perfilActualizarError,
    } = await adminClient
      .from("perfiles_usuarios")
      .update({
        nombre,
        rol,
        turno,
        activo: true,
        actualizado_en: new Date().toISOString(),
      })
      .eq("id", nuevoUsuarioId)
      .eq("rol", "cliente")
      .select("id, nombre, rol, turno, activo")
      .single();

    if (
      perfilActualizarError ||
      !perfilActualizado
    ) {
      console.error(
        "Error al configurar perfil laboral:",
        perfilActualizarError?.message
      );

      return responder(500, {
        exito: false,
        error:
          "La cuenta se creó, pero falló la asignación del perfil laboral. Utiliza el formulario de asignación manual.",
        usuario_id: nuevoUsuarioId,
        requiere_reconciliacion: true,
      });
    }

    // 18. VERIFICACIÓN FINAL

    if (
      perfilActualizado.id !== nuevoUsuarioId ||
      perfilActualizado.rol !== rol ||
      perfilActualizado.turno !== turno ||
      perfilActualizado.activo !== true
    ) {
      return responder(500, {
        exito: false,
        error:
          "No se pudo confirmar la configuración del trabajador.",
        usuario_id: nuevoUsuarioId,
        requiere_reconciliacion: true,
      });
    }

    // 19. RESPUESTA EXITOSA

    return responder(201, {
      exito: true,
      mensaje:
        "Trabajador creado e invitado correctamente.",
      trabajador: {
        id: nuevoUsuarioId,
        nombre: perfilActualizado.nombre,
        email,
        rol: perfilActualizado.rol,
        turno: perfilActualizado.turno,
        activo: perfilActualizado.activo,
      },
    });

  } catch (error) {

    console.error(
      "Error inesperado en crear-trabajador:",
      error instanceof Error
        ? error.message
        : "Error desconocido"
    );

    return responder(500, {
      exito: false,
      error:
        "Ocurrió un error inesperado al crear el trabajador.",
    });

  }
});
