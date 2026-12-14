import {
  BoxGeometry, CircleGeometry, Color, CylinderGeometry, DirectionalLight, Fog, GridHelper, Group,
  HemisphereLight, IcosahedronGeometry, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial,
  MeshStandardMaterial, PlaneGeometry, Scene, SphereGeometry, TorusGeometry,
} from 'three';
import type { BufferGeometry, Material } from 'three';

export const studio = {
  id: 'test-studio', version: 1, initialCamera: { positionM: [0, 1.5, 5], rotation: [0, 0, 0, 1] },
} as const;
export const densities = ['low', 'medium', 'high'] as const;
export type Density = typeof densities[number];
const featureCounts: Record<Density, number> = { low: 24, medium: 95, high: 260 };

/** Procedural metric targets, shared by the preview and still capture. */
export function createTestStudio() {
  const scene = new Scene();
  scene.background = new Color('#dce6ec');
  scene.fog = new Fog('#dce6ec', 17, 48);
  const geometry = new Set<BufferGeometry>();
  const materials = new Set<Material>();
  function mesh<T extends BufferGeometry, M extends Material>(shape: T, finish: M, x: number, y: number, z: number) {
    geometry.add(shape);
    materials.add(finish);
    const item = new Mesh(shape, finish);
    item.position.set(x, y, z);
    scene.add(item);
    return item;
  }
  const floor = mesh(new PlaneGeometry(80, 80), new MeshStandardMaterial({ color: '#cbd4d6', roughness: 0.88 }), 0, -0.012, 0);
  floor.rotation.x = -Math.PI / 2;
  const grid = new GridHelper(36, 36, '#76919e', '#a8bac2');
  scene.add(grid);
  scene.add(new HemisphereLight('#f5f9ff', '#8c8582', 2.15));
  const sun = new DirectionalLight('#fff2de', 2.35);
  sun.position.set(-5, 8, 6);
  scene.add(sun);

  const backing = new MeshStandardMaterial({ color: '#203f53', roughness: 0.7 });
  mesh(new BoxGeometry(4.5, 3.4, 0.16), backing, 0, 1.7, -3.4);
  const boardBase = new MeshBasicMaterial({ color: '#faf3df' });
  const black = new MeshBasicMaterial({ color: '#172735' });
  mesh(new PlaneGeometry(2.72, 2.02), boardBase, 0, 1.7, -3.29);
  const tile = new PlaneGeometry(0.34, 0.34);
  for (let row = 0; row < 5; row++) for (let column = 0; column < 7; column++) {
    if ((row + column) % 2 === 0) mesh(tile, black, (column - 3) * 0.34, 1.7 + (row - 2) * 0.34, -3.28);
  }
  const teal = new MeshStandardMaterial({ color: '#006c74', roughness: 0.58 });
  const coral = new MeshStandardMaterial({ color: '#da644c', roughness: 0.65 });
  const yellow = new MeshStandardMaterial({ color: '#eeae3c', roughness: 0.62 });
  const concrete = new MeshStandardMaterial({ color: '#e7e4d9', roughness: 0.8 });
  mesh(new BoxGeometry(1.08, 0.58, 0.96), concrete, -2.15, 0.29, 0);
  const cube = mesh(new BoxGeometry(0.8, 0.8, 0.8), teal, -2.15, 0.98, 0);
  cube.rotation.y = 0.23;
  mesh(new CylinderGeometry(0.56, 0.62, 0.44, 48), backing, 2.06, 0.22, -0.36);
  mesh(new SphereGeometry(0.49, 32, 20), coral, 2.06, 0.93, -0.36);
  mesh(new CylinderGeometry(0.46, 0.56, 0.25, 40), concrete, 0.92, 0.125, 0.96);
  mesh(new TorusGeometry(0.34, 0.08, 16, 40), yellow, 0.92, 0.67, 0.96);
  const shadow = new MeshBasicMaterial({ color: '#a6b7bd', transparent: true, opacity: 0.52, depthWrite: false });
  for (const [x, z, radius] of [[-2.15, 0, 0.84], [2.06, -0.36, 0.76], [0.92, 0.96, 0.63]]) {
    mesh(new CircleGeometry(radius, 36), shadow, x, -0.005, z).rotation.x = -Math.PI / 2;
  }

  mesh(new PlaneGeometry(9.2, 3.1), new MeshBasicMaterial({ color: '#b4c4cb' }), 0, 1.55, -5);
  const pattern = new PlaneGeometry(0.09, 0.09);
  const ink = new MeshBasicMaterial({ color: '#3b606f' });
  geometry.add(pattern);
  materials.add(ink);
  const features = new InstancedMesh(pattern, ink, featureCounts.high);
  const matrix = new Matrix4();
  let seed = 9257;
  const random = () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  for (let i = 0; i < featureCounts.high; i++) {
    const side = random() < 0.5 ? -1 : 1;
    matrix.makeRotationZ(random() * Math.PI);
    matrix.setPosition(side * (2.35 + 2.14 * random()), 0.16 + 2.78 * random(), -4.99);
    features.setMatrixAt(i, matrix);
  }
  scene.add(features);
  const movingTarget = new Group();
  const target = mesh(new IcosahedronGeometry(0.28, 0), yellow, 0, 0, 0);
  movingTarget.add(target);
  movingTarget.position.set(-0.7, 0.42, -1.24);
  scene.add(movingTarget);
  function configure(density: Density, seconds: number) {
    features.count = featureCounts[density];
    movingTarget.position.x = -0.7 + Math.sin(seconds * Math.PI * 0.65) * 0.75;
    movingTarget.rotation.y = seconds * 0.75;
  }
  configure('medium', 0);
  return {
    scene, configure,
    dispose() {
      grid.dispose();
      features.dispose();
      geometry.forEach((item) => item.dispose());
      materials.forEach((item) => item.dispose());
      scene.clear();
    },
  };
}
