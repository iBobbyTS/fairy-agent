export interface DeviceSummary {
  id: string;
  label: string;
  ui: string | null;
  directOrigin?: string;
  lanOrigin?: string;
  vpnOrigin?: string;
  state: string;
  restartStatus?: string | null;
  status?: number;
  appRunning?: boolean;
  hostReady?: boolean;
}

export interface Device extends DeviceSummary {
  route?: 'direct' | 'lan' | 'vpn' | 'cloud';
  runningTasks?: number | null;
  lastCompletedAt?: number | null;
  activityError?: boolean;
  activityUnavailable?: boolean;
  sessions?: CodeSession[];
}

export interface CodeSession {
  id: string;
  title: string;
  project?: string;
  updatedAt: number;
  running: boolean;
}

export interface ChatMount {
  module: string;
  apiBase: string;
}

export type {ChatNavigation} from '@agent/contracts/chat';

export interface PortalProps {
  devices: DeviceSummary[];
  chat?: ChatMount;
}
