// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { cn } from "../../lib/utils.js";
import { Wrench } from "lucide-react";
import { usePosStore } from "../../data/pos-context.jsx";
import { resolveBrand } from "../../lib/brand.js";
function BrandLogo({ className, compact = false }) {
  const store = usePosStore();
  const brand = resolveBrand(store?.settings?.business);
  return (
    <div className={cn("flex items-center gap-2.5", className)}>
      <div className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-primary text-primary-foreground shadow-sm">
        <Wrench className="h-[18px] w-[18px] -rotate-45" strokeWidth={2.4} />
      </div>
      {!compact && (
        <div className="min-w-0 leading-tight">
          <p className="truncate text-[15px] font-extrabold uppercase tracking-tight text-foreground">
            {brand.logoPrefix}
            <span className="text-primary">{brand.logoAccent}</span>
          </p>
          {brand.phone && (
            <p className="truncate text-[11px] font-medium text-muted-foreground">
              {brand.phone}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
export { BrandLogo };
