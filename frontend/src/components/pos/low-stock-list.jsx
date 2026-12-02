// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { Button } from "../ui/button.jsx";
import { Link } from "react-router-dom";
import { cn } from "../../lib/utils.js";
import { TriangleAlert } from "lucide-react";
import { formatNumber } from "../../lib/format.js";
function LowStockList({ products }) {
  return (
    <section className="flex h-full flex-col rounded-2xl border border-border bg-card p-5">
      <div className="flex items-center justify-between">
        <h2 className="flex items-center gap-2 text-[17px] font-medium">
          {"Bajo inventario"}
          <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-primary px-1.5 text-[11px] font-semibold text-primary-foreground">
            {formatNumber(products.length)}
          </span>
        </h2>
        <Button
          asChild={true}
          variant="ghost"
          size="sm"
          className="text-muted-foreground"
        >
          <Link to="/inventario?existencia=reposicion">{"Ver inventario"}</Link>
        </Button>
      </div>
      {products.length === 0 ? (
        <p className="py-10 text-center text-sm text-muted-foreground">
          {"Todo el inventario está en niveles saludables."}
        </p>
      ) : (
        <ul className="mt-3 divide-y divide-border" data-arrow-list>
          {products.slice(0, 10).map((p) => {
            const pct = p.minStock > 0 ? Math.max(4, Math.min(100, Math.round((Math.max(0, p.stock) / p.minStock) * 100))) : 0;
            const out = p.stock <= 0;
            return (
              <li key={p.id} data-arrow-row>
                <Link
                  to={`/inventario?buscar=${encodeURIComponent(p.code)}`}
                  className="-mx-2 flex items-center gap-3 rounded-xl px-2 py-3 transition-colors hover:bg-muted/60"
                  title={`Filtrar ${p.code} en Inventario`}
                >
                  <div
                    className={cn(
                      "flex h-9 w-9 shrink-0 items-center justify-center rounded-xl",
                      out
                        ? "bg-accent text-primary"
                        : "bg-amber-500/10 text-amber-600",
                    )}
                  >
                    <TriangleAlert className="h-4 w-4" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-2">
                      <p className="truncate text-sm font-medium">{p.name}</p>
                      <span
                        className={cn(
                          "shrink-0 text-xs font-semibold tabular-nums",
                          out
                            ? "text-primary"
                            : "text-amber-600 dark:text-amber-400",
                        )}
                      >
                        {formatNumber(p.stock)}
                        {"/"}
                        {formatNumber(p.minStock)}
                      </span>
                    </div>
                    <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className={cn(
                          "h-full rounded-full",
                          out ? "bg-primary" : "bg-amber-500",
                        )}
                        style={{
                          width: `${pct}%`,
                        }}
                      />
                    </div>
                  </div>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
export { LowStockList };
