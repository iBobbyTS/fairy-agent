import { createContext, useContext } from 'react';

export const OpenUiApi = createContext('/api/chat');
export const useOpenUiApi = () => useContext(OpenUiApi);
