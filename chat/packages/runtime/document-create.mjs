export const createDocument = {
  name: 'artifact_create',
  description: 'Create a new editable Markdown document in the shared library. Provide title and markdown. Returns the exact saved revision and shows a card automatically. For an existing document use artifact_edit. Do not repeat creation after an uncertain outcome: search the library first.',
  parameters: { title: { type: 'string', required: true }, markdown: { type: 'string', required: true } },
};
