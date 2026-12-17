export interface ChatNavigation {
  title: string;
  detail: boolean;
  sidebarOpen: boolean;
  project: boolean;
  creating: boolean;
  threadId?: string;
}

/** Browser module interface across separately deployed Portal and Chat builds. */
export type ChatLocale = 'en' | 'zh-CN';
// The Gateway also consumes navigation types without a DOM library.
export interface ChatMountOptions<Viewport> {
  apiBase?: string;
  startInList?: boolean;
  syncLocation?: boolean;
  locale?: ChatLocale;
  desktopQuery?: Viewport;
  onPortalNavigation?: (state: ChatNavigation) => void;
}

type Cleanup = void | (() => void);
type PortalOptions<V> = Required<Omit<ChatMountOptions<V>, 'locale'>> & {locale?: ChatLocale};
export interface ChatModule<Root, Viewport> {
  mount(root: Root, options: PortalOptions<Viewport>): Cleanup | Promise<Cleanup>;
  setLanguage?: (locale: ChatLocale) => void;
  setArtifactPanel?: (open: boolean) => void;
}
