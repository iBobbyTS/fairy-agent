export type Route = 'lan' | 'vpn' | 'direct' | 'cloud';
export interface PrivateOrigins {lanOrigin?: string; vpnOrigin?: string; directOrigin?: string}

export interface DeviceSummary extends PrivateOrigins {
  id: string;
  label: string;
  ui: string | null;
  state: string;
  restartStatus?: string | null;
  status?: number;
  appRunning?: boolean;
  hostReady?: boolean;
}

export interface Device extends DeviceSummary {
  route?: Route;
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
  nas?: Pick<PrivateOrigins, 'lanOrigin' | 'vpnOrigin'>;
  devices: DeviceSummary[];
  chat?: ChatMount;
}
