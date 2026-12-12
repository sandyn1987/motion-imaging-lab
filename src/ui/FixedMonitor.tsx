import type { ReactNode, Ref } from 'react';
import { createPortal } from 'react-dom';

const monitorSections = { measure: '計測', processing: '演算' } as const;
export type MonitorSection = keyof typeof monitorSections;
export interface MonitorDestination {
  readonly section: MonitorSection;
  readonly page?: string;
}
export interface MonitorSlot {
  readonly container: HTMLDivElement;
  readonly page?: string;
  select(page: string): void;
}
export interface MonitorPage {
  readonly id: string;
  readonly title: string;
  readonly content: ReactNode;
  readonly controls?: ReactNode;
}

interface FixedMonitorProps {
  dialogRef: Ref<HTMLDialogElement>;
  slotRef: Ref<HTMLDivElement>;
  section: MonitorSection | undefined;
  selectSection(section: MonitorSection): void;
  close(): void;
  onClose(): void;
  capture: ReactNode;
}

export function FixedMonitor({ dialogRef, slotRef, section, selectSection, close, onClose, capture }: FixedMonitorProps) {
  return (
    <dialog className="wave-monitor" ref={dialogRef} aria-label="固定表示" onClose={onClose}>
      <div className="wave-monitor-heading">
        <nav className="monitor-sections" aria-label="固定表示のグループ">
          {(['measure', 'processing'] as const).map((key) => <button key={key} type="button"
            aria-pressed={section === key} onClick={() => selectSection(key)}>{monitorSections[key]}</button>)}
        </nav>
        <button type="button" onClick={close}>閉じる</button>
      </div>
      <div className="monitor-content" ref={slotRef} />
      {capture && <div className="monitor-capture">{capture}</div>}
    </dialog>
  );
}

export function MonitorPages({ slot, pages }: { slot: MonitorSlot; pages: readonly MonitorPage[] }) {
  const index = Math.max(0, pages.findIndex(({ id }) => id === slot.page));
  const current = pages[index];

  return createPortal(
    <>
      <nav className="monitor-pages" aria-label="固定表示の移動">
        <button type="button" disabled={index === 0} onClick={() => slot.select(pages[index - 1].id)}>前へ</button>
        <select aria-label="表示を選択" value={current.id} onChange={(e) => slot.select(e.currentTarget.value)}>
          {pages.map(({ id, title }) => <option key={id} value={id}>{title}</option>)}
        </select>
        <button type="button" disabled={index === pages.length - 1} onClick={() => slot.select(pages[index + 1].id)}>次へ</button>
      </nav>
      <section className="monitor-page" key={current.id} aria-label={current.title}>
        <div className="monitor-page-heading"><h2>{current.title}</h2>{current.controls}</div>
        {current.content}
      </section>
    </>,
    slot.container,
  );
}
