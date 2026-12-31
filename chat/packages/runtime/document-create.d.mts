type RequiredText = { type: 'string'; required: true };
export const createDocument: {name: 'artifact_create'; description:string; parameters: { title: RequiredText; markdown: RequiredText }};
