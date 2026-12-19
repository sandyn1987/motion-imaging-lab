import type { VioStatus } from '../estimation/vio';

export const vioStatusLabels: Record<VioStatus, string> = {
  'no-alignment': '同じセッションの時刻・回転軸の評価が必要',
  'no-clock-match': '補正後の画像時刻でIMUとの対応を確認できません',
  'no-visual-pose': '画像から有効な相対位置・姿勢を取得できません',
  'no-imu-init': 'IMUの静止初期化待ち、または姿勢・計測が中断',
  'scale-unobservable': 'スケール初期化中。視差と速度の変化がある移動が必要',
  'lever-arm-unknown': 'IMU中心からカメラ中心までの距離と不確かさの入力が必要',
  'sync-rejected': '後半区間の同期残差が大きいため適用を保留',
  'innovation-rejected': '画像とIMUの差が許容範囲を超えました',
  'uncertain-position': '位置の不確かさが大きいため再初期化',
  valid: '実寸スケールを確認済み',
};
