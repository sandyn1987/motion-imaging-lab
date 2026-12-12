# Motion & Imaging Lab — 技術設計

仕様版0.4。以下は合意仕様を実装可能にするための技術契約案。初回実装はVer.0.1の範囲に限定する。

## 1. 技術スタック

React + TypeScript strict + Vite、Three.js（仮想撮影・3D表示導入時）、uPlot等（波形）、Vitest（単体テスト）、必要に応じWeb Worker、IndexedDB、fflate等（ZIP）、OpenCV.js/WASM（画像処理導入時）。GitHub Pagesで静的配信。PWAはマニフェストと安全なアプリシェルのキャッシュを基本とし、動画・計測値をService Workerへキャッシュしない。依存のバージョンは実装時に互換性を確認して固定する。

## 2. モジュール構成

```text
src/
  core/           # 型、単位、時刻、座標変換、ストリーム契約
  sources/        # DeviceMotion, DeviceOrientation, camera, synthetic, replay
  pipeline/       # グラフ検証、実行管理、スケジューリング
  processors/     # 個別信号処理
  estimation/     # IMU/VO/VIO等の推定器
  simulation/     # 仮想カメラ、操作制御、疑似IMU
  scenes/         # シーン登録・読み込み
  recording/      # セッション管理、バッファ、イベント記録
  storage/        # CSV/JSON/ZIP、IndexedDB
  analysis/       # 同期再生・評価指標
  visualization/  # 波形・姿勢・軌跡
  features/       # カメラワーク分析等の応用
  workers/        # 負荷の高い演算
  ui/             # React画面、パネル、タブ
public/           # 静的アセット
tests/           # テスト（または各モジュールと同居）
```

依存方向: UI → アプリケーションのサービス → コア契約・各実装。演算、取得、記録はUIから独立させる。SceneProviderはレンダラーへシーンを渡し、MotionEstimatorに依存しない。記録は各ストリームを購読できる。初回から空のディレクトリや未使用の抽象化を大量に作る必要はない。

## 3. データモデル

以下はTypeScriptの概念契約（具体的な名称は実装時に調整可。ただし単位・意味・欠損契約を維持する）。

```ts
type Vec3 = readonly [number, number, number];
type Quat = readonly [number, number, number, number]; // x,y,z,w

type FrameId = 'device' | 'world' | 'camera' | 'three-world' | 'three-camera';
type TimeSource = 'event-timestamp' | 'callback-monotonic' | 'video-media' | 'synthetic' | 'replay';
interface Sample<T> {
  streamId: string;
  seq: number;
  tMs: number;             // session relative, monotonic clock domain
  timeSource: TimeSource;
  callbackTMs?: number;
  value: T;
  quality: 'valid' | 'partial' | 'missing' | 'discontinuity';
}
interface StreamDescriptor {
  id: string;
  kind: string;
  unit: string;
  frame?: FrameId;
  origin: 'browser-api' | 'synthetic' | 'imported' | 'processed' | 'simulation';
  parentIds?: string[];
  parameters?: Record<string, unknown>;
  algorithmVersion?: string;
}
interface MotionValue {
  gyroRadS: readonly [number|null, number|null, number|null];
  accelMps2: readonly [number|null, number|null, number|null];
  accelWithGravityMps2: readonly [number|null, number|null, number|null];
  apiIntervalMs: number|null;
}
interface OrientationValue {
  alphaDeg: number|null; betaDeg: number|null; gammaDeg: number|null;
  absolute: boolean|null;
  qWorldFromDevice: Quat|null;
}
interface Pose {
  positionM: Vec3;
  orientation: Quat;
  frame: FrameId;
}
```

API入力値とSI変換後の値を追跡できるようにする。nullは欠損であり、0と区別する。数値は有限値のみ有効。ストリームごとにサンプル順序と欠損を検査。波形・3D表示用の間引きデータは記録データを変更しない。

## 4. 時刻管理（必須）

