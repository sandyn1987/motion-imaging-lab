import { useRef, useState } from 'react';
import type { PointerEvent } from 'react';

export function MovementStick({ onMove }: { onMove: (right: number, forward: number) => void }) {
  const active = useRef<number | null>(null);
  const [thumb, setThumb] = useState([0, 0]);
  function move(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerId !== active.current) return;
    const { left, top, width, height } = event.currentTarget.getBoundingClientRect();
    const radius = (width - 32) / 2;
    const x = (event.clientX - left - width / 2) / radius;
    const y = (event.clientY - top - height / 2) / radius;
    const norm = Math.max(1, Math.hypot(x, y));
    setThumb([radius * x / norm, radius * y / norm]);
    onMove(x / norm, -y / norm);
  }
  function release(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerId !== active.current) return;
    active.current = null;
    setThumb([0, 0]);
    onMove(0, 0);
  }
  return <div className="studio-stick" aria-hidden="true"
    onPointerDown={(event) => {
      if (active.current !== null || event.button !== 0) return;
      active.current = event.pointerId;
      event.currentTarget.setPointerCapture(event.pointerId);
      move(event);
    }} onPointerMove={move} onPointerUp={release} onPointerCancel={release} onLostPointerCapture={release}>
    <span className="studio-stick-thumb" style={{ translate: `${thumb[0]}px ${thumb[1]}px` }} />
  </div>;
}
