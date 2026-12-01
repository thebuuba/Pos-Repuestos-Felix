-- Ajuste o descuento global en facturas de compra (ej. descuentos de temporada/Black Friday o diferencias con factura física).
-- Conserva intacto el costo unitario normal del catálogo mientras registra el total real a pagar.

ALTER TABLE public.compras
  ADD COLUMN IF NOT EXISTS subtotal numeric(14,2) CHECK(subtotal IS NULL OR subtotal BETWEEN 0 AND 999999999999.99),
  ADD COLUMN IF NOT EXISTS ajuste numeric(14,2) NOT NULL DEFAULT 0 CHECK(ajuste BETWEEN -999999999999.99 AND 999999999999.99),
  ADD COLUMN IF NOT EXISTS nota_ajuste text NOT NULL DEFAULT '' CHECK(length(nota_ajuste) <= 200);

UPDATE public.compras SET subtotal = total WHERE subtotal IS NULL;

ALTER TABLE public.compras
  ALTER COLUMN subtotal SET DEFAULT 0,
  ALTER COLUMN subtotal SET NOT NULL,
  DROP CONSTRAINT IF EXISTS compras_total_ajuste_check,
  ADD CONSTRAINT compras_total_ajuste_check CHECK (subtotal + ajuste = total AND total >= 0);
