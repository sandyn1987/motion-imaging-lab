# Motion & Imaging Lab — 技術設計

仕様版0.5。導入時期・完了条件は [ROADMAP.md](ROADMAP.md)、現行アプリの実装・検証状況は [README.md](README.md#実装と受入の状態) を参照する。初回実装の範囲は [IMPLEMENT_V0.1.md](IMPLEMENT_V0.1.md) に記録した。

## 1. 技術スタック

React + TypeScript strict + Vite、Three.js（仮想撮影・3D表示導入時）、uPlot等（波形）、Vitest（単体テスト）、必要に応じWeb Worker、IndexedDB、fflate等（ZIP）、OpenCV.js/WASM（画像処理導入時）。GitHub Pagesで静的配信。PWAはマニフェストと安全なアプリシェルのキャッシュを基本とし、動画・計測値をService Workerへキャッシュしない。依存のバージョンは実装時に互換性を確認して固定する。

## 2. モジュール構成

以下は完成形の配置案。校正・画像処理・推定・解析用の未実装ディレクトリは、対応するタスクで導入する。`vision/features/` は画像上の特徴点検出、`features/` はカメラワーク分析等の応用、`analysis/` は同期再生・位置合わせ・誤差評価を担当する。

```text
src/
  core/           # 型、単位、時刻、座標変換、ストリーム契約
  sources/        # DeviceMotion, DeviceOrientation, camera, synthetic, replay
  pipeline/       # グラフ検証、実行管理、スケジューリング
  processors/     # 個別信号処理
  calibration/    # 校正情報と処理
    intrinsics/   # カメラ内部パラメータ・歪曲
    extrinsics/   # カメラ・IMU間の座標変換
    timeOffset/   # 時間差評価・補正
  vision/         # 画像処理
    markers/      # ArUco検出
    features/     # 画像特徴点検出
    tracking/     # 特徴点追跡・Optical Flow
    geometry/     # Essential Matrix・PnP・三角測量
    compensation/ # 回転補償
  estimation/     # 推定器
    inertial/     # IMU
    marker/       # ArUco/PnP
    vo/           # VO
    vio/          # VIO
  simulation/     # 仮想カメラ、操作制御、疑似IMU
  scenes/         # シーン登録・読み込み
  recording/      # セッション管理、バッファ、イベント記録
  storage/        # CSV/JSON/ZIP、IndexedDB
  analysis/       # 同期再生・評価指標
    metrics/      # 誤差評価
    alignment/    # 時刻・座標・軌跡対応付け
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

### 3.1 画像処理・位置推定の追加データ契約

後続バージョンで導入する概念契約。具体名は既存実装に合わせ、意味・単位・座標系・欠損の扱いと既存型との互換性を保つ。

| 型・情報 | 必須内容 |
|---|---|
| CameraIntrinsics | fx, fy, cx, cy（pixel）、画像サイズ、歪曲モデル・係数、校正ID・適用条件 |
| CameraExtrinsics | IMUとカメラ間の回転、並進（m）、変換方向、校正ID、不確かさ／未校正状態 |
| FrameTiming | frame ID、セッション時刻、元クロック、受信時刻、時刻由来、補正値・校正ID |
| FeaturePoint / FeatureTrack | フレームID・特徴点ID・画素座標・対応関係・有効状態 |
| OpticalFlow | 対応フレームID・画像座標・変位（px）または速度（px/s、区別必須）、回転補償前後の値 |
| MarkerObservation | マーカー辞書・ID・既知辺長（m）・四隅・品質・校正ID |
| RelativePose | フレーム間回転、並進方向または相対並進、変換方向・スケール状態 |
| EstimatedPose | 時刻・推定器ID/版・座標系・原点ID・位置・姿勢・速度（利用可能な場合）・スケール状態・品質・有効状態 |
| TrackingQuality | 初期化中／正常／低品質／喪失等、特徴点数、インライア数、再投影誤差、失敗理由等（取得可能な値のみ） |
| ScaleStatus | metric / relative / unknown 等、推定根拠、スケール係数・不確かさ（取得可能な場合） |
| ReferencePose | 評価用の軌跡、基準の由来、校正・座標・時刻、不確かさ、推定器と観測を共有したかどうか。共有した観測は独立評価から除く |

既存の `Pose.positionM` はメートル単位が確定した位置専用の契約として維持する。相対位置は別の型／フィールドで保持し、未知スケールを `positionM` に格納しない。無効状態と0は区別する。必要に応じ推定器ごとに原点・座標系IDを持たせ、既存の `FrameId` を後方互換に拡張する。

`MotionEstimator` は非同期の複数入力ストリーム（IMU、画像、校正・設定等）、初期化、リセット、追跡状態、スケール状態、ギャップ処理を扱う。記録・可視化・`CameraController` は推定器の内部実装に依存しない。推定器のパラメータ・アルゴリズム版・入力由来を保存する。

## 4. 時刻管理（必須）

- セッション開始時に `performance.now()` を `t0` として保持する。UTCの開始時刻と `performance.timeOrigin` もメタデータに記録する。
- DOM Event.timeStampが同じ時間原点の有効な値と判断できる場合は `event.timeStamp - t0`、判断不能な場合は `performance.now() - t0` を使い由来を明示。生のイベント時刻と受信時刻も保持する。時刻の逆行・欠損・不連続はフラグ化する。
- MotionとOrientationは別ストリーム。イベント発火順で無条件に結合しない。実測dtを用い、初回・不正dt・大きなギャップでは積分をリセットまたは区切る。
- `event.interval` はAPI提供値として記録し、実測イベント間隔とは区別する。周波数、中央値、最小・最大、ばらつき、ギャップ数を算出する。ギャップ数は欠落サンプル数の実測ではない。
- カメラ: `requestVideoFrameCallback` が使える場合、コールバック時刻、mediaTime（秒）、presentedFrames、利用可能な追加メタデータを保存する。mediaTimeは別クロックであり、セッション時刻への対応付けは別途管理する。非対応ならその旨を表示し、プレビュー自体は継続する。
- MediaRecorderで保存した動画の時間軸とプレビューのコールバックが完全に対応するとは仮定しない。動画の時刻原点・測定方法・手動オフセットを保存する。
- オフライン時の補間は線形（数値・ベクトル）、SLERP（姿勢）。欠損区間を無条件に補間しない。リアルタイムでは未来の観測を利用せず、遅延や外挿の有無を明示する。
- ページ非表示、OS中断、権限喪失等を可能な範囲で検出し、記録にマーカーを残す。復帰後に無条件で長いdtを積分しない。

### 4.1 画像・IMUの時間対応

- 元時刻を保持し、元クロックからセッション時刻への対応付け、補正方法・オフセットの符号と単位・適用区間・品質・校正IDを派生情報として保存する。
- フレーム間のジャイロ積分は対応する時間区間の実測dtを用いる。時刻欠損や不連続をまたぐ無条件の積分は行わない。
- Ver.0.7の回転補償に先立ち、カメラとIMUの時間差を少なくとも評価・校正する。Ver.0.8ではより詳細な同期と残差評価を行う。物理的な露光時刻との一致は保証しない。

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

### 5.1 画像推定用座標系と外部パラメータ

- マーカー座標系M、各推定器の原点ID、カメラ・IMU間の固定変換を明示し、既存のFrameIdは後方互換に拡張する。
- PnPが `X_C = R_C_from_M X_M + t_C_from_M` を返す場合、M座標でのカメラ位置は `p_M_from_C = -R_C_from_M^T t_C_from_M`、姿勢は `R_M_from_C = R_C_from_M^T`。変換方向とマーカーの軸・四隅順序をテストする。
- レバーアームを評価する。例えばD座標でのカメラ中心 `p_D_from_C` が既知なら `p_W_from_C = p_W_from_D + R_W_from_D p_D_from_C`。回転のみの実験では回転中心を明示する。初期の無視近似は明記する。

### 5.2 キャリブレーション仕様

| 項目 | 仕様 |
|---|---|
| 内部パラメータ・歪曲 | カメラ識別情報、実画像解像度、クロップ、ズーム、回転・鏡像と対応付ける |
| 外部パラメータ | IMUとカメラ間の回転・並進、変換方向、近似・校正済みの区別 |
| 時刻差 | 元クロック、補正オフセット、推定方法、残差・不確かさ、適用区間 |
| IMUバイアス | 静止条件、校正時刻、設定・推定値、品質 |
| マーカー | 辞書・ID・印刷後の実測寸法、固定条件、座標系、PnPの評価条件 |

- 校正条件が変わった場合は再校正の必要性を判定し、古い校正値を黙って使わない。
- Ver.0.3で内部校正とマーカー基準を整備し、Ver.0.7の回転補償に先立って時間差と回転外部パラメータを評価する。Ver.0.8では詳細校正・統合推定へ進む。
- 未校正値を使用した場合は推定結果にその由来と制約を残す。ブラウザで取得できないカメラ内部情報を捏造しない。

## 6. インターフェースの責務

| 契約 | 主な責務 |
|---|---|
| DataSource | capabilities / requestPermission / start / stop / subscribe。独立した入力ストリームを配信 |
| Processor | 入出力ポート・型・単位・座標系・設定スキーマを宣言。reset / process。状態を持つ処理はインスタンスごとに独立 |
| Pipeline | ステップID、モジュールID、版、パラメータ、入力ストリーム参照を管理。型不一致や循環依存を拒否 |
| MotionEstimator | 時刻付き非同期複数入力（IMU、画像、校正・設定等）→姿勢・速度・位置・品質・状態・スケール。reset・初期化・ギャップ処理・追跡喪失を明示 |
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

## 7. ハイブリッドカメラ制御・画像推定（Ver.0.3〜0.8）

`p_camera_W = p_base_W + delta_control_W`。`delta_estimated_W`（物理推定値）と `delta_control_W`（描画制御値）を分離。精度重視は、有効かつ実寸スケールが確定した推定値に対して原則 `delta_control=delta_estimated`。体験重視はゲイン、範囲制限、平滑化、必要に応じ独立した減衰付き積分等を適用する。精度重視の推定値は範囲制限しない。描画の安全上必要な場合は停止・警告し、元推定値を保持する。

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

### 7.1 推定器交換と映像経路

実カメラを撮影出力とは独立したトラッキング入力として利用する。IMU・ArUco・VO・VIOを段階的に交換可能とし、未実装方式は利用不可を明示する。推定器切替時は原点・姿勢・スケールを確認し、必要に応じrebaseして位置を保持する。追跡喪失や再初期化時は警告し、無効値を適用しない。未知スケールの場合は実寸制御を停止するか、体験重視で明示的に非物理的近似を選択できる。近似値を元推定値に混ぜない。

データフローを以下のように拡張する。

```text
実カメラ ──┬─ 実撮影・実画像記録
            └─ フレーム・特徴点・Optical Flow・マーカー観測 ─┐
IMU ────────────────────────────────────────────────────────┼─ MotionEstimator
校正・時刻対応 ─────────────────────────────────────────────┘       │
                                                   IMU / ArUco / VO / VIO
                                                                     │
                                                      推定姿勢・位置・品質・スケール
                                                         ├─ 記録・解析・評価
                                                         └─ CameraController
                                                              ├─ 手動大域移動
                                                              └─ 推定局所移動・体験用補正
                                                                       │
                                                               Three.js 仮想カメラ
                                                                       │
                                                               模擬撮影・映像記録
```

回転補償の技術契約:

- 歪曲補正した画素座標と内部パラメータ `K` を用い、フレーム1のカメラ座標からフレーム2のカメラ座標への回転 `R_C2_from_C1` をジャイロから求める。
- 純回転の投影は `u2_rot ~ K * R_C2_from_C1 * K^-1 * u1`（同一内部パラメータの場合、同次座標で正規化する）で計算する。内部パラメータが異なる場合は `K2 * R * K1^-1` を用いる。
- 観測されたフレーム2の対応点と回転予測点の残差を並進由来の候補とする。有限回転で画像フローを無条件に線形加算できるとは仮定しない。
- 動体、外れ値、低視差、純回転、平面への偏り、ブラー、時刻差、画像安定化の影響を考慮する。並進方向は観測条件が十分な場合にだけ出力する。
- 単眼VOの相対軌跡を、VIOによるスケール推定や既知寸法などの根拠なしに実寸化しない。

### 7.2 マーカー・VO・VIOの実装方針

- ArUco: 既知の実測辺長、辞書、ID、四隅、校正値からPnPで位置・姿勢を求める。平面姿勢の曖昧性、正の深度、再投影誤差、追跡喪失を評価する。独立評価の基準として使う場合と、推定器の観測として使う場合を区別する。
- VO: 特徴点の対応、外れ値除去、Essential Matrix、三角測量を段階導入する。フレームごとに独立な単位並進を無条件に累積せず、複数フレームでのスケール整合性を評価する。
- VIO: まず疎結合型の試作を検討する。位置、速度、姿勢、バイアス等の状態、予測・観測モデル、ノイズ、画像推定の相対スケールと不確かさを明示する。十分な運動励起・時刻対応・校正がある場合の実寸スケール推定を評価する。未知スケールのVO観測を既知のメートル位置としてKalman/EKFへ入力しない。
- 追跡品質低下・純回転・低視差・動体等では観測不能または低品質を報告する。IMU単独推定は比較基準として保持する。
- 実カメラと仮想映像の同時処理・任意の同時記録は負荷評価後に有効化する。IMUだけの模擬撮影では実カメラを停止可能とする。

### 7.3 Ver.0.3の並進評価

- IMU評価は重力除去済みのAPI加速度を使用し、時計・姿勢対応はVer.0.2の因果的な規則を再利用する。端末軸の基準積分とワールド座標の補正系を別に保持する。補正系は区間先頭の2秒以上の静止区間で端末軸バイアスを時間加重平均し、差し引いてから座標変換する。加速度・速度を可変dtの台形則で積分し、ZUPT経路で静止時の速度をゼロにする。区間をまたぐ変位は扱わない。
- 校正はブラウザの実画像をアスペクト比固定で最大辺960 pxにし、7×5 ChArUcoの対応点からBrown–Conradyの5係数 `k1,k2,p1,p2,k3` と内部行列を求める。画像回転・鏡像のCSSは処理解像度と独立。カメラID・向き・画面角・ズーム・リサイズ方式・入出力画像サイズを取得可能な範囲で照合する。
- ArUco DICT_4X4_50の実測四隅間寸法を入力し、IPPE_SQUAREで得た姿勢と鏡映方向から再最適化した候補を比較する。正の深度、最短辺18 px以上、再投影誤差3 px以下を使用する。法線の差が8°を超え、再投影誤差の差が0.5 px未満なら曖昧として除く。マーカー座標系は +X右、+Y上、+Z手前。出力行列は `R_M_from_C` の行優先順とする。
- 実測基準の最初の時刻・位置を起点とし、許容時刻差内の最寄りの有効な推定値を対応させる。回転 Rz Ry Rx とカメラ時刻への加算オフセットはユーザー指定。姿勢やレバーアームの外部校正、露光時刻の確定は後続の実機評価とする。
- `imu_translation.csv`、`camera_intrinsics.json`、`marker_poses.json`、`translation_evaluation.json` を独立して保存する。マーカー記録はセッションIDと校正・スケール根拠・各観測の時刻由来を持つ。独立実測基準は評価結果のJSONに記録する。

### 7.4 Ver.0.4の基本模擬撮影

- 技術検証シーンが初期カメラを渡し、カメラコントローラがthree-worldで位置・回転を管理する。平面移動はカメラの `-Z` をXZ平面へ投影した方向、昇降はY軸。初期速度は1.5 m/s、床面近くの最低位置は0.2 mとし、描画間隔が100 msを超えたときは入力を積分しない。
- 姿勢同期は `q_T_from_S = q_T_from_W ⊗ q_W_from_D ⊗ q_z(-screenAngle)` とし、同期開始時の仮想カメラ姿勢 `q_C0` と観測 `q_S0` から `q_C = q_C0 ⊗ inverse(q_S0) ⊗ q_S` を求める。画面角・セッション・絶対属性が変わったときは現在の視点に基準を合わせ直す。欠損や観測待ちでは最終視点を保持する。画面角を取得できない場合の補正は0°とし、観測由来はnullのまま記録する。
- プレビューと撮影に同じカメラ・画角・16:9の投影を使う。PNGは1280×720。別のJSONにシーンIDと版、投影条件、three-worldの位置と `qThreeWorldFromCamera`（xyzw）、撮影時刻、使用した姿勢観測の由来を保存する。
- ライブの観測を使う撮影時だけ姿勢を参照する。隠れたタブはレンダラーとGPU資源を解放し、再表示時は保持したカメラ設定で再生成する。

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
  calibration/
    camera_intrinsics.json
    camera_imu_extrinsics.json
    time_offset.json
  estimation/
    <estimator-run-id>/
      pose.csv
      tracking_quality.csv
      metadata.json
  vision/
    feature_tracks.csv
    optical_flow.csv
    marker_observations.csv
  reference/
    reference_pose.csv
    reference_metadata.json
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

### 8.1 追加データの互換性・由来

- 各推定器の実行ID、アルゴリズム版、入力ストリームID、校正ID、座標系・原点、単位、設定、時刻由来、追跡品質・有効状態、スケール状態と推定根拠を記録する。
- 特徴点等の大量データは任意記録とする。未記録・非対応・欠損を区別し、存在するファイルと件数をmanifest相当のメタデータに記載する。
- `ground_truth/virtual_pose.csv` は仮想世界の真値用として維持し、実環境のArUco基準等は `reference/` に分離する。
- Ver.0.1の `motion.csv`、`orientation.csv`、`camera_frames.csv` の既存列を壊さない。追加の時刻・校正診断は別ファイルまたは互換性のある任意メタデータとする。
- 旧セッションは追加ファイルがなくても読めることを将来の受入条件とする。互換性のない変更が必要ならスキーマ版と移行手順を別途定義する。

追加ファイルは段階的に導入し、保存される姿勢の単位・スケール状態・原点を明示する。実寸不明の相対位置をメートル用フィールドに格納しない。

## 9. パフォーマンスとライフサイクル

波形キャンバスは表示領域にある間だけ描画し、同じフレームの更新要求をまとめる。固定表示では計測・演算のビューを同じダイアログで切り替える。背後にある波形と3D姿勢の描画を休止する。表示の切り替えからセンサーリスナーを操作しない。スクロール診断はページが受信した `scroll` の時刻をセッション相対値で記録し、通知の間隔が約200 ms空いたら区間を閉じる。`lastReceptionGaps` はモーションと姿勢それぞれの `callback_t_ms` において最後に観測された250 ms超の間隔で、波形の観測時刻と区別する。

センサー記録はイベントごとに行い、グラフ描画は初期10〜20Hz程度を目安にスロットリングする。表示用リングバッファの長さは調整可能（初期10秒）。記録バッファは別管理し、初版は容量上限を設け警告・停止・エクスポートを可能にする。高負荷の処理はWorkerへ段階移行。録画・カメラ停止時はtrackとコールバックを停止し、画面遷移だけで計測サービスを重複起動しない。

画像処理の負荷を測定し、必要に応じWorker/WASM、処理解像度・処理頻度、キュー上限・バックプレッシャーを導入する。記録と解析の間引きを区別し、処理のために原記録を暗黙に削除しない。OpenCV.js等は必要なバージョンで導入し、ArUco・PnP・校正・Optical Flow等が対象ビルドで利用可能か、ライセンス・実機性能を確認する。非対応なら代替ライブラリ、WASMビルド、オフライン検証を検討し、制約を報告する。

## 10. 検証上の注意

ブラウザAPIの値は未補正ハードウェア生値ではない。実センサー周波数や露光時刻、IMUとの厳密同期、並進推定精度を保証しない。擬似入力・既知の合成軌道・実端末観測・独立した実測基準・仮想カメラ真値を別の由来として記録する。


- 合成対応点、既知回転・並進、純回転、低視差、外れ値、マーカー喪失、時刻不連続、スケール未確定をテストする。PnPの逆変換、外部座標変換、回転補償、実寸と相対位置の区別を検証する。
- ArUcoの校正・推定誤差を記録する。同一観測を推定に利用した場合は独立した評価真値とはしない。軌跡比較時の原点・剛体位置合わせ・スケール合わせ・時刻補正を明示する。
- 実機性能、追跡遅延、メモリ負荷、カメラ側の画像安定化・クロップ等の影響は実測する。性能評価と撮影体験の操作性評価を分ける。未検証項目を成功扱いしない。
