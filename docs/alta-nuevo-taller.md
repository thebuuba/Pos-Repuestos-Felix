# Guía para dar de alta un nuevo taller (Marca blanca · Opción B)

Cada taller opera con **aislamiento total**:
- Su propia base de datos en **Supabase** (nunca comparte datos con Repuestos Félix ni con otros talleres).
- Su propio **Cloudflare Worker + Hyperdrive** (URL web/PWA independiente).
- Su propio **instalador Windows firmado** con su nombre, ícono, carpeta local (`%LOCALAPPDATA%\<DataFolder>\POS`), SQLite independiente y canal de actualizaciones propio.
- Su propia configuración editable en vivo desde **Configuración → Negocio** (nombre comercial, RNC, teléfono, correo, dirección, **color principal del sistema en modo claro y oscuro**, fórmulas, ITBIS y NCF).

> **Seguridad:** la carpeta `clients/<slug>/` está ignorada automáticamente en `.gitignore` (solo `clients/repuestos-felix/` y `clients/_template/` se conservan en Git). Nunca subas credenciales, `.env.supabase` ni llaves `.key` de clientes al repositorio.

---

## Paso 1 — Crear el perfil del nuevo taller

```powershell
pnpm cliente:nuevo -- --slug taller-ejemplo --name "Taller Ejemplo" --short "Ejemplo POS" --phone "809-555-0100" --repo "tu-org/pos-taller-ejemplo"
```

Esto crea:
- `clients/taller-ejemplo/profile.json`
- `clients/taller-ejemplo/.env.supabase` (con `POS_SESSION_SECRET` generado aleatoriamente)
- `clients/taller-ejemplo/icons/` (opcional: coloca aquí `icon.ico`, `icon-192.png`, `icon-512.png`, `maskable-512.png`, `apple-touch-icon.png` si el taller tiene ícono propio; si se deja vacío, usa el ícono neutro de llave).

---

## Paso 2 — Crear su proyecto de Supabase y migrar tablas limpias

1. Crea un proyecto nuevo en Supabase (región cercana, ej. US East).
2. Copia `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`, `DATABASE_URL` y `MIGRATION_DATABASE_URL` en `clients/taller-ejemplo/.env.supabase`.
3. Pon el `supabaseProjectRef` en `clients/taller-ejemplo/profile.json`.
4. Ejecuta las migraciones (crea todas las tablas limpias y cambia el nombre comercial inicial al nombre del taller):

```powershell
pnpm cliente:migrar -- --client taller-ejemplo
```

---

## Paso 3 — Crear el usuario dueño del taller

```powershell
pnpm usuarios:crear -- --client taller-ejemplo --usuario dueno --rol dueno
```

*(Funciona en Windows, Mac y Linux. El dueño luego puede crear cajeros directamente desde **Configuración → Usuarios** dentro del POS).*

---

## Paso 4 — Configurar Hyperdrive y desplegar su Worker (Web + PWA)

1. Crea una configuración de Hyperdrive en Cloudflare apuntando al PostgreSQL del nuevo Supabase:
   ```powershell
   pnpm exec wrangler hyperdrive create taller-ejemplo-db --connection-string="<DATABASE_URL_DEL_TALLER>"
   ```
2. Copia `accountId`, `hyperdriveId` y `publicOrigin` (`https://taller-ejemplo-pos.<subdominio>.workers.dev` o su dominio propio) en `clients/taller-ejemplo/profile.json`.
3. Despliega su Worker:
   ```powershell
   pnpm deploy:worker -- --client taller-ejemplo
   ```

---

## Paso 5 — Generar su llave de firma y compilar su instalador Windows

1. Genera una llave Tauri exclusiva para ese taller (solo la primera vez):
   ```powershell
   pnpm exec tauri signer generate -w "$env:USERPROFILE\.tauri\taller-ejemplo.key"
   ```
   - Guarda la contraseña (si usaste una) en `%USERPROFILE%\.tauri\taller-ejemplo.pass`.
   - Pega la clave pública (`.key.pub`) en `windows.updaterPubkey` dentro de `clients/taller-ejemplo/profile.json`.
2. Crea el repositorio de GitHub para los releases del taller (ej. `tu-org/pos-taller-ejemplo`, puede ser público solo para releases binarios sin código fuente) y ponlo en `windows.githubRepo`.
3. Compila el instalador firmado del taller:
   ```powershell
   pnpm build:windows -Client taller-ejemplo
   ```
   Genera en `dist/releases/taller-ejemplo/`:
   - `Taller-Ejemplo-<versión>-windows-x64-setup.exe`
   - `.sig`, `SHA256.txt` y `latest.json`
4. Publica el release para que las PCs del taller reciban actualizaciones automáticas:
   ```powershell
   pnpm release:windows -Client taller-ejemplo
   ```

---

## Garantía para Repuestos Félix

Todos los comandos sin `-Client` / `--client` siguen usando automáticamente `clients/repuestos-felix/profile.json`:
- `pnpm build`
- `pnpm deploy:worker`
- `pnpm build:windows`
- `pnpm release:windows`
- `pnpm usuarios:crear -Usuario ...`

