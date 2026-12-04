# Importador de usuarios · Libros y Libros

Servicio HTTP (Node + Express) que importa usuarios de Libros y Libros desde CSV a i2c. Parte del script de la PR [i2c_v2#657](https://github.com/Oneclickdys/i2c_v2/pull/657) (TAN-8589), convertido en una página de administración para que el equipo de service desk lance las importaciones desde Railway sin tocar la terminal. Se entra con Google, solo con cuentas del dominio de la empresa.

La lógica de importación es la misma que la del script original: todo va por HTTP contra i2c (sin acceso a base de datos). Antes de tocar ninguna fila, pregunta a i2c el colegio de cada código de grupo del CSV (ver *De dónde sale el colegio*). Después, por cada fila:

1. Crea el usuario y lo enlaza a sus grupos con `POST /front/school-admin/{schoolGuid}/users` (JWT de admin).
2. Canjea su licencia personal con `POST /users/{guid}/redeem`.

Los duplicados por correo se saltan (se importa la primera aparición), los errores se registran por fila y la ejecución sigue. Relanzar el mismo CSV no duplica usuarios: los que ya existen se reprocesan (se envía `update: 1`, como en el script original) y el canje de licencia está protegido en el servidor. Ojo: al reprocesarlos se vuelven a enviar la contraseña y el `change_password` del CSV, así que no conviene relanzar un CSV antiguo sobre usuarios que ya han cambiado su contraseña.

## Uso para service desk

Abre la URL del servicio y pulsa **Entrar con Google** con tu cuenta de la empresa. La página tiene tres pestañas.

**Importar**

1. Elige uno o varios CSV de usuarios. Varios archivos se procesan juntos como una sola ejecución; el informe dice de qué archivo es cada fila y los correos repetidos entre archivos cuentan como duplicados.
2. Pulsa **Simular importación**. No se escribe nada; verás cuántas filas están listas y cuáles fallan (rol desconocido, grupo sin colegio, fila inválida, duplicados).
3. Si la simulación está bien, marca **Importación real** y pulsa **Importar de verdad**.
4. Al terminar, pulsa **Verificar importación** con los mismos archivos para comprobar usuarios, grupos y licencias.
5. Descarga el informe CSV si lo necesitas. Una ejecución en curso se puede cancelar.

**Historial**: todas las ejecuciones, quién las lanzó, con qué archivos y su resultado. Desde aquí se reabre cualquier ejecución y se descarga su informe.

**Configuración**

- *Usuarios en paralelo* (1 por defecto, igual que el script original; hasta 10).
- *Tiempo máximo por llamada a i2c*.
- *Obligar a cambiar la contraseña en el primer acceso* (valor por defecto de la casilla al importar).
- Datos de conexión de solo lectura (servidor i2c, admin configurado, dominio permitido, si hay guardado en disco).

Cada cambio guarda quién lo hizo y cuándo. La configuración no se puede cambiar mientras hay una ejecución en curso.

### De dónde sale el colegio

No hay mapa de grupos a colegios: el colegio sale siempre de i2c. Antes de procesar las filas, el servicio pregunta a i2c el colegio de los códigos de grupo distintos del CSV con `GET /schools-groups?code=<código>,<código>,...` (token admin), en lotes de 100 códigos por petición: un CSV con 40 grupos es una sola llamada. Solo se aceptan coincidencias exactas del código, mayúsculas y tildes incluidas, como compara i2c (la columna `school_groups.code` es `utf8_bin`). Si i2c no conoce el código, o el código está en varios colegios, esas filas salen como `school-not-mapped` con el motivo (`group-code-not-found-in-i2c`, `group-code-in-several-schools(...)`; si i2c devolviera más de 10.000 grupos para un lote, sus códigos salen como `too-many-results-in-i2c`). Si una fila tiene varios códigos, todos tienen que estar en i2c y en el mismo colegio; si no, la fila no se importa (`groups-in-several-schools(...)`), porque i2c enlaza los grupos por código sin mirar el colegio. Los códigos con caracteres raros no se envían (`invalid-group-code`). Si i2c falla al responder, la ejecución se para antes de escribir nada. La simulación y la verificación también hacen esta consulta (solo lectura).

Necesita que el i2c al que apunta `BASE_URL` tenga el arreglo de `GET /schools-groups` de i2c_v2 (PR 964) y que el admin configurado sea admin editorial: sin el arreglo, esa ruta responde con error y la ejecución se para con un mensaje que lo explica.


### Formato del CSV

Por posición, la primera fila es la cabecera. Vale separado por comas, punto y coma o tabuladores, en UTF-8, UTF-16 o en el formato que guarda Excel.

| correo | Nombre | Apellido | Rol | grupo ID | Codigo de licencia | contraseña |
|---|---|---|---|---|---|---|
| alumna@colegio.com | Ana | Pérez | Estudiante | 24FvM8 | ABC123 | Inicio.01 |

- **Rol**: `Estudiante`, `Profesor` o `Docente`.
- **grupo ID**: uno o varios códigos separados por comas (entre comillas si el separador es la coma).
- **contraseña**: si va vacía se usa `Inicio.01`.

Hay un ejemplo en [`examples/usuarios-ejemplo.csv`](examples/usuarios-ejemplo.csv).

## Acceso

- **Página web**: login con Google (OpenID Connect). Solo entran cuentas de Google Workspace con el correo verificado de un dominio de `ALLOWED_DOMAINS` (por defecto `oneclick.es`). Una cuenta personal de Google creada con un correo de la empresa no entra. La sesión va en una cookie firmada `HttpOnly`/`SameSite=Lax` que dura `SESSION_TTL_HOURS` (12 h por defecto). Las sesiones no se guardan en el servidor: *Salir* borra la cookie del navegador, pero una copia de esa cookie seguiría valiendo hasta que caduque. Para cerrar todas las sesiones a la vez, cambia `SESSION_SECRET`.
- **API y scripts**: HTTP Basic con `APP_USERS` sigue funcionando a la vez, para `curl` o automatizaciones. Es opcional si hay Google.

Si solo se configura `APP_USERS` (sin Google), la página usa el diálogo de usuario y contraseña del navegador, como en la primera versión.

## API

Todas las rutas salvo `/health`, `/login`, `/auth/*`, `/logout` y `/api/auth-info` piden sesión de Google o HTTP Basic (`APP_USERS`).

| Método | Ruta | Qué hace |
|---|---|---|
| GET | `/health` | Healthcheck público para Railway |
| GET | `/` | Página de administración |
| GET | `/login`, `/auth/google`, `/auth/google/callback` | Login con Google |
| POST | `/logout` | Cierra la sesión |
| GET | `/api/me` | Usuario actual |
| GET | `/api/config` | Resumen de configuración (compatibilidad con la primera versión) |
| POST | `/api/import` | Lanza una importación. Multipart: `file` (uno o varios CSV, hasta 20), `live` (`1` para escribir; por defecto simulación), `changePassword` (`1`/`0`) |
| POST | `/api/verify` | Lanza una verificación (solo lectura). Multipart: `file` (uno o varios) |
| GET | `/api/jobs` | Historial de ejecuciones |
| GET | `/api/jobs/:id` | Estado, progreso, recuento y resultados por fila |
| POST | `/api/jobs/:id/cancel` | Cancela una ejecución en curso |
| GET | `/api/jobs/:id/report.csv` | Informe por fila (con columna `file` si hubo varios archivos) |
| GET | `/api/jobs/:id/duplicates.csv` | Filas saltadas por correo duplicado |
| GET / PUT | `/api/settings` | Lee o cambia `concurrency`, `httpTimeoutSeconds` y `defaultChangePassword` (JSON) |
| POST | `/api/settings/reset` | Vuelve a los valores de las variables de entorno |

Las ejecuciones son asíncronas: `POST` responde `202` con el `id` y se consulta con `GET /api/jobs/:id`. Con `?wait=1` el `POST` espera a que termine y devuelve el resultado completo. Solo corre una ejecución a la vez (`409` si ya hay una en curso). Cancelar deja terminar las filas en curso y marca el resto como `not-processed`.

Si i2c no responde a tiempo al crear un usuario, la fila sale como `create-unknown`: puede que i2c sí lo haya creado, así que relanza el CSV y verifica.

Los errores del archivo subido (no es CSV, comillas sin cerrar, demasiado grande) responden `400` con un mensaje legible que nombra el archivo. En los informes descargados, las celdas que empiezan por `=`, `+`, `-` o `@` llevan un apóstrofo delante para que Excel no las ejecute como fórmula. Las escrituras (`POST`/`PUT`) que llegan desde otro sitio web o desde otro subdominio (`Sec-Fetch-Site: cross-site`/`same-site`, o una cabecera `Origin` que no es la del servicio) se rechazan con `403`; `curl` y los scripts no envían esas cabeceras y no se ven afectados.

```bash
# Simulación con dos archivos
curl -u servicedesk:PASS -F file=@colegio-a.csv -F file=@colegio-b.csv "https://<servicio>.up.railway.app/api/import?wait=1"
# Importación real
curl -u servicedesk:PASS -F file=@usuarios.csv -F live=1 "https://<servicio>.up.railway.app/api/import?wait=1"
# Verificación
curl -u servicedesk:PASS -F file=@usuarios.csv "https://<servicio>.up.railway.app/api/verify?wait=1"
```

## Despliegue en Railway

1. Crea un servicio desde este repositorio. `railway.json` ya define el arranque (`npm start`), el healthcheck (`/health`) y la política de reinicio.
2. Genera un dominio público en *Settings → Networking*.
3. Añade un **volumen** al servicio (por ejemplo montado en `/data`) y pon `DATA_DIR=/data`. Sin volumen, la configuración y el historial se pierden en cada redespliegue (la página lo avisa).
4. Crea el cliente OAuth de Google:
   1. En [Google Cloud Console](https://console.cloud.google.com/), dentro de un proyecto de la organización, ve a *APIs y servicios → Pantalla de consentimiento de OAuth* y elige tipo **Interno**. Así Google ya solo deja entrar a cuentas de la organización, además del filtro de la app.
   2. En *Credenciales → Crear credenciales → ID de cliente de OAuth*, elige *Aplicación web*.
   3. En *URI de redireccionamiento autorizados* pon `https://<tu-dominio-de-railway>/auth/google/callback` (y la equivalente si usáis también un dominio propio).
   4. Copia el ID y el secreto en `GOOGLE_CLIENT_ID` y `GOOGLE_CLIENT_SECRET`.
5. Configura las variables:

| Variable | Obligatoria | Descripción |
|---|---|---|
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Sí (o `APP_USERS`) | Cliente OAuth de Google para el login de la página. |
| `SESSION_SECRET` | Con Google | Clave para firmar las sesiones, 32 caracteres o más (`openssl rand -hex 32`). Cambiarla cierra todas las sesiones. |
| `ALLOWED_DOMAINS` | No | Dominios que pueden entrar, separados por comas. Por defecto `oneclick.es`. |
| `PUBLIC_URL` | No | URL pública del servicio, para fijar la URL de vuelta de Google. Sin ella se deduce de cada petición, así que funciona tanto con el dominio `*.up.railway.app` como con uno propio si registras la URL de vuelta de cada uno en Google Cloud. |
| `SESSION_TTL_HOURS` | No | Duración de la sesión. Por defecto 12. |
| `APP_USERS` | No (o Google) | Acceso por HTTP Basic para scripts: `usuario:contraseña` separados por comas (la contraseña no puede contener comas). |
| `ADMIN_EMAIL` + `ADMIN_PASSWORD` | Sí (o `ADMIN_TOKEN`) | Admin de i2c. El servicio hace login en cada ejecución, así el token nunca caduca a mitad. |
| `ADMIN_TOKEN` | Alternativa | JWT de admin fijo (caduca). |
| `BASE_URL` | No | Servidor i2c. Por defecto `https://lyl.oneclick.es`. |
| `DATA_DIR` | Recomendada | Carpeta del volumen para la configuración y el historial. |
| `JOB_RETENTION_DAYS` | No | Días que se guarda el historial (con sus informes). Por defecto 30. |
| `IMPORT_CONCURRENCY`, `HTTP_TIMEOUT_SECONDS`, `CHANGE_PASSWORD` | No | Valores por defecto de la pestaña Configuración (1, 60 y 1). |
| `MAX_UPLOAD_MB` | No | Tamaño máximo de cada CSV. Por defecto 5. |

El servicio no arranca sin ningún acceso configurado, con `SESSION_SECRET` corto o ausente si hay Google, o con solo una de las dos variables de Google. Si `DATA_DIR` no se puede escribir (volumen sin montar o de solo lectura), arranca igualmente guardando solo en memoria y lo avisa en el log y en la página.

Mantén **una réplica**: la cola de ejecuciones vive en el proceso. Si el servicio se reinicia a mitad de una importación real, la ejecución aparece en el historial como interrumpida; relanza los mismos CSV y verifica después (los usuarios ya creados no se duplican).

El historial guardado en el volumen incluye correos y nombres de los informes; se borra solo pasados `JOB_RETENTION_DAYS`. Los CSV subidos no se guardan.

## Desarrollo

```bash
npm install
cp .env.example .env   # rellena las credenciales de i2c
npm run dev            # arranca sin auth en http://localhost:3000
npm test               # tests (Jest)
```

Los scripts de línea de comandos del original siguen disponibles:

```bash
npm run import -- usuarios.csv [--live]
npm run verify -- usuarios.csv
```

### Estructura

- `server.js`: arranque y comprobación de la configuración.
- `lib/app.js`: rutas Express, subida de archivos, ejecuciones y configuración.
- `lib/auth.js`, `lib/googleAuth.js`, `lib/session.js`: login con Google, sesiones firmadas y HTTP Basic.
- `lib/settings.js`: configuración editable, guardada en `DATA_DIR`.
- `lib/schoolLookup.js`: consulta en i2c del colegio de cada código de grupo.
- `lib/jobs.js`: cola de ejecuciones, persistida en `DATA_DIR/jobs`.
- `lib/importRunner.js`, `lib/verifyRunner.js`, `lib/sources.js`: la importación y la verificación (portadas de `import-librosylibros.js` y `verify-librosylibros.js`), sin E/S propia, para uno o varios CSV.
- `lib/librosylibrosImport.js`, `lib/librosylibrosHttp.js`, `lib/librosylibrosVerify.js`: los módulos de la PR original, con añadidos en el parseo (separadores `;` y tabulador, filas vacías, columnas vacías de sobra).
- `public/index.html`, `public/login.html`: página de administración y de login.
