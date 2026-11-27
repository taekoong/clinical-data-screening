import { useEffect, useRef, useState, type ReactNode } from "react";

// 화면에는 한 줄만 두고, 자세한 설명은 ? 를 눌렀을 때만 보여 준다
export default function Help({
  children,
  label = "도움말",
}: {
  children: ReactNode;
  label?: string;
}) {
  const ref = useRef<HTMLDetailsElement>(null);
  // 말풍선이 화면 밖으로 나가지 않도록 ? 위치에 맞춰 옆으로 옮긴다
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

  // 바깥을 누르거나 Esc를 누르면 닫는다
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
