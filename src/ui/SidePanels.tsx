import { lazy, Suspense, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { Lab } from '../recording/lab';
import { MAX_SAMPLES } from '../recording/limits';
import { csvNames } from '../recording/session';
import type { Recordings, StreamId } from '../recording/session';
import { cameraRequest } from '../sources/camera';
import type { ImportedSession } from '../storage/files';
import type { MarkerRun } from '../vision/types';
import { Comparison, format } from './Diagnostics';

const CameraVision = lazy(() => import('./CameraVision'));

interface CameraProps {
  className: string;
  lab: Lab;
  importing: boolean;
  input: ImportedSession | null;
  recordings: Recordings | undefined;
  onStart: () => void;
  comparison: Parameters<typeof Comparison>[0]['stats'];
  acquire: boolean;
  onMarkerRun: (run: MarkerRun) => void;
  onMarkerTracking: (active: boolean) => void;
  capture: ReactNode;
  compact: boolean;
  keepTracking: boolean;
}

export function CameraPanel({
  className, lab, importing, input, recordings, onStart, comparison, acquire,
  onMarkerRun, onMarkerTracking, capture, compact, keepTracking,
}: CameraProps) {
  const video = useRef<HTMLVideoElement>(null);
  const workspace = useRef<HTMLDialogElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const [visionOpen, setVisionOpen] = useState(false);
  const [showVision, setShowVision] = useState(false);
  const [inlineHeight, setInlineHeight] = useState(0);
  const camera = lab.cameraStatus;
  const running = camera.state === 'playing';
  const status = running ? (camera.muted ? '映像中断' : '取得中') : camera.state === 'starting' ? '許可・開始待ち' : '停止中';
  const settings = lab.session?.lastCamera?.settings;
  const facing = settings?.facingMode === 'environment' ? '背面' : settings?.facingMode === 'user' ? '前面' : settings?.facingMode;
  const lastFrame = recordings?.camera.at(-1);
  const presentation = !input ? lab.session?.presentationDiagnostics : null;
  const cameraError = !input && (camera.state === 'error' || camera.state === 'unsupported') ? camera.message : null;

  function openVision(): void {
    const dialog = workspace.current;
    if (dialog && typeof dialog.showModal === 'function') {
      // Keep the already-playing video in the same element when entering the top layer.
      const height = dialog.offsetHeight;
      dialog.close();
      try {
        dialog.showModal();
        setInlineHeight(height);
      } catch {
        dialog.show();
      }
    }
    setShowVision(true);
    setVisionOpen(true);
  }

  function closeVision(): void {
    const dialog = workspace.current;
    if (dialog?.open && typeof dialog.showModal === 'function') dialog.close();
    if (dialog && !dialog.open && typeof dialog.show === 'function') dialog.show();
    setVisionOpen(false);
    setInlineHeight(0);
    requestAnimationFrame(() => opener.current?.focus({ preventScroll: true }));
  }

  return (
    <section id="camera" className={className} aria-labelledby="camera-heading">
      <div className="panel-heading"><h2 id="camera-heading">{compact ? '追跡カメラ' : 'カメラ診断'}</h2>
        <span className={`status ${running ? 'status-live' : ''}`} role="status"><i aria-hidden="true" />{input ? '読み込み表示中' : status}</span>
      </div>
      {inlineHeight > 0 && <div style={{ height: inlineHeight }} aria-hidden="true" />}
      <dialog ref={workspace} className="camera-workspace" open aria-label={visionOpen ? 'カメラ固定表示' : 'カメラ操作'}
        onCancel={(event) => { event.preventDefault(); closeVision(); }}
        onClose={() => { if (!workspace.current?.open) closeVision(); }}>
        {visionOpen && <div className="camera-fixed-heading">
          <h3>カメラ固定表示</h3><button type="button" onClick={closeVision}>閉じる</button>
        </div>}
        <div className="video-shell">
          <video ref={video} playsInline muted aria-label="カメラプレビュー" />
          {(!running || camera.muted) && <div className="camera-empty"><span className="camera-icon" aria-hidden="true" />
            <span>{running ? '映像が中断されました' : 'プレビュー停止中'}</span></div>}
        </div>
        {showVision && <div className="camera-fixed-tools" hidden={!visionOpen}>
          <Suspense fallback={<p className="hint">画像処理を準備中…</p>}>
            <CameraVision video={video} identity={input ? undefined : lab.session?.identity}
              playing={!input && running && !camera.muted} acquire={(visionOpen || keepTracking) && acquire}
              onRun={onMarkerRun} onTracking={onMarkerTracking} />
          </Suspense>
        </div>}
        <div className="camera-actions">
          <button disabled={!!input || importing || (!!lab.session?.full && !lab.cameraActive)} onClick={() => {
            if (lab.cameraActive) lab.stopCamera();
            else if (video.current) { onStart(); lab.startCamera(video.current); }
          }}>{lab.cameraActive ? 'カメラ停止' : 'カメラ開始'}</button>
          <button ref={opener} type="button" hidden={visionOpen} onClick={openVision}>内部校正・マーカー記録</button>
          {visionOpen && capture}
          {cameraError && <p className="notice error" role="alert">{cameraError}</p>}
        </div>
      </dialog>
      {!compact && <>
        {!input && running && !camera.frameCallbacks && <p className="notice">フレーム診断 API は非対応です。プレビューは利用できます。</p>}
        <dl className="camera-details">
          <div><dt>希望設定</dt><dd>背面優先 · {cameraRequest.width}×{cameraRequest.height} · {cameraRequest.frameRate} fps</dd></div>
          <div><dt>取得設定</dt><dd>{!input && settings ? `${settings.width ?? '—'}×${settings.height ?? '—'} · ${format(settings.frameRate)} fps · ${facing ?? '向き不明'}` : '—'}</dd></div>
          <div><dt>フレーム情報</dt><dd>{format(recordings?.camera.length ?? 0, 0)} 件</dd></div>
          {lastFrame && <>
            <div><dt>最終コールバック</dt><dd>{format(lastFrame.tMs, 2)} ms</dd></div>
            <div><dt>メディア時刻 / 提示フレーム</dt><dd>{format(lastFrame.mediaTimeS, 3)} s / {format(lastFrame.presentedFrames, 0)}</dd></div>
            {presentation && <div><dt>提示番号の飛び / 同値</dt><dd>{presentation.compared > 0 ?
              `${presentation.skipped} / ${presentation.repeated}` : '判定なし'}</dd></div>}
          </>}
        </dl>
        {!!presentation?.compared && <p className="hint">連続したブラウザの提示番号の診断です。撮像時の欠落数は不明です。</p>}
        <Comparison stats={comparison} />
      </>}
    </section>
  );
}

const markerLabels: Record<string, string> = {
  'page-hidden': 'ページ非表示', 'page-visible': 'ページ復帰', 'page-interrupted': 'ページ離脱',
  'screen-angle': '画面向きの変更', 'motion-no-events': 'モーション未受信・中断',
  'orientation-no-events': '端末姿勢未受信・中断', 'motion-receiving-again': 'モーション受信再開',
  'orientation-receiving-again': '端末姿勢受信再開', 'capacity-stop': '記録上限で停止', 'camera-error': 'カメラエラー',
};

export type FileKind = StreamId | 'metadata';
interface FilesProps {
  className: string;
  lab: Lab;
  active: boolean;
  importing: boolean;
  input: ImportedSession | null;
  recordings: Recordings | undefined;
  total: number;
  onDownload: (kind: FileKind) => void;
  onImport: (files: File[]) => void;
}

export function FilesPanel({ className, lab, active, importing, input, recordings, total, onDownload, onImport }: FilesProps) {
  const picker = useRef<HTMLInputElement>(null);
  const markers = input ? [] : lab.session?.markers.filter(({ kind }) => Object.hasOwn(markerLabels, kind)).slice(-4).reverse() ?? [];
  return (
    <section id="files" className={className} aria-labelledby="files-heading">
      <div className="panel-heading"><h2 id="files-heading">セッション記録</h2></div>
      <div className="file-list">
        {(['motion', 'orientation', 'camera', 'metadata'] as const).map((key) => {
          const filename = key === 'metadata' ? 'metadata.json' : csvNames[key];
          if (key !== 'metadata' && (input ? !input.loaded.has(key) : key === 'camera' && !recordings?.camera.length)) return null;
          return <button key={key} type="button" disabled={active || importing || !recordings} onClick={() => onDownload(key)}>
            <span className="filename">{filename}</span>
            <span className="file-action">{key === 'metadata' ? 'JSON' : 'CSV'} <span aria-hidden="true">↓</span></span>
          </button>;
        })}
      </div>
      <progress className="capacity" value={Math.min(total, MAX_SAMPLES)} max={MAX_SAMPLES} aria-label="記録容量" />
      <p className="hint">{format(total, 0)} / {format(MAX_SAMPLES, 0)} 件 {active && '· 計測とカメラを停止して保存'}</p>
      <input hidden ref={picker} type="file" accept=".csv,.json,text/csv,application/json" multiple
        onChange={(e) => { const files = Array.from(e.currentTarget.files ?? []); e.currentTarget.value = ''; onImport(files); }} />
      <button className="import-button" disabled={active || importing} onClick={() => picker.current?.click()}>
        {importing ? 'ファイルを検証中…' : 'CSV / JSON を読み込む'}
      </button>
      {markers.length > 0 && <ul className="marker-list">
        {markers.map((marker, index) => <li key={index}><time>{format(marker.tMs / 1000)} s</time> {markerLabels[marker.kind]}</li>)}
      </ul>}
      <p className="hint">ファイルは端末内で処理されます。</p>
    </section>
  );
}
