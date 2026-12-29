globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.origin === 'https://api.deepseek.com' && url.pathname === '/models' &&
      request.headers.get('x-api-key') === 'fake-deepseek-official') {
    return Response.json({
      object: 'list',
      data: ['deepseek-flash', 'deepseek-v4-pro'].map(id => ({
        id, object: 'model', owned_by: 'deepseek', api_capabilities: { anthropic_messages: {} },
      })),
    });
  }
  if (url.origin === 'https://chatgpt.com' && request.headers.get('chatgpt-account-id') === 'fixture') {
    const bearer = request.headers.get('authorization');
    if (url.pathname === '/backend-api/wham/usage') {
      return Response.json({}, { status: bearer === 'Bearer revoked' ? 401 : 200 });
    }
    if (url.pathname === '/backend-api/codex/models' && bearer === 'Bearer fixture-access') {
      return Response.json({ models: [
        { slug: 'gpt-6.3-astra', display_name: 'Astra', visibility: 'list', max_context_window: 872_000,
          input_modalities: ['text', 'image'], supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }] },
        { slug: 'unlisted', visibility: 'hide' },
      ] });
    }
  }
  throw new Error('Unexpected upstream in the model-management test.');
};
