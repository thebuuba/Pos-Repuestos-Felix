// Sonda única de capacidades de esquema contra pg_catalog (reemplaza 6-7 consultas secuenciales a information_schema).
export async function readSchemaCapabilities(client) {
  const row = (await client.query(`
    SELECT
      EXISTS(
        SELECT 1 FROM pg_catalog.pg_attribute
        WHERE attrelid = to_regclass('public.compras') AND attname = 'ajuste' AND NOT attisdropped
      ) AS with_adj,
      EXISTS(
        SELECT 1 FROM pg_catalog.pg_attribute
        WHERE attrelid = to_regclass('public.configuracion') AND attname = 'pin_edicion_hash' AND NOT attisdropped
      ) AS with_pin,
      (to_regclass('public.bitacora_actividad') IS NOT NULL) AS with_audit,
      (to_regclass('public.compras_espera') IS NOT NULL) AS with_held_purchases,
      EXISTS(
        SELECT 1 FROM pg_catalog.pg_attribute
        WHERE attrelid = to_regclass('public.abonos_cuentas') AND attname = 'ajuste_centavos' AND NOT attisdropped
      ) AS with_account_v18,
      (to_regclass('public.devoluciones_compra') IS NOT NULL) AS with_purchase_returns,
      EXISTS(
        SELECT 1 FROM pg_catalog.pg_attribute
        WHERE attrelid = to_regclass('public.ventas') AND attname = 'referencia_pago' AND NOT attisdropped
      ) AS with_sale_pay_ref
  `)).rows[0] || {};
  return {
    withAdj: Boolean(row.with_adj),
    withPin: Boolean(row.with_pin),
    withAudit: Boolean(row.with_audit),
    withHeldPurchases: Boolean(row.with_held_purchases),
    withAccountV18: Boolean(row.with_account_v18),
    withPurchaseReturns: Boolean(row.with_purchase_returns),
    withSalePayRef: Boolean(row.with_sale_pay_ref),
  };
}
