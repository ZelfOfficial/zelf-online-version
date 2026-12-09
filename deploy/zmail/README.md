# zMail: prueba de concepto en servidor de pruebas

Alcance acordado el 2026-12-07: utilizar la implementación inicial como prueba de concepto (PoC). Miguel y Jim preparan un servidor de pruebas y habilitan acceso SSH para Andrés, quien realizará el despliegue experimental, los ajustes y las pruebas. El resultado será evidencia técnica y una planeación para revisar antes de continuar hacia producción.

Estado: hay código, pruebas locales y un paquete de instalación. El 2026-12-07 Miguel confirmó la creación del servidor y la instalación de la clave pública SSH de Andrés; después se verificó acceso real por el puerto 22 con el usuario `forge`. El dominio de pruebas y el despliegue siguen pendientes. No reutiliza servidores, buzones, bases de datos ni credenciales de las apps móviles. Stalwart 1.2.3 está fijado por digest OCI para amd64 y arm64.

## Servidor comunicado por Miguel (2026-12-07)

La captura de aprovisionamiento muestra DigitalOcean mediante Forge, región New York 1, 1 vCPU, 1 GB de RAM y 25 GB SSD. Miguel indicó que agregó la clave SSH y compartió la contraseña de sudo por un enlace seguro. La dirección del enlace seguro no es la dirección SSH del servidor, y ni ese enlace ni la contraseña deben guardarse en este repositorio.

Inspección SSH de sólo lectura el 2026-12-07: acceso correcto como `forge`, hostname `zmail`, Ubuntu 26.04.1 LTS, 956 MiB de RAM total y 366 MiB disponibles en ese momento, swap de 1 GiB y unos 18 GiB de disco libres. Node/npm y Nginx están presentes; Docker y MongoDB no se encontraron en PATH. Los puertos 80 y 443 ya tienen listeners, junto con puertos de MySQL, Redis y Memcached; no se ha verificado su exposición a internet ni se han modificado sus servicios. `forge` pertenece al grupo sudo, pero `sudo -n true` no autoriza ejecución sin contraseña. La clave del host se registró en un archivo local dedicado mediante primera conexión (`accept-new`); sigue pendiente contrastar su huella por un canal independiente. No se instaló ni desplegó nada durante esta comprobación.

Nueva comprobación de sólo lectura el 2026-12-09: la huella del host coincide con la registrada; servicios, recursos y ausencia de despliegue sin cambios (unos 700 MiB disponibles). Desde fuera sólo responden 22, 80 y 443: MySQL, Redis y Memcached escuchan en todas las interfaces, pero el firewall no los expone. El sitio `000-catch-all` de Nginx ocupa 80/443 y rechaza todo. La conexión TCP saliente a 25, 465 y 587 funciona (el MX de Gmail respondió `220`), así que el bloqueo SMTP documentado por el proveedor no se observó en este host. No hay PTR para la IPv4 ni la IPv6; DigitalOcean lo deriva del nombre del droplet, hoy `zmail`, que debe ser el FQDN del servidor de correo antes de probar entrega externa. `sudo` sigue pidiendo contraseña.

### Stalwart desplegado sin Docker ni sudo (2026-12-09)

- **Instalación:** Stalwart 1.2.3 corre como `forge` en `/home/forge/zmail-poc`. Es el binario oficial `stalwart-x86_64-unknown-linux-gnu.tar.gz`; su SHA-256 `273cc4f2…5e0e` coincide con el de GitHub.
- **Archivos:** datos RocksDB en `data/` (`bufferSize` de 32 MiB) y secretos en `secrets/` con modo 0600. `run.sh` lo arranca; `run.sh recovery` abre solo la API de gestión en `127.0.0.1:18080`.
- **Configuración:** se hizo por la API en modo recuperación, porque la WebUI publicada exige 1.2.4. Quedaron:
  - dominio `zelf.test` y hostname `mail.zelf.test`;
  - un listener HTTP sin TLS en `127.0.0.1:18082`;
  - logs a stdout (`logs/stalwart.log`);
  - el administrador `postmaster@zelf.test` y una API key de servicio.
- **Aislamiento:** nada escucha fuera del servidor y no hay MX ni DNS, así que ningún mensaje sale de `zelf.test`.
- **Arranque tras reinicio:** el servicio systemd `zmail-stalwart` corre como `forge` y está habilitado al iniciar. Andrés lo instaló con sudo (`install-root.sh`). Con el servicio activo, `run.sh` se niega a arrancar una segunda copia; para el modo recuperación hay que detener antes el servicio.

Resultados, con un túnel SSH desde la Mac a `127.0.0.1:18082`:

- **Backend `3a1d4a3`:** `tests/integration/zmail-stalwart.node.test.cjs` pasa 2 de 2.
- **Extensión `8e43baec`:** `scripts/zmail/check-stalwart.mjs` da PASS. Cubre aprovisionamiento, tokens personales, envío y recepción, almacenamiento cifrado, descifrado por el destinatario, archivo, enviados y revocación del token.
- **Limpieza:** se borraron las cuentas de prueba.
- **Memoria:** Stalwart usa unos 150 MiB de RSS y quedan unos 590 MiB disponibles. MongoDB y el backend todavía no están desplegados.

