import { finite, gyroDegrees, gyroRadians, orientationQuaternion } from '../core/samples';
import type { Axes, MotionValue, OrientationValue } from '../core/samples';

type PermissionApi = { requestPermission?: () => Promise<string> };
export type PermissionState = 'idle' | 'requesting' | 'granted' | 'implicit' | 'denied' | 'unsupported' | 'insecure' | 'error';
export type StreamPermission = { state: PermissionState; detail?: string };
export type SensorPermissions = { motion: StreamPermission; orientation: StreamPermission };
export type SensorHandlers = {
  motion: (timestamp: number, value: MotionValue, receivedMs: number) => void;
  orientation: (timestamp: number, value: OrientationValue, receivedMs: number) => void;
  permissions: (status: SensorPermissions) => void;
};

export interface SensorEnvironment {
  target: EventTarget;
  secure: boolean;
  motionApi?: PermissionApi;
  orientationApi?: PermissionApi;
  now: () => number;
  screenAngle: () => number | null;
}

function axes(value: { x: number | null; y: number | null; z: number | null } | null): Axes {
  return [finite(value?.x), finite(value?.y), finite(value?.z)];
}

export function readMotion(event: DeviceMotionEvent): MotionValue {
  const gyroDegS = gyroDegrees(event.rotationRate);
  return {
    gyroDegS, gyroRadS: gyroRadians(gyroDegS),
    accel: axes(event.acceleration), accelWithGravity: axes(event.accelerationIncludingGravity),
    apiIntervalMs: finite(event.interval),
  };
}

export function readOrientation(event: DeviceOrientationEvent, screenAngleDeg: number | null): OrientationValue {
  const angles: Axes = [finite(event.alpha), finite(event.beta), finite(event.gamma)];
  return {
    angles, absolute: typeof event.absolute === 'boolean' ? event.absolute : null,
    qWorldFromDevice: orientationQuaternion(angles), screenAngleDeg,
  };
}

export function browserSensorEnvironment(): SensorEnvironment {
  const apis = window as unknown as { DeviceMotionEvent?: PermissionApi; DeviceOrientationEvent?: PermissionApi; orientation?: number };
  return {
    target: window,
    secure: window.isSecureContext,
    motionApi: apis.DeviceMotionEvent,
    orientationApi: apis.DeviceOrientationEvent,
    now: () => performance.now(),
    screenAngle: () => finite(screen.orientation?.angle ?? apis.orientation),
  };
}

export class BrowserSensors {
  private generation = 0;
  private listeners: { name: string; handle: EventListener }[] = [];
  private active = false;

  constructor(private readonly env: SensorEnvironment) {}

  capabilities(): SensorPermissions {
    const state = (api: PermissionApi | undefined): StreamPermission => ({
      state: !this.env.secure ? 'insecure' : api ? 'idle' : 'unsupported',
    });
    return { motion: state(this.env.motionApi), orientation: state(this.env.orientationApi) };
  }

  start(handlers: SensorHandlers): void {
    if (this.active) return;
    this.active = true;
    const generation = ++this.generation;
    const permissions = this.capabilities();
    const attach = (name: string, handle: EventListener) => {
      this.env.target.addEventListener(name, handle);
      this.listeners.push({ name, handle });
    };

    const enable = async (key: keyof SensorPermissions, api: PermissionApi | undefined, name: string, handle: EventListener) => {
      if (permissions[key].state !== 'idle' || !api) return;
      let result: StreamPermission = { state: 'implicit' };
      try {
        if (typeof api.requestPermission === 'function') {
          permissions[key] = { state: 'requesting' };
          result = { state: await api.requestPermission() === 'granted' ? 'granted' : 'denied' };
        }
      } catch (error) {
        result = { state: 'error', detail: error instanceof Error ? error.name : String(error) };
      }
      if (generation !== this.generation) return;
      permissions[key] = result;
      if (result.state === 'granted' || result.state === 'implicit') attach(name, handle);
      handlers.permissions({ ...permissions });
    };

    // Both calls reach requestPermission in the same click stack, before any await resumes.
    void enable('motion', this.env.motionApi, 'devicemotion', (event) => {
      const received = this.env.now();
      handlers.motion(event.timeStamp, readMotion(event as DeviceMotionEvent), received);
    });
    void enable('orientation', this.env.orientationApi, 'deviceorientation', (event) => {
      const received = this.env.now();
      handlers.orientation(event.timeStamp, readOrientation(event as DeviceOrientationEvent, this.env.screenAngle()), received);
    });
    handlers.permissions({ ...permissions });
  }

  stop(): void {
    this.active = false;
    this.generation++;
    for (const { name, handle } of this.listeners) this.env.target.removeEventListener(name, handle);
    this.listeners = [];
  }
}
