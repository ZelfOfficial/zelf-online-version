# Instalación nueva de zMail para Jim

Estado: paquete de instalación; no hay un dominio de producción asignado ni una instancia desplegada. No reutiliza servidores, buzones ni credenciales de las apps móviles. Stalwart 1.2.3 está fijado por digest OCI para amd64 y arm64.

## Preparación y arranque

1. Preparar un servidor dedicado con Docker Compose, IP pública fija, disco persistente y salida TCP 25 habilitada. Reservar el dominio y `mail.DOMINIO`; confirmar PTR con el proveedor. Las estimaciones de capacidad deben hacerse con el volumen real de buzones.
2. Copiar esta carpeta al servidor; ejecutar `docker compose config --quiet`, `docker compose pull` y `docker compose up -d`. Nunca ejecutar `down -v`: elimina el correo.
3. Abrir un túnel `ssh -L 8080:127.0.0.1:8080 USUARIO@SERVIDOR`. Consultar la contraseña temporal con `docker compose logs stalwart` **en una terminal privada** y completar el asistente en `http://localhost:8080`. Crear al administrador permanente, almacenamiento, dominio y certificados. El puerto 8080 permanece en loopback.
4. Configurar MX, SPF, DKIM y DMARC con los valores emitidos por Stalwart; configurar PTR y TLS. Ejecutar `node check-dns.mjs DOMINIO mail.DOMINIO SELECTOR_DKIM`. El script sólo lee DNS; no cambia registros. Revisar también IPv6 si se publica AAAA.
5. Crear una cuenta de QA y un API token personal limitado a esa cuenta. En zMail conectar `https://mail.DOMINIO` y ese token. Para administración empresarial configurar una credencial separada de servicio, con permisos de cuentas únicamente, en el backend. No utilizar el token del administrador global en clientes.

## Privacidad y funcionamiento

- Cifrado asimétrico por cuenta: registrar la **clave pública OpenPGP** exportada por el cliente y activar cifrado en reposo, incluyendo mensajes añadidos por el cliente. Las claves privadas y copias de seguridad permanecen en el dispositivo del usuario.
- Los borradores de zMail se guardan cifrados localmente. Stalwart no cifra automáticamente todos los borradores. Configurar y verificar `encryptOnAppend`; mantener las claves públicas vigentes. Una clave vencida puede hacer que Stalwart almacene un mensaje sin ese cifrado. Probar este caso antes de aceptar producción.
- SMTP convencional expone el contenido al servidor durante la entrega; el cifrado extremo a extremo requiere OpenPGP del destinatario. Los metadatos de enrutamiento siguen visibles. No prometer privacidad total ni cumplimiento legal automático.
- Revisar la política de cabeceras de envíos autenticados para no divulgar IP del cliente; comprobarlo exportando un correo recibido fuera del dominio. Definir retención y acceso a logs, copias de seguridad y política de privacidad con el responsable de la empresa.
- Para acceso web, permitir sólo los orígenes publicados de Zelf; comprobar CORS y el ID real de la extensión. Mantener JMAP bajo el mismo origen HTTPS que el descubrimiento de sesión.

## Backend y permisos

Copiar los nombres de `backend.env.example` al gestor de secretos de v4, completar dominio/ID/organización y montar el archivo del token con permisos 0600. El mapeo dominio → organización es configuración del servidor. Una petición del navegador nunca puede elegir un dominio ajeno ni administrar el servidor de correo directamente.

MongoDB debe funcionar como replica set para la recuperación empresarial transaccional. Antes de habilitar tráfico, ejecutar `node deploy/zmail/create-indexes.cjs` desde la raíz del backend con `MONGODB_URI` inyectado por el gestor de secretos. El script verifica el replica set y crea índices sin borrar otros índices. Realizar primero una restauración de prueba en una base vacía.

## Aceptación y respaldo

Probar con dos usuarios de QA: creación, recepción externa, respuesta, enviados, archivo, eliminación, exportación EML/Mbox y restauración de copia cifrada. Inspeccionar almacenamiento para verificar cifrado. Probar acceso de miembro, revocación, renovación y recuperación con un sucesor; no acortar la política en producción. Desconectar la red, redactar y reconectar: comprobar envío único y recuperación del buzón.

Respaldar juntos `/etc/stalwart` y `/var/lib/stalwart` mediante snapshots consistentes o detención breve del servicio; cifrar fuera del servidor y ensayar restauración. Conservar digest y configuración anteriores antes de actualizar; para rollback restaurar una copia compatible, no iniciar binarios viejos contra datos ya migrados.

Referencias oficiales: [Docker](https://stalw.art/docs/install/platform/docker/), [cifrado en reposo](https://stalw.art/docs/encryption/at-rest/), [cuentas JMAP](https://stalw.art/docs/ref/object/account/), [API keys](https://stalw.art/docs/auth/authentication/api-key/). Stalwart se distribuye como servicio independiente con su propia licencia; no se relicencia como código cerrado de Zelf.

## Evidencia local y validación pendiente

El 2026-12-06 se probó Stalwart 1.2.3 real en Docker con dominio aislado `zelf.test`: aprovisionamiento cifrado, reintento idempotente, API keys personales, envío y recepción local, descifrado por el destinatario, archivo, enviados y revocación de contraseña/token. El cliente necesita permitir el descubrimiento en `/jmap/session` bajo el mismo origen, porque Stalwart redirige `/.well-known/jmap` a esa ruta.

Reproducir contra una instancia **local** ya inicializada (nunca con usuarios de producción): `ZMAIL_TEST_STALWART_URL=http://127.0.0.1:18082 ZMAIL_TEST_TOKEN_FILE=/ruta/privada/token ZMAIL_TEST_DOMAIN_ID=ID node --test tests/integration/zmail-stalwart.node.test.cjs`. La extensión incluye `scripts/zmail/check-stalwart.mjs` para recorrer JMAP con dos buzones efímeros. Esa prueba usa un puente de transporte al puerto local; TLS público, CORS y DNS deben verificarse en staging con el dominio real.

Jim debe asignar servidor/dominio, completar TLS y DNS, crear el token de servicio separado, configurar el mapeo de organizaciones, preparar Mongo y desplegar la API. Después QA debe probar entrega externa, spam/cabeceras/IP, restauración y funcionamiento desde la extensión instalada. No se ha enviado correo externo ni publicado producción desde este trabajo.

El aprovisionamiento reserva primero una cuenta sin credenciales ni permisos, registra su clave pública en el ámbito correcto y la activa con cifrado. Nunca inicia una cuenta utilizable antes de configurar su cifrado. Revocar un miembro empresarial también intenta revocar sus buzones; cualquier fallo remoto queda como `revocation-pending` para reintento en el panel.
