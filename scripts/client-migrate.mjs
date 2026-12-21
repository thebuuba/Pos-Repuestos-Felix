import pg from 'pg';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { databaseConfig } from '../src/db/config.js';
import { migrateDatabase } from '../src/db/migrations.js';
import { loadClientProfile } from './client-profile.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));

async function main() {
  const profile = await loadClientProfile();
  const envFile = path.resolve(ROOT, profile.worker.envFile);
  if (!existsSync(envFile)) {
    throw new Error(`Falta el archivo de variables de entorno: ${envFile}`);
  }
  process.loadEnvFile(envFile);
  const extraMigrationsEnv = path.join(path.dirname(envFile), '.env.migrations');
  if (existsSync(extraMigrationsEnv)) process.loadEnvFile(extraMigrationsEnv);

  const connectionString = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  if (!connectionString || connectionString.includes('REEMPLAZAR')) {
    throw new Error(`Configura DATABASE_URL o MIGRATION_DATABASE_URL real en ${envFile} antes de migrar.`);
  }

  const pool = new pg.Pool(databaseConfig({ ...process.env, DATABASE_URL: connectionString }));
  try {
    const applied = await migrateDatabase(pool);
    console.log(applied.length
      ? `[${profile.slug}] Migraciones aplicadas: ${applied.join(', ')}`
      : `[${profile.slug}] La base de datos ya estaba actualizada.`);

    // En bases recién creadas para otro taller, sustituye el nombre por defecto de la migración inicial
    // solo si todavía no se ha cambiado ni registrado ninguna venta.
    if (!profile.isDefault) {
      const { rows } = await pool.query(
        `SELECT c.empresa, c.tel, (SELECT COUNT(*)::int FROM ventas) AS ventas_count
         FROM configuracion c WHERE c.id = 1`,
      );
      const current = rows[0];
      if (current && current.empresa === 'REPUESTOS FELIX' && current.ventas_count === 0) {
        await pool.query(
          `UPDATE configuracion
           SET empresa = $1,
               tel = CASE WHEN $2 <> '' THEN $2 ELSE tel END
           WHERE id = 1`,
          [profile.brand.name.toUpperCase(), profile.brand.phone],
        );
        console.log(`[${profile.slug}] Nombre comercial inicial actualizado a «${profile.brand.name}».`);
      }
    }
  } finally {
    await pool.end();
  }
}

main().catch(error => {
  console.error('No se pudo migrar la base del taller:', error.message || error.code || error.name);
  process.exitCode = 1;
});
