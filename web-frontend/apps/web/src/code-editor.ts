// The field that a text file is written in. It is a code editor, which is more than the page needs until a text file
// is opened: it is built as a module of its own, which the shell loads the first time it is shown.
let loading: Promise<typeof import('./CodeEditor.svelte')> | undefined;

export function codeEditor() {
  return (loading ??= import('./CodeEditor.svelte'));
}
