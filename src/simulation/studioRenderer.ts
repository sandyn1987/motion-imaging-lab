import { PerspectiveCamera, WebGLRenderer } from 'three';
import { createTestStudio } from '../scenes/testStudio';
import type { Density } from '../scenes/testStudio';
import type { CameraController } from './cameraController';

export const imageSize = { width: 1280, height: 720 } as const;
export const clipping = { nearM: 0.05, farM: 90 } as const;
export const aspect = imageSize.width / imageSize.height;

export interface StudioSettings {
  readonly fovDeg: number;
  readonly density: Density;
  readonly moving: boolean;
}

export function createStudioRenderer(host: HTMLDivElement, report: (status: 'ready' | 'lost') => void) {
  const renderer = new WebGLRenderer({ antialias: true, alpha: false });
  const model = createTestStudio();
  const camera = new PerspectiveCamera(55, aspect, clipping.nearM, clipping.farM);
  const canvas = renderer.domElement;
  canvas.setAttribute('aria-hidden', 'true');
  host.append(canvas);
  let lost = false;

  const render = (controls: CameraController, settings: StudioSettings, timeS: number) => {
    if (lost) return;
    if (camera.fov !== settings.fovDeg) {
      camera.fov = settings.fovDeg;
      camera.updateProjectionMatrix();
    }
    camera.position.copy(controls.position);
    camera.quaternion.copy(controls.rotation);
    model.configure(settings.density, timeS);
    renderer.render(model.scene, camera);
  };

  const resize = () => {
    const width = Math.min(host.clientWidth, Math.floor(host.clientHeight * aspect));
    if (!width || lost) return;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, Math.round(width / aspect), false);
  };
  const onResize = () => { resize(); if (!lost) report('ready'); };
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(onResize) : null;
  if (observer) observer.observe(host);
  else window.addEventListener('resize', onResize);
  const onLost = (event: Event) => { event.preventDefault(); lost = true; report('lost'); };
  const onRestore = () => { lost = false; resize(); report('ready'); };
  canvas.addEventListener('webglcontextlost', onLost);
  canvas.addEventListener('webglcontextrestored', onRestore);
  resize();

  return {
    render,
    copyFrame(context: CanvasRenderingContext2D): void {
      context.drawImage(canvas, 0, 0, context.canvas.width, context.canvas.height);
    },
    png(controls: CameraController, settings: StudioSettings, timeS: number): Promise<Blob> {
      return new Promise((resolve, reject) => {
        if (lost) throw new Error('WebGLの復帰を待ってください。');
        renderer.setPixelRatio(1);
        renderer.setSize(imageSize.width, imageSize.height, false);
        try {
          render(controls, settings, timeS);
          canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('PNGを生成できませんでした。')), 'image/png');
        } finally {
          resize();
          render(controls, settings, timeS);
        }
      });
    },
    dispose() {
      if (observer) observer.disconnect();
      else window.removeEventListener('resize', onResize);
      canvas.removeEventListener('webglcontextlost', onLost);
      canvas.removeEventListener('webglcontextrestored', onRestore);
      model.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}