- セッション開始時に `performance.now()` を `t0` として保持する。UTCの開始時刻と `performance.timeOrigin` もメタデータに記録する。
- DOM Event.timeStampが同じ時間原点の有効な値と判断できる場合は `event.timeStamp - t0`、判断不能な場合は `performance.now() - t0` を使い由来を明示。生のイベント時刻と受信時刻も保持する。時刻の逆行・欠損・不連続はフラグ化する。
- MotionとOrientationは別ストリーム。イベント発火順で無条件に結合しない。実測dtを用い、初回・不正dt・大きなギャップでは積分をリセットまたは区切る。
- `event.interval` はAPI提供値として記録し、実測イベント間隔とは区別する。周波数、中央値、最小・最大、ばらつき、ギャップ数を算出する。ギャップ数は欠落サンプル数の実測ではない。
- カメラ: `requestVideoFrameCallback` が使える場合、コールバック時刻、mediaTime（秒）、presentedFrames、利用可能な追加メタデータを保存する。mediaTimeは別クロックであり、セッション時刻への対応付けは別途管理する。非対応ならその旨を表示し、プレビュー自体は継続する。
- MediaRecorderで保存した動画の時間軸とプレビューのコールバックが完全に対応するとは仮定しない。動画の時刻原点・測定方法・手動オフセットを保存する。
- オフライン時の補間は線形（数値・ベクトル）、SLERP（姿勢）。欠損区間を無条件に補間しない。リアルタイムでは未来の観測を利用せず、遅延や外挿の有無を明示する。
- ページ非表示、OS中断、権限喪失等を可能な範囲で検出し、記録にマーカーを残す。復帰後に無条件で長いdtを積分しない。

## 5. 座標系と物理量（必須）

内部演算はメートル・秒・rad。時刻の保存はms、積分時に秒へ変換。角速度のブラウザ出力はdeg/s、`wx=beta`, `wy=gamma`, `wz=alpha` をrad/sに変換する。姿勢角のブラウザ出力はdegのまま別途保持。

| 座標系 | 定義 |
|---|---|
| device D | 端末の標準縦向き基準、+X画面右、+Y画面上、+Z画面手前（右手系）。画面回転だけで生データの軸を変更しない |
| world W | 右手系、+Z上。+X,+Yの水平向きは初期基準で定義。絶対方位が保証されないとき地理的北と呼ばない |
| camera C | 画像処理用、+X画像右、+Y画像下、+Z光軸前方（右手系）。背面カメラ基準。端末との固定変換は画面向き、画像回転、物理カメラに応じ別途定義・検証 |
| three-world T | +Y上。暫定変換 `(xT,yT,zT)=(xW,zW,-yW)` |
| three-camera | Three.js標準のローカル軸、+X右、+Y上、-Z視線方向 |

列ベクトル・能動回転を採用。`q_A_from_B` はB座標で表したベクトルをA座標に変換し、`v_A = R_A_from_B v_B`。クォータニオン順序は[x,y,z,w]、単位長、合成は `q_A_from_B ⊗ q_B_from_C`。Euler角の姿勢変換はWeb仕様の内因性 Z-X'-Y''（alpha,beta,gamma）を採用し、ブラウザの基準からアプリのWへの変換を明示する。`absolute` は観測属性であり、精度保証ではない。

画面回転補正はUI／カメラアダプターに分離する。背面カメラと画面の理想軸の対応、動画の回転・鏡像は、実機で確認する。実カメラとIMUのセンサー中心のずれ（レバーアーム）は初期近似では無視するが、精度評価時は誤差要因とする。

重力除去済みAPI出力を最初の並進推定入力とする。重力を含む加速度を用いる独自方式は、APIの符号・静止値を実機で検証してから実装する。重力の二重除去は禁止。姿勢初期化は表示用リセットと計測の基準座標設定を区別し、変更イベントを記録する。

テスト: 縦向き・平置き・各軸90度回転・横向き・既知ベクトル変換・逆変換・クォータニオン合成・角速度単位変換。画面回転時に端末生データの座標が勝手に変化しないこと。

## 6. インターフェースの責務

| 契約 | 主な責務 |
|---|---|
| DataSource | capabilities / requestPermission / start / stop / subscribe。独立した入力ストリームを配信 |
| Processor | 入出力ポート・型・単位・座標系・設定スキーマを宣言。reset / process。状態を持つ処理はインスタンスごとに独立 |
| Pipeline | ステップID、モジュールID、版、パラメータ、入力ストリーム参照を管理。型不一致や循環依存を拒否 |
| MotionEstimator | 時刻付き入力→姿勢・速度・位置・品質・状態。reset・初期化・ギャップ処理を明示 |
| CameraController | 基準位置、局所変位、回転源を合成。体験用補正を適用。推定器自体は変更しない |
| SceneProvider | sceneId、版、初期カメラ、資産、環境設定、ロード・破棄 |
| SessionRecorder | 複数ストリーム、イベント、設定スナップショットを保存し、出力・再生可能にする |

