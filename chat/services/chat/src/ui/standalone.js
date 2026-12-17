import { languagePreferenceKey, mount, syncStandaloneLanguage } from './chat.js';

syncStandaloneLanguage();
window.addEventListener('languagechange', syncStandaloneLanguage);
window.addEventListener('storage', event => {
  if (event.key === languagePreferenceKey || event.key === null) syncStandaloneLanguage();
});
mount(document.querySelector('#chat'), { apiBase: '/api/chat', syncLocation: true });
