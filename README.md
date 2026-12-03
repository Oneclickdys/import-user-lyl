# Importador de usuarios · Libros y Libros

Servicio HTTP (Node + Express) que importa usuarios de Libros y Libros desde un CSV a i2c. Es el script de la PR [i2c_v2#657](https://github.com/Oneclickdys/i2c_v2/pull/657) (TAN-8589) convertido en un endpoint con un formulario web, para que el equipo de service desk lo pueda lanzar desde Railway sin tocar la terminal.

La lógica de importación es la misma que la del script original: todo va por HTTP contra i2c (sin acceso a base de datos). Por cada fila:

1. Resuelve el colegio a partir del código de grupo (`data/schoolMap.csv`).
2. Crea el usuario y lo enlaza a sus grupos con `POST /front/school-admin/{schoolGuid}/users` (JWT de admin).
3. Canjea su licencia personal con `POST /users/{guid}/redeem`.

Los duplicados por correo dentro del CSV se saltan (se importa la primera aparición), los errores se registran por fila y la ejecución sigue. Relanzar el mismo CSV no duplica usuarios: los que ya existen se reprocesan (se envía `update: 1`, como en el script original) y el canje de licencia está protegido en el servidor. Ojo: al reprocesarlos se vuelven a enviar la contraseña y el `change_password` del CSV, así que no conviene relanzar un CSV antiguo sobre usuarios que ya han cambiado su contraseña.

## Uso para service desk

1. Abre la URL del servicio en Railway e identifícate con el usuario y contraseña que te hayan dado.
2. Sube el CSV de usuarios y pulsa **Simular importación**. No se escribe nada; verás cuántas filas están listas y cuáles fallan (rol desconocido, grupo sin colegio, fila inválida, duplicados).
3. Si la simulación está bien, marca **Importación real** y pulsa **Importar de verdad**.
4. Al terminar, pulsa **Verificar importación** con el mismo archivo para comprobar usuarios, grupos y licencias.
5. Descarga el informe CSV de cada ejecución si lo necesitas (las ejecuciones se guardan en memoria y se pierden al reiniciar el servicio).

Formato del CSV (por posición, la primera fila es la cabecera; vale separado por comas, punto y coma o tabuladores, en UTF-8, UTF-16 o en el formato que guarda Excel):

| correo | Nombre | Apellido | Rol | grupo ID | Codigo de licencia | contraseña |
|---|---|---|---|---|---|---|
| alumna@colegio.com | Ana | Pérez | Estudiante | 24FvM8 | ABC123 | Inicio.01 |

- **Rol**: `Estudiante`, `Profesor` o `Docente`.
- **grupo ID**: uno o varios códigos separados por comas (entre comillas si el separador es la coma).
- **contraseña**: si va vacía se usa `Inicio.01`.

Hay un ejemplo en [`examples/usuarios-ejemplo.csv`](examples/usuarios-ejemplo.csv). Si el colegio es nuevo y sus grupos no están en `data/schoolMap.csv`, sube también un mapa propio (`code,school_guid`) en el formulario, o actualiza el archivo del repositorio.

## API

Todas las rutas salvo `/health` piden HTTP Basic auth (`APP_USERS`).

| Método | Ruta | Qué hace |
|---|---|---|
| GET | `/health` | Healthcheck público para Railway |
| GET | `/` | Formulario web |
| POST | `/api/import` | Lanza una importación. Multipart: `file` (CSV, obligatorio), `schoolMap` (CSV, opcional), `live` (`1` para escribir; por defecto simulación), `changePassword` (`1`/`0`) |
| POST | `/api/verify` | Lanza una verificación (solo lectura). Multipart: `file`, `schoolMap` opcional |
| GET | `/api/jobs` | Últimas ejecuciones |
| GET | `/api/jobs/:id` | Estado, progreso, recuento y resultados por fila |
| GET | `/api/jobs/:id/report.csv` | Informe por fila |
| GET | `/api/jobs/:id/duplicates.csv` | Filas saltadas por correo duplicado |
| POST | `/api/jobs/:id/cancel` | Cancela una ejecución en curso |

Los errores del archivo subido (no es CSV, comillas sin cerrar, mapa vacío, demasiado grande) responden `400` con un mensaje legible. En los informes descargados, las celdas que empiezan por `=`, `+`, `-` o `@` llevan un apóstrofo delante para que Excel no las ejecute como fórmula (los informes del CLI se escriben igual que en el script original). Los `POST` que llegan desde otro sitio web (`Sec-Fetch-Site: cross-site`) se rechazan con `403`.

Las ejecuciones son asíncronas: `POST` responde `202` con el `id` y se consulta con `GET /api/jobs/:id`. Con `?wait=1` el `POST` espera a que termine y devuelve el resultado completo. Solo corre una ejecución a la vez (`409` si ya hay una en curso). `POST /api/jobs/:id/cancel` (o el botón *Cancelar ejecución* del formulario) la detiene: las filas en curso terminan y el resto queda como `not-processed`.

Si i2c no responde a tiempo al crear un usuario, la fila sale como `create-unknown`: puede que i2c sí lo haya creado, así que relanza el CSV y verifica.

```bash
# Simulación
curl -u servicedesk:PASS -F file=@usuarios.csv "https://<servicio>.up.railway.app/api/import?wait=1"
# Importación real
curl -u servicedesk:PASS -F file=@usuarios.csv -F live=1 "https://<servicio>.up.railway.app/api/import?wait=1"
# Verificación
curl -u servicedesk:PASS -F file=@usuarios.csv "https://<servicio>.up.railway.app/api/verify?wait=1"
```

## Despliegue en Railway

1. Crea un servicio desde este repositorio. `railway.json` ya define el arranque (`npm start`), el healthcheck (`/health`) y la política de reinicio. Railway detecta Node y ejecuta `npm install`.
2. Configura las variables:

| Variable | Obligatoria | Descripción |
|---|---|---|
| `APP_USERS` | Sí | Usuarios del formulario, `usuario:contraseña` separados por comas (la contraseña no puede contener comas). Sin ella el servicio no arranca. |
| `ADMIN_EMAIL` + `ADMIN_PASSWORD` | Sí (o `ADMIN_TOKEN`) | Admin de i2c. El servicio hace login en cada ejecución, así el token nunca caduca a mitad. |
| `ADMIN_TOKEN` | Alternativa | JWT de admin fijo (caduca). |
| `BASE_URL` | No | Servidor i2c. Por defecto `https://lyl.oneclick.es`. |
| `IMPORT_CONCURRENCY` | No | Filas en paralelo, de 1 a 10. Por defecto 1 (igual que el script original). |
| `CHANGE_PASSWORD` | No | Valor por defecto del check "obligar a cambiar la contraseña": `1` (por defecto) o `0`. |
| `HTTP_TIMEOUT_SECONDS` | No | Timeout por llamada a i2c. Por defecto 60. |
| `MAX_UPLOAD_MB` | No | Tamaño máximo del CSV. Por defecto 5. |
| `SCHOOL_MAP_PATH` | No | Ruta a otro mapa grupo → colegio. |

3. Genera un dominio público en *Settings → Networking* y pásale la URL y las credenciales a service desk.

Mantén una sola réplica: las ejecuciones viven en la memoria del proceso. Si el servicio se reinicia a mitad de una importación real, relanza el mismo CSV y verifica después (los usuarios ya creados no se duplican).

### Sobre `IMPORT_CONCURRENCY`

Con 1, cada fila espera a la anterior (dos llamadas a i2c por usuario), como el script original. Subirlo a 3–5 acelera bastante los CSV grandes. Pruébalo primero con un colegio pequeño y vigila que i2c no devuelva errores por carga.

## Desarrollo

```bash
npm install
cp .env.example .env   # rellena las credenciales de i2c
npm run dev            # arranca sin auth en http://localhost:3000
npm test               # tests (Jest)
```

Los scripts de línea de comandos del original siguen disponibles:

```bash
npm run import -- usuarios.csv [schoolMap.csv] [--live]
npm run verify -- usuarios.csv [schoolMap.csv]
```

### Estructura

- `server.js`: arranque del servicio.
- `lib/app.js`: rutas Express, auth básica y subida de archivos.
- `lib/importRunner.js`, `lib/verifyRunner.js`: la importación y la verificación (portadas de `import-librosylibros.js` y `verify-librosylibros.js`), sin E/S propia.
- `lib/librosylibrosImport.js`, `lib/librosylibrosHttp.js`, `lib/librosylibrosVerify.js`: los módulos de la PR original, con dos añadidos en el parseo (separador `;` y columnas vacías de sobra al final).
- `lib/jobs.js`: cola en memoria de ejecuciones.
- `public/index.html`: formulario para service desk.
- `data/schoolMap.csv`: mapa código de grupo → colegio (copiado de la PR).
