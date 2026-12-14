/** Owner world tile menu (Home "Your worlds"). Kept apart from WorldManage so Home's first paint stays light. */
import { useEffect, useRef, useState } from "react";
import { Icon } from "../ui/icons";

/** "More" menu on an owner's world tile: Rename, Delete. Arrow keys move, Escape closes. */
export function TileMenu({
  title,
  onRename,
  onDelete,
}: {
  title: string;
  onRename: () => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const away = (e: PointerEvent) => {
      if (
        !menu.current?.contains(e.target as Node) &&
        !btn.current?.contains(e.target as Node)
      )
        setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  const close = (focus = true) => {
    setOpen(false);
    if (focus) btn.current?.focus();
  };
  const item = (label: string, run: () => void, testId: string) => (
    <button
      type="button"
      role="menuitem"
      className="menu__item"
      data-testid={testId}
      onClick={() => {
        close(false);
        run();
      }}
    >
      {label}
    </button>
  );
  return (
    <span className="tile-menu">
      <button
        ref={btn}
        type="button"
        className="tile-menu__btn"
        aria-label={`More for ${title}`}
        title="More"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        data-testid="my-world-more"
      >
        <Icon.More size={20} />
      </button>
      {open && (
        <div
          ref={menu}
          className="menu tile-menu__menu"
          role="menu"
          aria-label={`${title} options`}
          onKeyDown={(e) => {
            const items = [
              ...(menu.current?.querySelectorAll<HTMLElement>(
                "[role=menuitem]",
              ) ?? []),
            ];
            const i = items.indexOf(document.activeElement as HTMLElement);
            if (e.key === "ArrowDown") {
              e.preventDefault();
              items[(i + 1) % items.length]?.focus();
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              items[(i - 1 + items.length) % items.length]?.focus();
            } else if (e.key === "Escape") {
              e.preventDefault();
              close();
            } else if (e.key === "Tab") {
              close(false);
            }
          }}
        >
          {item("Rename…", onRename, "my-world-rename")}
          {item("Delete…", onDelete, "my-world-delete")}
        </div>
      )}
    </span>
  );
}
