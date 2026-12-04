// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { cn } from "../../lib/utils.js";
import { Link } from "react-router-dom";
import { ArrowUpRight } from "lucide-react";
import { MoneyDisplay } from "./money-display.jsx";
import { formatNumber } from "../../lib/format.js";
import { TrendingUp } from "lucide-react";
import { TrendingDown } from "lucide-react";
function StatCard({
  title,
  value,
  format = "money",
  change,
  footer,
  to = "/",
  highlight = false,
  scrollableValue = false,
  compact = false,
}) {
  const positive = (change ?? 0) >= 0;
  return (
    <div
      className={cn(
        "flex flex-col rounded-2xl border transition-shadow hover:shadow-md",
        compact ? "px-4 py-3" : "p-5",
        scrollableValue && "min-w-0",
        highlight
          ? "border-primary bg-primary text-primary-foreground"
          : "border-border bg-card",
      )}
    >
      <div className={cn("flex justify-between gap-2", compact ? "items-center" : "items-start gap-3")}>
        <p
          className={cn(
            "font-medium",
            compact ? "text-[13px] leading-tight" : "text-[15px]",
            highlight ? "text-primary-foreground/85" : "text-foreground",
          )}
        >
          {title}
        </p>
        <Link
          to={to}
          aria-label={`Ver ${title}`}
          className={cn(
            "flex shrink-0 items-center justify-center rounded-full transition-colors",
            compact ? "h-7 w-7" : "h-10 w-10",
            highlight
              ? "bg-primary-foreground/15 hover:bg-primary-foreground/25"
              : "bg-muted hover:bg-accent hover:text-primary",
          )}
        >
          <ArrowUpRight className={compact ? "h-3.5 w-3.5" : "h-4 w-4"} />
        </Link>
      </div>
      <div className={cn(
        "flex flex-wrap items-baseline gap-x-3 gap-y-1",
        compact ? "mt-1" : "mt-2",
        scrollableValue && "scrollable-stat-value",
      )}>
        {format === "money" ? (
          <MoneyDisplay
            value={value}
            className={compact ? "text-2xl leading-tight" : "text-[30px] leading-tight"}
            symbolClassName={cn(highlight && "text-primary-foreground/70")}
            centsClassName={cn(highlight && "text-primary-foreground/55")}
          />
        ) : (
          <span className={cn(
            "font-semibold leading-tight tracking-tight tabular-nums",
            compact ? "text-2xl" : "text-[30px]",
          )}>
            {formatNumber(value)}
          </span>
        )}
        {change !== undefined && (
          <span
            className={cn(
              "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-semibold",
              highlight
                ? "bg-primary-foreground/15 text-primary-foreground"
                : positive
                  ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                  : "bg-accent text-primary",
            )}
          >
            {positive ? (
              <TrendingUp className="h-3 w-3" />
            ) : (
              <TrendingDown className="h-3 w-3" />
            )}
            {positive ? "+" : ""}
            {change}
            {"%"}
          </span>
        )}
      </div>
      <div
        className={cn(
          "border-t",
          compact ? "mt-2 pt-2 text-[11px]" : "mt-4 pt-3 text-xs",
          highlight
            ? "border-primary-foreground/20 text-primary-foreground/75"
            : "border-border text-muted-foreground",
        )}
      >
        {footer}
      </div>
    </div>
  );
}
export { StatCard };
