// A document is a Markdown file. Its name carries the extension wherever the library shows it, as the name of an
// uploaded file carries its own. A title that was stored without the extension is left as it is: the extension is
// added where the name is shown, and a name that is written for a document is stored as it was written.

// The name a document is shown by.
export function documentName(title: string) {
  return title && !/\.md$/i.test(title) ? title + '.md' : title;
}

// The name of a document without the Markdown extension.
export function documentStem(name: string) {
  return name.replace(/\.md$/i, '');
}

// The name of a file without its last extension. A leading dot belongs to the name, as it does in ".env".
export function fileStem(name: string) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(0, dot) : name;
}