パイプラインのUIはリストだが、内部参照は複数入力・分岐に対応できる形とする。複数ストリームの結合規則・基準時刻は演算ごとに宣言する。リアルタイムと再生は同じサンプル契約を使う。派生データの保存時には親ストリームID、処理設定、アルゴリズム版を紐づける。

### Ver.0.2 の演算契約

- モーションの角速度・加速度・重力あり加速度を入力にし、各行の `seq` と `t_ms` に演算結果を対応させる。元の記録は入力専用。端末座標ベクトル、ワールド座標ベクトル、座標に依存しないスカラーを区別し、単位と時刻軸を各出力に伝える。加算・減算は同じ契約を持つ入力だけを許し、第2入力に同じモーション行の別信号または先行する演算結果を使える。
- 記録された相対時刻の正の差を秒に変換して使用する。時刻の由来の変化、不連続フラグ、逆行・同値、連続しない行番号、250 ms 超の間隔で演算状態を区切る。軸単位で欠損や非有限結果を欠損として扱い、対応する状態をリセットする。フィルターは各区間の最初の有効値で初期化する。台形積分は各区間で積算をゼロから始め、最初の有効値には積分結果を出さない。微分も区間の最初の有効値は欠損になる。
- LPF は一次の指数平滑化（係数 `1 - exp(-2π f dt)`）。HPF は入力と LPF の差。BPF は下限の HPF と上限の LPF を直列に適用する。移動平均は直近の連続有効値を最大指定件数まで平均する。微分は後退差分、積分は台形則。
- 座標変換はモーション時刻を基準とし、受信時刻がモーションより厳密に前の最後の姿勢行を参照する。時刻由来が一致し、姿勢の観測がモーション観測より未来でなく、観測時刻差が 100 ms 以下のときに `qWorldFromDevice` を適用する。受信時刻が同じ行は順序を確定できないため対象外。受信時刻欠損、姿勢欠損、区切り前の姿勢は使わない。姿勢系列に不連続や絶対属性の切り替えがあれば、後段の演算も区切る。
- 実行時は各パイプラインが状態を持ち、ライブと CSV で同じコアに行を追加する。設定の変更時は記録の先頭から再計算する。派生波形はメモリ内に保持する。設定ファイル `pipelines.json` には設定スキーマ版と演算アルゴリズム版を付ける。センサーとカメラの CSV 列契約は Ver.0.1 と共通。
- 3D 姿勢は `qThreeFromWorld ⊗ qWorldFromDevice` で合成する。表示上の座標は `(xW,zW,-yW)`。ブラウザの姿勢観測を表示し、追跡の真値や仮想カメラの姿勢としては扱わない。
- ライブの3D表示に渡す最後のイベント、有効な姿勢、経過時間の基準は同時に取得する。イベントが250 ms超途切れた場合、最新角度が欠損した場合、または同一セッションでの前景復帰・計測再開後に更新がない場合は、最後の有効な観測を保持として示す。保持値は記録や座標変換の入力には使わない。

## 7. ハイブリッドカメラ制御（Ver.0.3〜0.5）

`p_camera_W = p_base_W + delta_control_W`。`delta_estimated_W`（物理推定値）と `delta_control_W`（描画制御値）を分離。精度重視は原則 `delta_control=delta_estimated`。体験重視はゲイン、範囲制限、平滑化、必要に応じ独立した減衰付き積分等を適用する。精度重視の推定値は範囲制限しない。描画の安全上必要な場合は停止・警告し、元推定値を保持する。

状態管理:

| 状態 | 挙動 |
|---|---|
| manual | 手動移動を許可。局所推定は停止、センサー記録は継続可能 |
| calibrating | 静止確認、バイアス推定、初期速度設定。失敗時は再試行 |
| local-active | 常時またはボタントグルで推定。回転は選択した源に従う |
| local-paused | 推定停止、直前の制御位置を保持。再開時は静止確認し速度を初期化 |
| tracking-lost | データ欠損・品質低下。位置を保持し、警告・再初期化を提供 |

モード切替で瞬間移動を避けるため、必要に応じ現在の描画位置を新しい基準位置に取り込み、局所制御変位をゼロにする（rebase）。推定原点と描画基準の変更をイベントとして保存し、過去データは書き換えない。局所推定の再開時に静止していない場合は初速ゼロを保証しない。

