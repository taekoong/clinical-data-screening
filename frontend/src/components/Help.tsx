import { useEffect, useRef, useState, type ReactNode } from "react";

export default function Help({
  children,
  label = "도움말",
}: {
  children: ReactNode;
  label?: string;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  const [offset, setOffset] = useState(-8);

  function onToggle() {
    const details = ref.current;
    if (!details?.open) return;
    const { left } = details.getBoundingClientRect();
    const screen = document.documentElement.clientWidth;
    const width = Math.min(340, screen - 48);
    const start = Math.max(16, Math.min(left - 8, screen - 16 - width));
    setOffset(start - left);
  }

  useEffect(() => {
    function close(event: MouseEvent | KeyboardEvent) {
      const details = ref.current;
      if (!details?.open) return;
      if (
        event instanceof KeyboardEvent
          ? event.key === "Escape"
          : !details.contains(event.target as Node)
      )
        details.open = false;
    }
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", close);
    };
  }, []);

  return (
    <details className="help" ref={ref} onToggle={onToggle}>
      <summary aria-label={label} title={label}>
        ?
      </summary>
      <div className="help-body" style={{ left: offset }}>
        {children}
      </div>
    </details>
  );
}
