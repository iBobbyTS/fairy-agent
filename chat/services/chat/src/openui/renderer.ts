import { createElement, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { Renderer, type ActionEvent } from '@openuidev/react-lang';
import { ThemeProvider } from '@openuidev/intelligent-ui-library';
import { OpenUiApi } from './api';
import { runLibraryAction } from './actions';
import { library } from './library';
import { normalizeTwoArgMinMax } from './min-max';
import { runPreview, type PreviewHooks } from './preview';
import '@agent/ui/colors.css';
import './components/theme.css';
import './components/components.css';
import './components/map/map.css';
import './table-scroll.css';

// ThemeProvider also applies these colors to its detached popovers and menus.
const text = 'var(--agent-text)';
const muted = 'var(--agent-text-muted)';
const raised = 'var(--agent-raised)';
const subtle = 'var(--agent-subtle)';
const selected = 'var(--agent-selected)';
const border = 'var(--agent-border)';
const focus = 'var(--agent-focus)';
const action = 'var(--agent-action)';
const onAction = 'var(--agent-on-action)';
const theme = {
  background: 'var(--agent-page)',
  foreground: 'var(--agent-page)',
  popoverBackground: raised,
  overlay: 'var(--agent-scrim)',
  highlight: subtle,
  highlightStrong: selected,
  textNeutralPrimary: text,
  textNeutralSecondary: muted,
  textNeutralTertiary: muted,
  textNeutralLink: text,
  textBrand: text,
  textAccentPrimary: onAction,
  textAccentSecondary: onAction,
  textAccentTertiary: onAction,
  interactiveAccentDefault: action,
  interactiveAccentHover: 'var(--agent-action-hover)',
  interactiveAccentPressed: action,
  interactiveAccentDisabled: subtle,
  borderDefault: border,
  borderInteractive: 'var(--agent-border-strong)',
  borderInteractiveSelected: focus,
  borderAccent: border,
  borderAccentEmphasis: focus,
  infoBackground: subtle,
  successBackground: subtle,
  alertBackground: selected,
  dangerBackground: selected,
  purpleBackground: subtle,
  pinkBackground: subtle,
  textInfoPrimary: text,
  textSuccessPrimary: text,
  textAlertPrimary: text,
  textDangerPrimary: text,
  textPurplePrimary: text,
  textPinkPrimary: text,
  intelligentHover: 'var(--agent-hover)',
  intelligentPressed: selected,
  intelligentSurface: subtle,
  intelligentSurfaceStrong: selected,
  intelligentBorder: border,
  intelligentBorderStrong: 'var(--agent-border-strong)',
  intelligentFocus: focus,
  intelligentOnInk: onAction,
  intelligentInkHover: 'var(--agent-action-hover)',
  intelligentChart1: action,
} satisfies NonNullable<ComponentProps<typeof ThemeProvider>['lightTheme']>;

interface View {
  program: string;
  streaming: boolean;
  dark: boolean;
}

export function mountOpenUi(
  target: HTMLElement,
  apiBase: string,
  state: Record<string, unknown> | undefined,
  onStateUpdate: (state: Record<string, unknown>) => void,
  onFollowup: (message: string, values: Record<string, unknown> | undefined) => void,
) {
  function onAction(event: ActionEvent) {
    if (event.type === 'continue_conversation' && event.humanFriendlyMessage?.trim()) {
      onFollowup(event.humanFriendlyMessage, event.formState);
    } else if (event.type === 'open_url') {
      const url = event.params?.url;
      if (typeof url === 'string' && /^https?:\/\//i.test(url)) window.open(url, '_blank', 'noopener,noreferrer');
    } else {
      void runLibraryAction(event)?.catch(() => {});
    }
  }
  return mount(target, apiBase, state, onStateUpdate, onAction);
}

// Only for a disposable, network-isolated preview page. No chat, clipboard or URL handlers.
export function previewOpenUi(program: string, { values = [] }: { values?: number[] } = {}) {
  return runPreview(program, values, (target, hooks) => {
    const view = mount(target, '', undefined, hooks.state, hooks.action, hooks);
    view.render({ program, streaming: false, dark: false });
    return view;
  });
}

function mount(
  target: HTMLElement,
  apiBase: string,
  state: Record<string, unknown> | undefined,
  onStateUpdate: (state: Record<string, unknown>) => void,
  onAction: (event: ActionEvent) => void,
  preview?: PreviewHooks,
) {
  const root = createRoot(target, {
    onUncaughtError() { target.dataset.error = 'true'; },
  });
  return {
    render({ program, streaming, dark }: View) {
      root.render(createElement(OpenUiApi.Provider, { value: apiBase },
        createElement(ThemeProvider, { mode: dark ? 'dark' : 'light', lightTheme: theme },
          createElement(Renderer, {
            library: preview?.library ?? library, response: normalizeTwoArgMinMax(program), isStreaming: streaming,
            initialState: state, onStateUpdate, onAction,
            onParseResult: preview?.parse,
            onError(errors) {
              preview?.errors(errors);
              if (!streaming && errors.some(error => error.code === 'no-root') && !target.textContent?.trim()) {
                target.dataset.error = 'true';
              }
            },
          }))));
    },
    destroy() { root.unmount(); },
  };
}
