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
  throw new Error('Unexpected upstream in the model-management test.');
};
