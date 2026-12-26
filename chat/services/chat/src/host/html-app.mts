// Shared by the Chat HTTP configuration and the browser. Never derive an executable origin from model text.
export const appLimit = 128 * 1024;

export function sandboxOrigin(candidate: unknown, parent?: string): string | null {
  if (typeof candidate !== 'string' || !candidate) return null;
  try {
    const url = new URL(candidate);
    if (url.origin !== candidate || url.hostname.endsWith('.')) return null;
    const local = (host: string) => host === 'localhost' || host === '127.0.0.1';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local(url.hostname))) return null;
    if (parent) {
      const here = new URL(parent);
      // Reject common sibling-domain mistakes as well as same-host alternate ports.
      // Deployments must additionally use an independent registrable domain, with no shared cookies.
      const tail = (host: string) => host.split('.').slice(-2).join('.');
      if (tail(url.hostname) === tail(here.hostname) || local(url.hostname) !== local(here.hostname)) return null;
    }
    return url.origin;
  } catch { return null; }
}

export const appPrompt = [
  'For a self-contained interactive app beyond ordinary Markdown or OpenUI (e.g. a custom simulation, canvas or audio tool), return one complete HTML document inside a fairy-app-v1 fenced block, at most 128 KiB.',
  'The user explicitly runs it in an isolated frame. Use inline CSS and JavaScript, no external resources, navigation, network, forms submitting data, persistent storage, user files, credentials or host APIs. Never embed private data. Use a responsive layout. Start sound only on an explicit in-app click with a low volume and a stop control.',
  'Ordinary code examples use normal code fences. Do not claim execution or successful validation unless actually tested.',
].join(' ');
