import type { EstimateIssue, EstimatorId } from '../estimation/motionEstimator';
import type { HybridPosition, HybridSettings, LocalMode, LocalProfile } from '../simulation/hybridPosition';
import { format } from './Diagnostics';
import { vioStatusLabels } from './vioLabels';

const issueLabels: Record<EstimateIssue, string> = {
  'sensor-stopped': 'IMUを使うには端末センサーの計測を開始してください。',
  'marker-stopped': 'ArUcoを使うにはカメラと姿勢記録を開始してください。',
  'vio-stopped': '端末センサーとカメラを開始し、画像推定のVIOを有効にしてください。',
  'awaiting-sample': '新しい観測を待っています。',
  'stale-sample': '観測の更新が途切れました。',
  'bad-sample': '有効な位置推定が得られません。',
  'scale-unknown': '実寸スケールを確認できません。',
  'invalid-alignment': '座標系を合わせるための回転が得られません。',
};

const stateLabels = {
  off: 'OFF · 手動移動', manual: '手動移動中', paused: '停止中 · 位置を保持',
  initializing: '初期化中', active: '局所並進を適用中', lost: '追跡品質低下 · 位置を保持',
};

interface Props {
  snapshot: HybridPosition['snapshot'];
  configure: (settings: HybridSettings) => void;
  toggle: () => void;
  rebase: () => void;
  saveTrace: () => void;
  hasTrace: boolean;
  page?: 'estimate-settings' | 'estimate-controls' | 'capture';
}

export function HybridControls({ snapshot, configure, toggle, rebase, saveTrace, hasTrace, page }: Props) {
  const { settings, state, observation, issue } = snapshot;
  const label = issue ? issueLabels[issue] : state === 'initializing' && settings.estimator === 'imu'
    ? '端末を約2秒静止させてください。' : null;
  const settingsVisible = !page || page === 'estimate-settings';
  const controlsVisible = !page || page === 'estimate-controls';
  const experience = settings.profile === 'experience' && <>
    <label>感度 ({format(settings.gain, 1)}倍)<input type="range" min="0.1" max="3" step="0.1" value={settings.gain}
      onChange={(event) => configure({ ...settings, gain: Number(event.target.value) })} /></label>
    <label>移動半径 ({format(settings.radiusM, 1)} m)<input type="range" min="0.1" max="1.5" step="0.1" value={settings.radiusM}
      onChange={(event) => configure({ ...settings, radiusM: Number(event.target.value) })} /></label>
  </>;
  return <section className="studio-hybrid" aria-labelledby="studio-hybrid-heading">
    <h3 id="studio-hybrid-heading" hidden={!!page}>局所並進</h3>
    {settingsVisible && <div className="studio-options">
      <label>動作<select value={settings.mode} onChange={(event) => configure({ ...settings, mode: event.target.value as LocalMode })}>
        <option value="off">OFF</option><option value="always">常時</option><option value="button">ボタン</option>
      </select></label>
      <label>制御<select value={settings.profile} onChange={(event) => configure({ ...settings, profile: event.target.value as LocalProfile })}>
        <option value="precision">精度重視</option><option value="experience">体験重視</option>
      </select></label>
      <label>推定器<select value={settings.estimator} onChange={(event) => configure({ ...settings, estimator: event.target.value as EstimatorId })}>
        <option value="imu">IMU＋ZUPT</option><option value="marker">ArUco/PnP</option>
        <option value="vio">VIO（試作）</option>
      </select></label>
      {!page && experience}
    </div>}
    {controlsVisible && <>
      {page && experience && <div className="studio-options">{experience}</div>}
      <p className="hint" role="status">{stateLabels[state]}{label && ` · ${label}`}</p>
      {(observation?.quality === 'invalid' || issue === 'bad-sample') && observation && <p className="hint">観測状態
        {' '}{observation.source === 'vio' && observation.detail in vioStatusLabels ?
          vioStatusLabels[observation.detail as keyof typeof vioStatusLabels] : observation.detail}</p>}
      {settings.mode !== 'off' && <p className="hint">制御変位 XYZ · {snapshot.appliedDeltaM.map((n) => format(n, 2)).join(' / ')} m</p>}
    </>}
    {(!page || page !== 'estimate-settings') && <div className="studio-reset">
      {controlsVisible && <>
        {settings.mode === 'button' && <button className={snapshot.buttonRunning ? 'stop' : 'primary'} onClick={toggle}>
          {snapshot.buttonRunning ? '局所推定を停止' : '局所推定を開始'}
        </button>}
        <button disabled={settings.mode === 'off'} onClick={rebase}>局所基準をリセット</button>
      </>}
      {(!page || page === 'capture') && <button disabled={!hasTrace} onClick={saveTrace}>制御記録を保存</button>}
    </div>}
  </section>;
}
