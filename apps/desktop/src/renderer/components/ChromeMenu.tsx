import { Pin } from "lucide-react";
import { Fragment, useEffect, useRef, useState, type ReactNode, type Ref } from "react";

export type ChromeMenuItem = {
  id: string;
  label: string;
  detail?: string;
  icon?: ReactNode;
  pin?: { label: string; pressed: boolean; run: () => void };
  disabled?: boolean;
  /** Names the group this item starts. */
  heading?: string;
  className?: string;
  title?: string;
  /** One of a set of choices, and whether it is the current one. */
  checked?: boolean;
  run: () => void;
};

type ChromeMenuProps = {
  children: ReactNode;
  className?: string;
  current?: boolean;
  items: ChromeMenuItem[];
  label: string;
  selectedItemId?: string;
  title: string;
  triggerRef?: Ref<HTMLButtonElement>;
  onOpen?: () => void;
};

function mergeTriggerRefs(
  externalRef: Ref<HTMLButtonElement> | undefined,
  localRef: Ref<HTMLButtonElement>,
): Ref<HTMLButtonElement> {
  return (node) => {
    for (const ref of [externalRef, localRef]) {
      if (typeof ref === "function") {
        ref(node);
      } else if (ref) {
        ref.current = node;
      }
    }
  };
}

export function ChromeMenu({ children, className, current, items, label, selectedItemId, title, triggerRef, onOpen }: ChromeMenuProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const localTriggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;

    const enabledItems = () =>
      Array.from(
        rootRef.current?.querySelectorAll<HTMLButtonElement>(
          '[role^="menuitem"]:not(:disabled)',
        ) ?? [],
      );
    const focusAt = (index: number) => {
      const menuItems = enabledItems();
      if (menuItems.length === 0) return;
      const nextIndex = (index + menuItems.length) % menuItems.length;
      menuItems.forEach((item, itemIndex) => {
        item.tabIndex = itemIndex === nextIndex ? 0 : -1;
      });
      menuItems[nextIndex]?.focus();
    };
    const frame = requestAnimationFrame(() => {
      const menuItems = enabledItems();
      const selectedIndex = menuItems.findIndex((item) => item.tabIndex === 0);
      focusAt(selectedIndex >= 0 ? selectedIndex : 0);
    });
    let tabCloseTimer: number | undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        localTriggerRef.current?.focus();
        return;
      }
      if (event.key === "Tab") {
        // Let native focus traversal finish before removing the focused menu item.
        tabCloseTimer = window.setTimeout(() => setOpen(false));
        return;
      }
      const menuItems = enabledItems();
      const currentIndex = menuItems.indexOf(document.activeElement as HTMLButtonElement);
      if (event.key === "ArrowDown" || event.key === "ArrowRight") {
        event.preventDefault();
        focusAt(currentIndex + 1);
      } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
        event.preventDefault();
        focusAt(currentIndex - 1);
      } else if (event.key === "Home") {
        event.preventDefault();
        focusAt(0);
      } else if (event.key === "End") {
        event.preventDefault();
        focusAt(menuItems.length - 1);
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setOpen(false);
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(tabCloseTimer);
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [open, selectedItemId]);

  const pick = (run: () => void) => {
    setOpen(false);
    localTriggerRef.current?.focus();
    run();
  };
  const initialItemId = items.some((item) => item.id === selectedItemId && !item.disabled)
    ? selectedItemId
    : items.find((item) => !item.disabled)?.id;

  return (
    <div className={`chrome-menu${className ? ` ${className}` : ""}`} ref={rootRef}>
      <button
        ref={mergeTriggerRefs(triggerRef, localTriggerRef)}
        type="button"
        className="chrome-menu-trigger"
        aria-label={label}
        aria-current={current ? "page" : undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        title={title}
        onClick={() => {
          if (!open) onOpen?.();
          setOpen(!open);
        }}
      >
        {children}
      </button>
      {open && (
        <div className="chrome-menu-popover" role="menu" aria-label={title}>
          {items.map((item) => {
            const button = (
              <button
                key={item.id}
                type="button"
                className={item.className}
                role={selectedItemId || item.checked !== undefined ? "menuitemradio" : "menuitem"}
                aria-checked={selectedItemId ? item.id === selectedItemId : item.checked}
                disabled={item.disabled}
                title={item.title}
                tabIndex={item.id === initialItemId ? 0 : -1}
                onClick={() => pick(item.run)}
              >
                {item.icon}
                <span>{item.label}</span>
                {item.detail && <small>{item.detail}</small>}
              </button>
            );
            const { pin } = item;
            if (item.heading) return (
              <Fragment key={item.id}>
                <p className="chrome-menu-heading" role="presentation">{item.heading}</p>
                {button}
              </Fragment>
            );
            return pin ? (
              <div key={item.id} role="none" className="chrome-menu-row">
                {button}
                <button
                  type="button"
                  className="chrome-menu-pin"
                  role="menuitemcheckbox"
                  aria-checked={pin.pressed}
                  aria-label={pin.label}
                  title={pin.pressed ? pin.label.replace(/^P/, "Unp") : pin.label}
                  tabIndex={-1}
                  onClick={() => pick(pin.run)}
                >
                  <Pin size={14} aria-hidden="true" />
                </button>
              </div>
            ) : button;
          })}
        </div>
      )}
    </div>
  );
}
