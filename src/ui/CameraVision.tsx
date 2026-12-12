import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { SessionIdentity } from '../recording/session';
import { downloadFile } from '../storage/files';
import { captureFrame, frameGeometry, trackMarkers, VisionWorker } from '../vision/browser';
import type { MarkerCapture } from '../vision/browser';
import { boardSpec, maxCalibrationViews, minCalibrationViews, sameGeometry, validateCalibration } from '../vision/types';
import type { CalibrationView, FrameGeometry, Intrinsics, MarkerRow, MarkerRun } from '../vision/types';
import { format } from './Diagnostics';

interface Props {
  video: RefObject<HTMLVideoElement | null>;
  identity: SessionIdentity | undefined;
  playing: boolean;
  acquire: boolean;
  onRun: (run: MarkerRun) => void;
}

const poseLabels: Record<MarkerRow['status'], string> = {
  ok: '姿勢取得', 'not-found': '対象マーカー未検出', 'small-marker': 'マーカーが小さすぎます',
  ambiguous: '姿勢の候補を区別できません', 'poor-fit': '再投影誤差が大きすぎます', 'invalid-pose': '有効な姿勢なし',
};

export default function CameraVision({ video, identity, playing, acquire, onRun }: Props) {
  const backend = useRef<VisionWorker | null>(null);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const alive = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [views, setViews] = useState<CalibrationView[]>([]);
  const [geometry, setGeometry] = useState<FrameGeometry | null>(null);
  const [calibration, setCalibration] = useState<Intrinsics | null>(null);
  const [squareMm, setSquareMm] = useState('');
  const [markerMm, setMarkerMm] = useState('');
  const [markerId, setMarkerId] = useState(49);
  const [record, setRecord] = useState<MarkerCapture | null>(null);
  const [recording, setRecording] = useState(false);
  const [latest, setLatest] = useState<MarkerRow | null>(null);
  const [tracked, setTracked] = useState(0);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      backend.current?.close();
      backend.current = null;
    };
  }, []);

  function worker(): VisionWorker {
    return backend.current ??= new VisionWorker();
  }

  function snapshot(current: HTMLVideoElement, frame: FrameGeometry): ImageData {
    canvas.current ??= document.createElement('canvas');
    return captureFrame(canvas.current, current, frame);
  }

  function perform(operation: () => Promise<void>): void {
    setBusy(true);
    setError('');
    void operation().catch((cause: unknown) => {
      if (alive.current) setError(cause instanceof Error ? cause.message : String(cause));
    }).finally(() => { if (alive.current) setBusy(false); });
  }

  async function pattern(id: number | null): Promise<void> {
    const image = await worker().request({ kind: 'pattern', id });
    if (!alive.current) return;
    const printed = document.createElement('canvas');
    const border = id === null ? 0 : 100;
    printed.width = image.width + border * 2;
    printed.height = image.height + border * 2;
    const context = printed.getContext('2d');
    if (!context) throw new Error('印刷用画像を生成できません。');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, printed.width, printed.height);
    const rgba = context.createImageData(image.width, image.height);
    image.pixels.forEach((value, index) => {
      rgba.data.set([value, value, value, 255], index * 4);
    });
    context.putImageData(rgba, border, border);
    const link = document.createElement('a');
    link.download = id === null ? 'charuco-7x5.png' : `aruco-4x4-50-id${id}.png`;
    link.href = printed.toDataURL('image/png');
    link.click();
  }

  async function addView(): Promise<void> {
    const current = video.current;
    const frame = current && frameGeometry(current);
    if (!current || !frame) throw new Error('カメラ映像の準備を待ってください。');
    if (geometry && !sameGeometry(geometry, frame)) throw new Error('カメラ条件が変わりました。校正ショットを取り直してください。');
    const corners = await worker().request({ kind: 'corners', image: snapshot(current, frame) });
    if (!alive.current) return;
    if (!corners) throw new Error('ChArUcoの交点を8点以上検出できませんでした。ボード全体と白い余白が映るようにしてください。');
    const duplicate = views.some((view) => {
      const common = corners.ids.filter((id) => view.ids.includes(id));
      if (common.length < 8) return false;
      const delta = common.reduce((sum, id) => {
        const a = corners.ids.indexOf(id) * 2;
        const b = view.ids.indexOf(id) * 2;
        return sum + Math.hypot(corners.pixels[a] - view.pixels[b], corners.pixels[a + 1] - view.pixels[b + 1]);
      }, 0);
      return delta / common.length < 8;
    });
    if (duplicate) throw new Error('近い視点を取得済みです。ボードの距離・傾き・画面内位置を変えてください。');
    setGeometry(frame);
    setViews([...views, corners]);
  }

  function beginTracking(): void {
    const frame = video.current && frameGeometry(video.current);
    const sideM = Number(markerMm) / 1_000;
    setError('');
    if (!identity || !frame || !calibration || !sameGeometry(frame, calibration.geometry) || sideM < 0.005 || sideM > 2 || !Number.isFinite(sideM)) {
      setError('校正と同じカメラ設定で、マーカーの黒枠外辺の実測寸法を入力してください（5〜2000 mm）。');
      return;
    }
    const run: MarkerCapture = { schemaVersion: 1, algorithmVersion: 1, dictionary: boardSpec.dictionary,
      sessionId: identity.sessionId, calibration, markerId, markerSideM: sideM, rows: [] };
    setRecord(run);
    setLatest(null);
    setTracked(0);
    setRecording(true);
    onRun(run);
  }

  useEffect(() => {
    const current = video.current;
    if (!recording || !record || !identity || record.sessionId !== identity.sessionId || !playing || !acquire || !current) return;
    canvas.current ??= document.createElement('canvas');
    return trackMarkers(current, record, identity.sessionT0Ms, canvas.current, worker, (row, found) => {
      setLatest(row);
      setTracked(found);
    }, (message) => {
      setError(message);
      setRecording(false);
    });
  }, [recording, record, identity, playing, acquire, video]);

  const enabled = playing && acquire && !busy && !recording;
  const runAvailable = record?.sessionId === identity?.sessionId && record !== null;
  const recordingHere = recording && runAvailable && playing && acquire;
  useEffect(() => {
    if (!playing || !acquire || !runAvailable) setRecording(false);
  }, [playing, acquire, runAvailable]);

  return <div className="vision-controls">
    <h3>カメラ内部校正</h3>
    <p className="hint">印刷した7×5 ChArUcoボードの1マスを測ります。距離、傾き、画面内の位置を変えて8枚以上取得します。</p>
    <div className="pipeline-actions">
      <button disabled={busy || recording} onClick={() => perform(() => pattern(null))}>ボードを保存</button>
      <button disabled={!enabled || views.length >= maxCalibrationViews} onClick={() => perform(addView)}>校正ショットを追加</button>
      <button disabled={busy || recording || !views.length} onClick={() => { setViews([]); setGeometry(null); }}>ショットをクリア</button>
    </div>
    <div className="vision-fields">
      <label>マスの実測幅 (mm)<input type="number" min="3" max="1000" step="any" value={squareMm} onChange={(event) => setSquareMm(event.target.value)} /></label>
      <button disabled={busy || recording || !geometry || views.length < minCalibrationViews} onClick={() => perform(async () => {
        const next = await worker().request({ kind: 'calibrate', geometry: geometry!, squareM: Number(squareMm) / 1000, views });
        if (alive.current) setCalibration(next);
      })}>校正する ({views.length}/{maxCalibrationViews})</button>
    </div>
    {calibration && <p className="hint">校正済み · {calibration.geometry.width}×{calibration.geometry.height} px · RMS {format(calibration.rmsPx, 3)} px
      {calibration.geometry.cameraId === null && ' · カメラID取得不可'}{calibration.geometry.zoom === null && ' · ズーム値取得不可'}</p>}
    <div className="pipeline-actions">
      <button disabled={!calibration || busy || recording} onClick={() => downloadFile('camera_intrinsics.json', JSON.stringify(calibration, null, 2), 'application/json')}>校正を保存</button>
      <label className="file-input">校正を読み込む<input type="file" accept=".json,application/json" disabled={busy || recording}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (!file) return;
          perform(async () => {
            if (file.size > 32_768) throw new Error('校正ファイルが32 KiBを超えています。');
            const next = validateCalibration(JSON.parse(await file.text()));
            if (alive.current) setCalibration(next);
          });
        }} /></label>
    </div>
    <h3>ArUco姿勢記録</h3>
    <div className="vision-fields">
      <label>ID (4×4, 0–49)<input type="number" min="0" max="49" value={markerId} disabled={recording}
        onChange={(event) => setMarkerId(Math.max(0, Math.min(49, Math.trunc(Number(event.target.value)))))} /></label>
      <label>黒枠の実測辺長 (mm)<input type="number" min="5" max="2000" step="any" value={markerMm} disabled={recording}
        onChange={(event) => setMarkerMm(event.target.value)} /></label>
    </div>
    <div className="pipeline-actions">
      <button disabled={busy || recording} onClick={() => perform(() => pattern(markerId))}>マーカーを保存</button>
      <button disabled={recordingHere ? false : !enabled || !calibration} onClick={() => recordingHere ? setRecording(false) : beginTracking()}>
        {recordingHere ? '姿勢記録を停止' : '姿勢記録を開始'}</button>
      <button disabled={!runAvailable || recording || !record?.rows.length}
        onClick={() => downloadFile('marker_poses.json', JSON.stringify(record, null, 2), 'application/json')}>姿勢記録を保存</button>
    </div>
    {busy && <p className="hint" role="status">画像処理中…</p>}
    {runAvailable && latest && <p className="hint" role="status">{poseLabels[latest.status]} · 有効 {tracked}/{record?.rows.length} 件
      {latest.positionM && ` · 位置 [${latest.positionM.map((value) => format(value, 3)).join(', ')}] m`}
      {latest.reprojectionPx !== null && ` · 誤差 ${format(latest.reprojectionPx, 2)} px`}</p>}
    {error && <p className="notice error" role="alert">{error}</p>}
  </div>;
}