IMU処理: 姿勢を時刻対応→ワールド座標変換→バイアス補正→フィルター→可変dtの速度・位置積分→静止判定・ZUPT。ZUPTは速度補正であり位置そのものの真値を与えない。単純積分を比較基準に残す。Kalman/EKFに観測を明記し、IMUだけで絶対位置が観測可能とは仮定しない。

VO/VIO: 実カメラを撮影出力と独立したトラッキング入力として追加。最初は特徴点・フロー・回転補償・相対姿勢。単眼並進はスケール不定を明示。既知スケールのマーカー等を評価に利用可能。VIOでは内外部パラメータ、時間差、運動励起、追跡喪失、スケールの初期化を検証する。

## 8. セッション形式

完成形のZIP構成（schemaVersion=1を暫定採用。Ver.0.1は個別CSV/JSONのみ必須）。

```text
session_<id>.zip
  metadata.json
  motion.csv
  orientation.csv
  events.csv
  settings.json
  video/real.<actual extension>
  video/virtual.<actual extension>
  video/real_frames.csv
  video/virtual_frames.csv
  images/...
  processed/<pipeline-id>/...
  ground_truth/virtual_pose.csv
```

存在しないストリームのファイルは省略し、manifestに存在と件数を明記する。動画拡張子とMIMEは実際のエンコード形式に合わせる。CSVはUTF-8、カンマ区切り、ヘッダーあり、小数点`.`、欠損は空欄、時刻はms。CSVへの書き出し・読み戻しで丸めを最小化する。メタデータとともに利用することを前提とする。

Ver.0.1のCSV列（固定の初期契約）:

```text
motion.csv:
seq,t_ms,time_source,event_timestamp_ms,callback_t_ms,quality,gyro_x_deg_s,gyro_y_deg_s,gyro_z_deg_s,gyro_x_rad_s,gyro_y_rad_s,gyro_z_rad_s,acc_x_m_s2,acc_y_m_s2,acc_z_m_s2,acc_g_x_m_s2,acc_g_y_m_s2,acc_g_z_m_s2,api_interval_ms
orientation.csv:
seq,t_ms,time_source,event_timestamp_ms,callback_t_ms,quality,alpha_deg,beta_deg,gamma_deg,absolute,qx,qy,qz,qw,screen_angle_deg
camera_frames.csv (任意、プレビュー診断用):
seq,t_ms,media_time_s,presented_frames,width_px,height_px
```

画面向き等の途中変更は別イベントにも記録できる。未検証の姿勢変換をCSV上の真値とせず、利用不可なら空欄にする。インポート時は必須列、型、有限値、データ量を検証し、エラー位置を表示する。欠損は維持する。

metadata.jsonには schemaVersion、appVersion、sessionId、startUtc、timeOriginMs、sessionT0Ms、端末・ブラウザ情報（取得可能な範囲）、入力種別、座標系定義、単位、時刻由来、各ファイル・ストリームの件数、欠損・中断情報を含める。再出力時も原データの由来を維持する。

## 9. パフォーマンスとライフサイクル

波形キャンバスは表示領域にある間だけ描画し、同じフレームの更新要求をまとめる。固定表示では計測・演算のビューを同じダイアログで切り替える。背後にある波形と3D姿勢の描画を休止する。表示の切り替えからセンサーリスナーを操作しない。スクロール診断はページが受信した `scroll` の時刻をセッション相対値で記録し、通知の間隔が約200 ms空いたら区間を閉じる。`lastReceptionGaps` はモーションと姿勢それぞれの `callback_t_ms` において最後に観測された250 ms超の間隔で、波形の観測時刻と区別する。

センサー記録はイベントごとに行い、グラフ描画は初期10〜20Hz程度を目安にスロットリングする。表示用リングバッファの長さは調整可能（初期10秒）。記録バッファは別管理し、初版は容量上限を設け警告・停止・エクスポートを可能にする。高負荷の処理はWorkerへ段階移行。録画・カメラ停止時はtrackとコールバックを停止し、画面遷移だけで計測サービスを重複起動しない。

## 10. 検証上の注意

ブラウザAPIの値は未補正ハードウェア生値ではない。実センサー周波数や露光時刻、IMUとの厳密同期、並進推定精度を保証しない。擬似入力・既知の合成軌道・実端末観測・独立した実測基準・仮想カメラ真値を別の由来として記録する。
