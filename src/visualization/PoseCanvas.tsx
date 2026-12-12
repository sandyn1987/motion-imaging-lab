import { useEffect, useRef, useState } from 'react';
import {
  AxesHelper, BoxGeometry, Color, GridHelper, Group, Mesh, MeshBasicMaterial,
  OrthographicCamera, Scene, WebGLRenderer, LineSegments, EdgesGeometry, LineBasicMaterial,
} from 'three';
import type { Quat } from '../core/samples';
import { qThreeFromDevice, qThreeFromWorld } from './pose';

function createPoseRenderer(host: HTMLDivElement) {
  const renderer = new WebGLRenderer({ antialias: true, alpha: false });
  const scene = new Scene();
  scene.background = new Color('#162c2a');
  const camera = new OrthographicCamera(-3, 3, 1.95, -1.95, 0.1, 40);
  camera.position.set(4.2, 3.4, 5);
  camera.lookAt(0, 0, 0);
  const device = new Group();
  const world = new Group();
  world.quaternion.set(...qThreeFromWorld);

  const geometry = new BoxGeometry(1.15, 1.92, 0.16);
  const bodyMaterial = new MeshBasicMaterial({ color: '#4b716d' });
  const screenGeometry = new BoxGeometry(1.00, 1.76, 0.018);
  const screenMaterial = new MeshBasicMaterial({ color: '#9fdfc9' });
  const screen = new Mesh(screenGeometry, screenMaterial);
  screen.position.z = 0.09;
  const edgeGeometry = new EdgesGeometry(geometry);
  const edgeMaterial = new LineBasicMaterial({ color: '#ddf9ef' });
  device.add(new Mesh(geometry, bodyMaterial), screen, new LineSegments(edgeGeometry, edgeMaterial));
  const colors = [new Color('#ff706b'), new Color('#64ed97'), new Color('#69b9ff')] as const;
  const localAxes = new AxesHelper(1.4);
  localAxes.setColors(...colors);
  localAxes.position.z = 0.12;
  device.add(localAxes);
  const worldAxes = new AxesHelper(0.46);
  worldAxes.setColors(...colors);
  worldAxes.position.set(-1.48, 0, -0.65);
  world.add(worldAxes);
  const grid = new GridHelper(6, 12, 0x496a64, 0x2c4744);
  grid.position.y = -1.22;
  scene.add(grid, world, device);

  const canvas = renderer.domElement;
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'ワールド座標内に表示した端末の3D姿勢');
  host.append(canvas);
  let lost = false;
  const draw = () => {
    if (!lost && host.clientWidth > 0 && host.clientHeight > 0) renderer.render(scene, camera);
  };
  const resize = () => {
    const { clientWidth: width, clientHeight: height } = host;
    if (!width || !height) return;
    const horizontal = 1.95 * width / height;
    camera.left = -horizontal;
    camera.right = horizontal;
    camera.updateProjectionMatrix();
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height, false);
    draw();
  };
  const observer = new ResizeObserver(resize);
  observer.observe(host);
  const setPose = (q: Quat | null) => {
    device.visible = q !== null;
    if (q) device.quaternion.set(...qThreeFromDevice(q)).normalize();
    draw();
  };
  return {
    canvas, setPose, resize,
    onLoss() { lost = true; },
    onRestore() { lost = false; resize(); },
    dispose() {
      observer.disconnect();
      localAxes.dispose();
      worldAxes.dispose();
      grid.dispose();
      for (const resource of [geometry, bodyMaterial, screenGeometry, screenMaterial, edgeGeometry, edgeMaterial]) resource.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    },
  };
}

export default function PoseCanvas({ q }: { q: Quat | null }) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<ReturnType<typeof createPoseRenderer> | null>(null);
  const [message, setMessage] = useState('');
  useEffect(() => {
    if (!host.current) return;
    let renderer: ReturnType<typeof createPoseRenderer>;
    try {
      renderer = createPoseRenderer(host.current);
    } catch {
      setMessage('WebGL 2 を利用できません。姿勢の数値を確認できます。');
      return;
    }
    view.current = renderer;
    const lost = (event: Event) => {
      event.preventDefault();
      renderer.onLoss();
      setMessage('3D表示が中断されました。');
    };
    const restored = () => { renderer.onRestore(); setMessage(''); };
    renderer.canvas.addEventListener('webglcontextlost', lost);
    renderer.canvas.addEventListener('webglcontextrestored', restored);
    renderer.resize();
    return () => {
      view.current = null;
      renderer.canvas.removeEventListener('webglcontextlost', lost);
      renderer.canvas.removeEventListener('webglcontextrestored', restored);
      renderer.dispose();
    };
  }, []);

  useEffect(() => { view.current?.setPose(q); }, [q]);
  return <div className="pose-canvas" ref={host}>{message && <p role="status">{message}</p>}</div>;
}
