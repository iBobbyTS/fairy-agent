declare module '*/.portal-shell/portal.mjs' {
  export const script: string;
  // The modules the shell loads, by the last of their address under /__portal/chunks/.
  export const modules: Record<string, string>;
  export const css: string;
}
