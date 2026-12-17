// Evaluate in a signed-in production Portal tab. No account data or credentials are returned.
(async () => {
  if (location.origin !== "https://fairy.ibobby.app") throw new Error("Open the production Portal first");
  const checks = {
    "/__portal/shell.js": null,
    "/__portal/chat.js": null,
    "/__portal/model-settings.js": null,
    "/api/chat/models": data => Array.isArray(data.models) && data.models.length > 0,
    "/api/chat/threads": Array.isArray,
    "/api/chat/artifacts": data => Array.isArray(data.items),
    "/api/platform/models": data => data.applied === true && Boolean(data.assignments?.ambient?.defaultModel),
    "/api/ambient/assistants": data => Array.isArray(data.assistants),
    "/api/ambient/sources": data => Array.isArray(data.sources),
    "/api/connectors/accounts": data => Array.isArray(data.accounts),
  };
  const results = await Promise.all(Object.entries(checks).map(async ([path, check]) => {
    try {
      const response = await fetch(path, {cache: "no-store", redirect: "error", signal: AbortSignal.timeout(16000)});
      const type = response.headers.get("content-type") || "";
      const result = {path, status: response.status, ok: false};
      if (response.status !== 200) return result;
      if (check) {
        result.ok = type.includes("application/json") && check(await response.json());
      } else if (type.includes("javascript")) {
        const bytes = await response.arrayBuffer();
        result.ok = bytes.byteLength > 0;
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
        result.sha256 = Array.from(digest, b => b.toString(16).padStart(2, "0")).join("");
      }
      return result;
    } catch (error) {
      return {path, ok: false, error: error.name};
    }
  }));
  return {ok: results.every(result => result.ok), results};
})()