---

## Operación diaria, actualizaciones y respaldos importantes

### 1. Un solo código fuente para todos los talleres
No existe un repositorio de código por cliente. Toda mejora o corrección se desarrolla y prueba **una sola vez** en este repositorio y luego se publica hacia los talleres que decidas actualizar:

```bash
# Solo si la nueva versión agregó archivos .sql nuevos en supabase/migrations/:
pnpm cliente:migrar -- --client <slug>

# Desplegar Web / PWA (lee automáticamente clients/<slug>/.env.cloudflare si existe):
pnpm deploy:worker -- --client <slug>

# Compilar y publicar actualización automática de Windows:
# - Desde Windows local:
pnpm build:windows -Client <slug>
pnpm release:windows -Client <slug>

# - Desde Mac, Linux o cualquier equipo (compila y firma en GitHub Actions Windows):
pnpm release:windows:sync-secrets   # solo cuando agregues o cambies un taller/llave
pnpm release:windows:nube -- --client <slug>
```

### 2. Respaldo obligatorio fuera de Git (llaves y perfiles)
Por seguridad, ni las llaves de firma de Windows ni los archivos `.env` / perfiles privados de clientes se guardan en Git:
- `%USERPROFILE%\.tauri\` (`<slug>.key`, `<slug>.key.pub`, `<slug>.pass`)
- `clients\<slug>\` (`profile.json`, `.env.supabase`, `icons\`)
- `.env*` privados en la raíz (para el taller principal)

**Regla crítica:** conserva siempre una copia actualizada de esas carpetas fuera del repositorio (por ejemplo, en una carpeta privada sincronizada en la nube como `OneDrive\Documentos\Respaldo-Privado-POS\` **y** en una memoria USB o gestor de contraseñas). Si se pierde `<slug>.key`, las computadoras Windows que ya tengan instalado el POS no podrán recibir actualizaciones automáticas firmadas y habría que reinstalar manualmente.

### 3. Por qué los repositorios de Releases en GitHub pueden ser públicos
El repositorio `pos-<slug>` en GitHub **no contiene código fuente, ni credenciales, ni datos del negocio**. Solo aloja el instalador compilado (`.exe`), su firma `.sig`, `SHA256.txt` y `latest.json` para que el actualizador gratuito de Tauri funcione sin tokens privados.

### 4. Plan gratuito de Supabase (pausa por inactividad)
En el plan gratuito de Supabase, un proyecto que pasa **7 días seguidos sin actividad** se pausa automáticamente y requiere reactivación manual (*Restore*) desde el panel de Supabase. Si un taller opera a diario se mantiene activo; para talleres de pago que dependen del sistema de forma continua, considerar pasar su proyecto a Supabase Pro.

### 5. Consejo al crecer a varios talleres (Cloudflare)
Aunque cada cliente puede tener su propia cuenta de Cloudflare, cuando administres varios talleres resulta mucho más ágil alojar los Workers de tus clientes dentro de **una sola cuenta de Cloudflare del administrador** (manteniendo las bases de datos de Supabase completamente separadas por cliente). Así puedes desplegar actualizaciones a múltiples talleres con un único API token.

### 6. Control centralizado de licencias (solo talleres externos; Repuestos Félix siempre excluido)
Cada taller externo puede vincularse a tu servidor central de licencias con pases firmados Ed25519:
- **Invisible** mientras la licencia esté activa.
- **Repuestos Félix** queda excluido permanentemente (`license.enabled: false`).
- Funciona en **Web, PWA y Windows offline** (con días de gracia configurables y protección contra atrasar el reloj del equipo).

```powershell
# 1. Crear llave maestra local (una sola vez; respaldar %USERPROFILE%\.tauri\license-master.key):
pnpm licencia init

# 2. Desplegar el servidor central en tu cuenta de Cloudflare (una sola vez):
pnpm licencia deploy-server

# 3. Activar/renovar un taller y vincular su perfil:
pnpm licencia activar <slug> --hasta 2027-02-28 --gracia 5 --contacto "WhatsApp 809-xxx-xxxx" --configurar

# 4. Suspender un taller al instante:
pnpm licencia suspender <slug> --contacto "WhatsApp 809-xxx-xxxx"

# 5. Ver estado y firma en vivo:
pnpm licencia ver <slug>
```

### 7. Checklist rápido al entregar un taller nuevo
1. Instalar el `.exe` en la computadora Windows del taller y verificar arranque + sincronización.
2. Iniciar sesión con el usuario dueño creado y **cambiar de inmediato la contraseña inicial** en **Configuración → Mi cuenta**.
3. Completar teléfono, RNC, dirección, pie de ticket y **Color del sistema** en **Configuración → Negocio**.
4. Configurar impresora térmica / gaveta (si aplica) y crear cuentas adicionales en **Configuración → Usuarios**.
5. Probar una venta real y verificar operación sin internet y reconexión.