**Hallazgo: la credencial de servicio no puede limitarse a cuentas.**

- Stalwart 1.2.3 exige que quien activa un buzón tenga todos los permisos que otorga: el rol `User` trae 268, y 54 de ellos son `sys*`.
- Registrar la clave pública en la cuenta del usuario exige además `impersonate`. Sin él, la respuesta es `accountNotFound`.
- La clave de la PoC hereda los permisos del administrador y deshabilita 373 permisos de configuración del servidor. Aun así puede actuar como cualquier buzón.
- En producción hay dos caminos: tratarla como credencial de alto privilegio (almacén de secretos, rotación, `allowedIps`) o cambiar el diseño del aprovisionamiento.
- 7 permisos de la documentación actual de Stalwart (`sysBranding*` y `sysMessagingGateway*`) no existen en 1.2.3.

- Solicitar IP/hostname, usuario, puerto SSH y huella del host. Verificar identidad, permisos y acceso antes de desplegar.
- Inspeccionar RAM libre, disco y servicios existentes. La documentación de [Stalwart](https://www.stalw.art/docs/install/requirements/) exige ajustar cachés y presupuestos de memoria al host; no asumir que 1 GB permite ejecutar Stalwart, el backend y Mongo juntos con la configuración por defecto. Medir primero con cuentas y mensajes pequeños.
- Comprobar quién utiliza 443 antes de arrancar el Compose: el paquete publica ese puerto directamente y podría entrar en conflicto con servicios instalados por Forge. Decidir el uso del proxy y TLS a partir de la configuración real del host.
- [DigitalOcean documenta bloqueo SMTP por defecto en 25, 465 y 587](https://docs.digitalocean.com/support/why-is-smtp-blocked/). Separar la validación JMAP/entrega interna de la entrega externa. Confirmar las restricciones aplicables con Miguel/Jim y acordar una solución de transporte externo antes de considerar aprobadas las pruebas de correo por internet; abrir el firewall local por sí solo no resuelve un bloqueo del proveedor.

## Entrega del entorno y responsabilidades

- **Miguel y Jim:** crear el servidor Linux de pruebas con almacenamiento persistente, facilitar IP o hostname, usuario SSH, puerto y huella de la clave del servidor; instalar la clave pública de Andrés en ese usuario. Informar si hace falta VPN o una regla de acceso por IP. El usuario necesita los permisos acordados para instalar y operar los servicios de este entorno.
- **Jim:** coordinar dominio/subdominio de pruebas, DNS/TLS, configuración del backend y sus dependencias, MongoDB aislado y credenciales de servicio exclusivas de la PoC. Confirmar disponibilidad de SMTP externo y PTR con el proveedor cuando se vaya a probar entrega externa.
- **Andrés:** comprobar el acceso, desplegar el código de prueba y Stalwart, conectar un build de extensión al backend de pruebas, ejecutar los escenarios y registrar resultados, limitaciones y cambios necesarios.

Compartir únicamente la clave SSH pública (`.pub`); la privada permanece en el equipo de Andrés. El acceso no está validado hasta conectar con los datos entregados y verificar la huella del servidor. No publicar credenciales en tickets ni en el repositorio.

## Secuencia de la prueba de concepto

1. **Preparar el entorno:** verificar SSH, recursos disponibles, almacenamiento, configuración y cuentas de prueba. Aislar backend, base de datos y dominio. Confirmar que la extensión apunta al backend de la PoC y que ambos usan la misma audiencia UCAN de pruebas; el ejemplo `did:web:v4.zelf.world` no debe copiarse sin adaptarlo.
2. **Correo centralizado:** instalar Stalwart y validar conexión JMAP, dos buzones de prueba, envío/recepción interna, respuesta, enviados, archivo y borrado desde la extensión. Validar TLS y CORS reales. Probar entrega externa sólo después de configurar DNS, certificados y acceso SMTP; registrar por separado cualquier bloqueo del proveedor.
3. **Permisos y revocación:** comprobar propietario/administrador/miembro, concesión y revocación de acceso, expiración, aislamiento entre organizaciones y manejo de una revocación remota pendiente. Verificar cifrado, exportación y restauración con datos de prueba.
4. **Parte descentralizada:** probar Nostr entre dos usuarios/dispositivos y un relay de pruebas, cifrado, reintentos y duplicados. Evaluar el prototipo de permisos y su comportamiento ante revocación o desconexión. Nostr no proporciona por sí mismo una pasarela a direcciones de correo convencionales.
5. **Conclusiones y planeación:** presentar una demostración, escenarios aprobados/fallidos/no ejecutados, limitaciones, dependencias y decisiones abiertas. A partir de esa evidencia, proponer primera versión, fases y estimaciones para revisión con Miguel y Jim.

El cierre de la PoC exige registrar para cada escenario el commit/build, entorno, resultado y evidencia. Un bloqueo o una limitación documentados son resultados válidos de investigación, pero no equivalen a funcionalidad aprobada. Las pruebas locales previas no sustituyen las pruebas en el servidor nuevo.

El foco es [extension #82](https://github.com/ZelfOfficial/zelf-extension/issues/82), con los permisos de [#210](https://github.com/ZelfOfficial/zelf-extension/issues/210) necesarios para evaluar acceso y delegación. Los modelos locales de [#208](https://github.com/ZelfOfficial/zelf-extension/issues/208) pueden evaluarse después de los flujos básicos; la importación de contraseñas de [#209](https://github.com/ZelfOfficial/zelf-extension/issues/209) mantiene su validación independiente. No se consideran los cuatro tickets completados por terminar esta PoC. La prioridad de estabilización de Android e iOS se mantiene.

Las instrucciones siguientes son el procedimiento técnico del entorno experimental y criterios de evaluación. El lanzamiento, la migración de usuarios reales, el dimensionamiento de producción y los plazos definitivos se definirán en la planeación posterior.

## Preparación y arranque

1. Preparar el servidor de pruebas con Docker Compose, IP pública fija y disco persistente. Reservar el dominio de pruebas y `mail.DOMINIO`; confirmar salida TCP 25 y PTR con el proveedor para entrega externa. Las primeras pruebas entre buzones locales pueden ejecutarse antes de habilitar correo externo. Las estimaciones de capacidad de producción deben hacerse después, con el volumen real de buzones.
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

Copiar los nombres de `backend.env.example` al gestor de secretos del backend aislado de la PoC, adaptar la audiencia UCAN al entorno y a su cliente, completar dominio/ID/organización y montar el archivo del token con permisos 0600. El mapeo dominio → organización es configuración del servidor. Una petición del navegador nunca puede elegir un dominio ajeno ni administrar el servidor de correo directamente.

MongoDB debe funcionar como replica set para la recuperación empresarial transaccional. Antes de habilitar tráfico, ejecutar `node deploy/zmail/create-indexes.cjs` desde la raíz del backend con `MONGODB_URI` inyectado por el gestor de secretos. El script verifica el replica set y crea índices sin borrar otros índices. Realizar primero una restauración de prueba en una base vacía.

## Aceptación y respaldo

Probar con dos usuarios de QA: creación, recepción externa, respuesta, enviados, archivo, eliminación, exportación EML/Mbox y restauración de copia cifrada. Inspeccionar almacenamiento para verificar cifrado. Probar acceso de miembro, revocación, renovación y recuperación con un sucesor; no acortar la política en producción. Desconectar la red, redactar y reconectar: comprobar envío único y recuperación del buzón.

Respaldar juntos `/etc/stalwart` y `/var/lib/stalwart` mediante snapshots consistentes o detención breve del servicio; cifrar fuera del servidor y ensayar restauración. Conservar digest y configuración anteriores antes de actualizar; para rollback restaurar una copia compatible, no iniciar binarios viejos contra datos ya migrados.

Referencias oficiales: [Docker](https://stalw.art/docs/install/platform/docker/), [cifrado en reposo](https://stalw.art/docs/encryption/at-rest/), [cuentas JMAP](https://stalw.art/docs/ref/object/account/), [API keys](https://stalw.art/docs/auth/authentication/api-key/). Stalwart se distribuye como servicio independiente con su propia licencia; no se relicencia como código cerrado de Zelf.

## Evidencia local y validación pendiente

El 2026-12-06 se probó Stalwart 1.2.3 real en Docker con dominio aislado `zelf.test`: aprovisionamiento cifrado, reintento idempotente, API keys personales, envío y recepción local, descifrado por el destinatario, archivo, enviados y revocación de contraseña/token. El cliente necesita permitir el descubrimiento en `/jmap/session` bajo el mismo origen, porque Stalwart redirige `/.well-known/jmap` a esa ruta.

Reproducir contra una instancia **local** ya inicializada (nunca con usuarios de producción): `ZMAIL_TEST_STALWART_URL=http://127.0.0.1:18082 ZMAIL_TEST_TOKEN_FILE=/ruta/privada/token ZMAIL_TEST_DOMAIN_ID=ID node --test tests/integration/zmail-stalwart.node.test.cjs`. La extensión incluye `scripts/zmail/check-stalwart.mjs` para recorrer JMAP con dos buzones efímeros. Esa prueba usa un puente de transporte al puerto local; TLS público, CORS y DNS deben verificarse en staging con el dominio real.

Miguel y Jim prepararán el servidor y su acceso; Jim coordinará dominio, TLS/DNS, credenciales y dependencias del backend. Andrés desplegará y ajustará la PoC en ese entorno, y registrará entrega externa, spam/cabeceras/IP, restauración y funcionamiento desde la extensión instalada. El responsable de QA de email se acordará para esta PoC; Henry continúa con QA de Android e iOS. No se ha enviado correo externo ni publicado producción desde este trabajo.

El aprovisionamiento reserva primero una cuenta sin credenciales ni permisos, registra su clave pública en el ámbito correcto y la activa con cifrado. Nunca inicia una cuenta utilizable antes de configurar su cifrado. Revocar un miembro empresarial también intenta revocar sus buzones; cualquier fallo remoto queda como `revocation-pending` para reintento en el panel.
