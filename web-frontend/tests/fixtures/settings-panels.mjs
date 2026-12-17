// Public browser mount contracts from model-management 181e99b (web/src/panel.ts)
// and chat 29524ea (services/chat/src/ui/chat.ts). The interactive tests can
// substitute those projects' full browser bundles via the environment.
export const modelPanelContract = `
export function mountModelSettings(root, endpoint) {
  const label = document.createElement('p');
  const save = document.createElement('button');
  save.textContent = 'Save fixture model access';
  root.append(label, save);
  const request = fetch(endpoint).then(response => response.json());
  void request.then(() => { label.textContent = 'Model panel fixture'; });
  save.onclick = async () => {
    const {assignments, searchProviders} = await request;
    const response = await fetch(endpoint, {
      method: 'PATCH', headers: {'content-type': 'application/json'},
      body: JSON.stringify({assignments, searchProviders: {order: searchProviders.order}}),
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
