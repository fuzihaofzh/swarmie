import { create } from 'zustand';

export interface ServerEntry {
  url: string;
  label: string;
  token?: string;
}

export type ConnectionStatus = 'connecting' | 'connected' | 'disconnected' | 'error' | 'auth-required';

/** The local server is represented by this sentinel URL */
export const LOCAL_SERVER = '';

interface ServerState {
  /** Remote servers only — local is always implicit */
  servers: ServerEntry[];
  connectionStatus: Record<string, ConnectionStatus>;
  addServer: (url: string, label?: string, token?: string) => void;
  getToken: (url: string) => string | undefined;
  removeServer: (url: string) => void;
  setConnectionStatus: (url: string, status: ConnectionStatus) => void;
}

const STORAGE_KEY = 'swarmie-servers';

function loadServers(): ServerEntry[] {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
  } catch {
    return [];
  }
}

function saveServers(servers: ServerEntry[]) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(servers));
}

export const useServerStore = create<ServerState>((set) => ({
  servers: loadServers(),
  connectionStatus: {},

  addServer: (url, label, token) =>
    set((state) => {
      // Normalize: strip trailing slash
      const normalized = url.replace(/\/+$/, '');
      if (!normalized) return state;
      const existing = state.servers.find((s) => s.url === normalized);
      const entry = { url: normalized, label: label || existing?.label || normalized, token };
      const servers = existing ? state.servers.map((s) => s.url === normalized ? entry : s) : [...state.servers, entry];
      saveServers(servers);
      return { servers };
    }),

  getToken: (url) => {
    const state = useServerStore.getState();
    return state.servers.find((s) => s.url === url)?.token;
  },

  removeServer: (url) =>
    set((state) => {
      const servers = state.servers.filter((s) => s.url !== url);
      saveServers(servers);
      const connectionStatus = { ...state.connectionStatus };
      delete connectionStatus[url];
      return { servers, connectionStatus };
    }),

  setConnectionStatus: (url, status) =>
    set((state) => ({
      connectionStatus: { ...state.connectionStatus, [url]: status },
    })),
}));
