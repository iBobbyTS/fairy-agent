// Only model IDs from the catalogue may appear in assignments. Search has its own providers.
export const modelCatalog = [
  {id: 'flash', model: 'flash', name: 'DeepSeek Flash', provider: 'opencode-go', contextWindow: 128_000, memorySupported: true},
  {id: 'pro', model: 'pro', name: 'DeepSeek Pro', provider: 'opencode-go', contextWindow: 128_000, memorySupported: true},
  {id: 'other:vision', model: 'vision', name: 'Example Vision', provider: 'other', contextWindow: 8192, memorySupported: false},
];
export const searchProviders = {
  order: ['codex', 'deepseek'],
  items: [
    {id: 'codex', name: 'Codex Search', available: true, unavailableUntil: null},
    {id: 'deepseek', name: 'DeepSeek Search', available: true, unavailableUntil: null},
  ],
};

// The browser tests can substitute full panel bundles via the environment.
export const modelPanelContract = `
export function mountModelSettings(root, endpoint) {
  const label = document.createElement('p');
  const save = document.createElement('button');
  save.textContent = 'Save fixture model access';
  root.append(label, save);
  const request = fetch(endpoint).then(response => response.json());
  void request.then(() => { label.textContent = 'Model panel fixture'; });
  save.onclick = async () => {
    const {assignments, assignmentRevision, searchProviders} = await request;
    const response = await fetch(endpoint, {
      method: 'PATCH', headers: {'content-type': 'application/json'},
      body: JSON.stringify({assignments, assignmentRevision, searchProviders: {order: searchProviders.order}}),
    });
    if (response.ok) label.textContent = 'Model access fixture saved';
  };
  return () => { label.remove(); save.remove(); };
}
`;

export const organizerPanelContract = `
export function mountChatOrganizer(root, apiBase) {
  const label = document.createElement('p');
  const save = document.createElement('button');
  const endpoint = apiBase + '/model-settings';
  save.textContent = 'Save fixture organizer model';
  root.append(label, save);
  const request = fetch(endpoint).then(response => response.json());
  void request.then(() => { label.textContent = 'Organizer panel fixture'; });
  save.onclick = async () => {
    const {models} = await request;
    const response = await fetch(endpoint, {
      method: 'PATCH', headers: {'content-type': 'application/json'}, body: JSON.stringify({organizerModel: models[1].id}),
    });
    if (response.ok) label.textContent = 'Organizer model fixture saved';
  };
  return () => { label.remove(); save.remove(); };
}
`;
