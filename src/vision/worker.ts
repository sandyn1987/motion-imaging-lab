import { boardCorners, calibrate, markerPose, printPattern } from './opencv';
import type { CalibrationView, FrameGeometry, Intrinsics } from './types';

export type VisionRequest =
  | { kind: 'pattern'; id: number | null }
  | { kind: 'corners'; image: ImageData }
  | { kind: 'calibrate'; geometry: FrameGeometry; squareM: number; views: readonly CalibrationView[] }
  | { kind: 'marker'; image: ImageData; calibration: Intrinsics; id: number; sideM: number };

export type VisionResults = {
  pattern: Awaited<ReturnType<typeof printPattern>>;
  corners: Awaited<ReturnType<typeof boardCorners>>;
  calibrate: Awaited<ReturnType<typeof calibrate>>;
  marker: Awaited<ReturnType<typeof markerPose>>;
};

async function run(request: VisionRequest) {
  switch (request.kind) {
    case 'pattern': return printPattern(request.id);
    case 'corners': return boardCorners(request.image);
    case 'calibrate': return calibrate(request.geometry, request.squareM, request.views);
    case 'marker': return markerPose(request.image, request.calibration, request.id, request.sideM);
  }
}

self.onmessage = (event: MessageEvent<VisionRequest>) => {
  void run(event.data).then((result) => self.postMessage({ result })).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : typeof error === 'number'
      ? 'OpenCVが処理に失敗しました。入力画像と撮影条件を確認してください。' : String(error);
    self.postMessage({ error: message });
  });
};
