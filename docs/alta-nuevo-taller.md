# Guía para dar de alta un nuevo taller (Marca blanca · Opción B)

Cada taller opera con **aislamiento total**:
- Su propia base de datos en **Supabase** (nunca comparte datos con Repuestos Félix ni con otros talleres).
- Su propio **Cloudflare Worker + Hyperdrive** (URL web/PWA independiente).
- Su propio **instalador Windows firmado** con su nombre, ícono, carpeta local (`%LOCALAPPDATA%\<DataFolder>\POS`), SQLite independiente y canal de actualizaciones propio.
- Su propia configuración editable en vivo desde **Configuración → Negocio** (nombre comercial, RNC, teléfono, correo, dirección, fórmulas, ITBIS y NCF).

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
pnpm usuarios:crear -Client taller-ejemplo -Usuario dueno -Rol dueno
```

*(El dueño luego puede crear cajeros directamente desde **Configuración → Usuarios** dentro del POS).*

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
