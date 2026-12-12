import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { Cross2Icon } from "@radix-ui/react-icons";
import { cn } from "../../lib/utils.js";

const DRAG_INTERACTIVE_SELECTOR =
  "button, a, input, select, textarea, [role='button'], [role='combobox'], [role='checkbox'], [role='switch'], [role='option'], [role='tab'], [contenteditable='true']";
const DRAG_HANDLE_SELECTOR =
  ".pos-dialog-drag-header, .catalog-browser-header, .sale-receipt-header, [data-dialog-drag-handle]";
const DRAG_TOP_ZONE = 72;
const DRAG_MIN_VISIBLE = 80;

function useDialogDrag(contentRef) {
  const [offset, setOffset] = React.useState({ x: 0, y: 0 });
  const offsetRef = React.useRef(offset);
  offsetRef.current = offset;
  const dragRef = React.useRef(null);
  const listenersRef = React.useRef(null);

  const detach = React.useCallback(() => {
    const listeners = listenersRef.current;
    if (listeners) {
      window.removeEventListener("pointermove", listeners.move);
      window.removeEventListener("pointerup", listeners.up);
      window.removeEventListener("pointercancel", listeners.up);
    }
    listenersRef.current = null;
    dragRef.current = null;
    if (typeof document !== "undefined") {
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    }
  }, []);

  const reset = React.useCallback(() => {
    detach();
    setOffset((prev) => (prev.x === 0 && prev.y === 0 ? prev : { x: 0, y: 0 }));
  }, [detach]);

  React.useEffect(() => () => detach(), [detach]);

  const onPointerDownCapture = React.useCallback(
    (event) => {
      if (event.button !== 0 || event.pointerType === "touch") return;
      const target = event.target;
      if (!target || typeof target.closest !== "function") return;
      if (target.closest(DRAG_INTERACTIVE_SELECTOR)) return;
      const node = contentRef.current;
      if (!node) return;
      const rect = node.getBoundingClientRect();
      const inHeader = Boolean(target.closest(DRAG_HANDLE_SELECTOR));
      const inTopZone = event.clientY - rect.top <= DRAG_TOP_ZONE;
      if (!inHeader && !inTopZone) return;
      dragRef.current = {
        startX: event.clientX,
        startY: event.clientY,
        originX: offsetRef.current.x,
        originY: offsetRef.current.y,
        rect,
      };
      if (typeof document !== "undefined") {
        document.body.style.cursor = "grabbing";
        document.body.style.userSelect = "none";
      }
      const move = (moveEvent) => {
        const drag = dragRef.current;
        if (!drag) return;
        const dx = moveEvent.clientX - drag.startX;
        const dy = moveEvent.clientY - drag.startY;
        const r = drag.rect;
        const minX = DRAG_MIN_VISIBLE - r.right + drag.originX;
        const maxX = window.innerWidth - DRAG_MIN_VISIBLE - r.left + drag.originX;
        const minY = DRAG_MIN_VISIBLE - r.bottom + drag.originY;
        const maxY = window.innerHeight - DRAG_MIN_VISIBLE - r.top + drag.originY;
        const loX = Math.min(minX, maxX);
        const hiX = Math.max(minX, maxX);
        const loY = Math.min(minY, maxY);
        const hiY = Math.max(minY, maxY);
        const nextX = Math.min(Math.max(drag.originX + dx, loX), hiX);
        const nextY = Math.min(Math.max(drag.originY + dy, loY), hiY);
        setOffset({ x: nextX, y: nextY });
      };
      const up = () => detach();
      listenersRef.current = { move, up };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", up);
    },
    [contentRef, detach],
  );

  const dragged = offset.x !== 0 || offset.y !== 0;
  const dragStyle = dragged
    ? {
        left: `calc(50% + ${offset.x}px)`,
        top: `calc(50% + ${offset.y}px)`,
        transition: "none",
      }
    : null;

  return { offset, dragStyle, onPointerDownCapture, reset };
}

const Dialog = DialogPrimitive.Root;
const DialogTrigger = DialogPrimitive.Trigger;
const DialogPortal = DialogPrimitive.Portal;

const DialogOverlay = React.forwardRef(({ className, instant = false, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(
      "pos-dialog-overlay fixed inset-0 z-50",
      !instant && "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
      className,
    )}
    {...props}
  />
));
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

const DialogContent = React.forwardRef(
  ({ className, children, closeDisabled = false, instant = false, style, onPointerDownCapture: userOnPointerDownCapture, ...props }, ref) => {
    const contentRef = React.useRef(null);
    const { dragStyle, onPointerDownCapture, reset } = useDialogDrag(contentRef);
    const setContentRef = React.useCallback(
      (node) => {
        contentRef.current = node;
        if (typeof ref === "function") ref(node);
        else if (ref) ref.current = node;
        if (!node) reset();
      },
      [ref, reset],
    );
    return (
      <DialogPortal>
        <DialogOverlay instant={instant} />
        <DialogPrimitive.Content
          ref={setContentRef}
          {...props}
          onPointerDownCapture={(event) => {
            userOnPointerDownCapture?.(event);
            onPointerDownCapture(event);
          }}
          style={{ ...style, ...(dragStyle || {}) }}
          className={cn(
            "fixed left-[50%] top-[50%] z-50 grid w-full max-w-lg translate-x-[-50%] translate-y-[-50%] gap-4 border bg-background p-6 shadow-lg sm:rounded-lg",
            !instant && "duration-200 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[state=closed]:slide-out-to-left-1/2 data-[state=closed]:slide-out-to-top-[48%] data-[state=open]:slide-in-from-left-1/2 data-[state=open]:slide-in-from-top-[48%]",
            className,
          )}
        >
          {children}
          <DialogPrimitive.Close
            disabled={closeDisabled}
            className="absolute right-4 top-4 rounded-sm opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:pointer-events-none data-[state=open]:bg-accent data-[state=open]:text-muted-foreground"
          >
            <Cross2Icon className="h-4 w-4" />
            <span className="sr-only">Close</span>
          </DialogPrimitive.Close>
        </DialogPrimitive.Content>
      </DialogPortal>
    );
  },
);
DialogContent.displayName = DialogPrimitive.Content.displayName;

const DialogHeader = ({ className, ...props }) => (
  <div
    className={cn(
      "pos-dialog-drag-header flex flex-col space-y-1.5 text-center sm:text-left",
      className,
    )}
    {...props}
  />
);
DialogHeader.displayName = "DialogHeader";

const DialogFooter = ({ className, ...props }) => (
  <div
    className={cn(
      "flex flex-col-reverse sm:flex-row sm:justify-end sm:space-x-2",
      className,
    )}
    {...props}
  />
);
DialogFooter.displayName = "DialogFooter";

const DialogTitle = React.forwardRef(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn(
      "text-lg font-semibold leading-none tracking-tight",
      className,
    )}
    {...props}
  />
));
DialogTitle.displayName = DialogPrimitive.Title.displayName;

const DialogDescription = React.forwardRef(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    className={cn("text-sm text-muted-foreground", className)}
    {...props}
  />
));
DialogDescription.displayName = DialogPrimitive.Description.displayName;

export {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  useDialogDrag,
};
