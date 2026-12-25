// Recovered from the approved Polymet reference; see docs/design/polymet-reference.json.
import { splitMoney, INVOICE_CURRENCY } from "../../lib/format.js";
import { cn } from "../../lib/utils.js";
function MoneyDisplay({
  value,
  className,
  symbolClassName,
  centsClassName,
  showSymbol = false,
  symbol = INVOICE_CURRENCY,
  showCents = true,
}) {
  const { whole, cents } = splitMoney(value);
  const displayCents = showCents || cents !== "00";
  return (
    <span
      className={cn(
        "inline-flex items-baseline font-semibold tabular-nums tracking-tight",
        className,
      )}
    >
      {showSymbol && symbol && (
        <span
          style={{ marginRight: "0.1em" }}
          className={cn(
            "text-[0.55em] font-medium text-muted-foreground",
            symbolClassName,
          )}
        >
          {symbol}
        </span>
      )}
      {whole}
      {displayCents && (
        <span className={cn("text-muted-foreground/70", centsClassName)}>
          {"."}
          {cents}
        </span>
      )}
    </span>
  );
}
export { MoneyDisplay };
