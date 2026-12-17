import type { ChatMountOptions, ChatModule } from '@agent/contracts/chat';
import { mount as mountComponent, unmount } from 'svelte';
import ChatOrganizerSettings from './ChatOrganizerSettings.svelte';
import ChatThread from './ChatThread.svelte';
import ScheduledTasks from './ScheduledTasks.svelte';
import { setArtifactPanel } from './artifact-panel';
import { currentText, languagePreferenceKey, preferredLanguage, setLanguage, type Language } from './i18n';
import { chatText } from './locale-text';
import './chat.css';

export { ChatThread, languagePreferenceKey, setArtifactPanel, setLanguage };

export function syncStandaloneLanguage() {
  const locale = preferredLanguage();
  setLanguage(locale);
  document.documentElement.lang = locale;
  document.title = currentText(chatText.chat);
}

export function mountChatOrganizer(root: HTMLElement, apiBase: string, { locale }: { locale?: Language } = {}) {
  if (locale) setLanguage(locale);
  const app = mountComponent(ChatOrganizerSettings, { target: root, props: { apiBase } });
  return () => { void unmount(app); };
}

export function mountScheduledTasks(root: HTMLElement, base: string, { locale }: { locale?: Language } = {}) {
  if (locale) setLanguage(locale);
  const app = mountComponent(ScheduledTasks, { target: root, props: { base } });
  return () => { void unmount(app); };
}

export function mount(root: HTMLElement, { apiBase, startInList, syncLocation, desktopQuery, onPortalNavigation, locale }: ChatMountOptions<MediaQueryList> = {}) {
  if (locale) setLanguage(locale);
  const app = mountComponent(ChatThread, {
    target: root,
    props: { apiBase, startInList, syncLocation, desktopQuery, navigationTarget: root, onPortalNavigation },
  });
  return () => { void unmount(app); };
}

// Check both sides of the dynamically imported API without bundling the Portal.
({ mount, setLanguage, setArtifactPanel } satisfies ChatModule<HTMLElement, MediaQueryList>);
