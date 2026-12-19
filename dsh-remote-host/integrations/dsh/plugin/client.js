// Generated from client.ts by npm run build:plugin.
window.__ModuleLoader__.load({
    id: 'dsh-cloudflare-registry',
    factory() {
        function setupMobileComposer() {
            if (!window.matchMedia('(pointer: coarse)').matches)
                return () => { };
            let host = window;
            try {
                // Portal serves the device frame on the same origin. Its VisualViewport
                // reports the OS keyboard; an iframe's viewport only reports its frame size.
                if (window.parent.document)
                    host = window.parent;
            }
            catch { /* standalone fallback if we cannot inspect an embedding page */ }
            const viewport = host.visualViewport;
            if (!viewport)
                return () => { };
            const root = document.documentElement;
            const keyboardAttribute = 'data-agent-composer-keyboard';
            const style = document.createElement('style');
            // This DSH-owned dock sits below the composer card and reserves a full row
            // even before stats load. Hide the row itself, not individual readings.
            style.textContent = 'html[' + keyboardAttribute + '] [data-composer-dock] { display: none !important; }';
            document.head.append(style);
            function update() {
                if (!viewport || viewport.scale !== 1 || viewport.height <= 0)
                    return;
                // Ignore small differences from the browser toolbar/viewport rounding.
                const obscuredHeight = host.document.documentElement.clientHeight - viewport.height;
                root.toggleAttribute(keyboardAttribute, obscuredHeight >= 100);
            }
            // Portal resizes the frame when the keyboard appears. Listen in this
            // document so a frame that is navigated away never leaves listeners on Portal.
            const localViewport = window.visualViewport;
            localViewport?.addEventListener('resize', update);
            window.addEventListener('resize', update);
            window.addEventListener('pageshow', update);
            update();
            return () => {
                localViewport?.removeEventListener('resize', update);
                window.removeEventListener('resize', update);
                window.removeEventListener('pageshow', update);
                root.removeAttribute(keyboardAttribute);
                style.remove();
            };
        }
        const inject = ['sessions'];
        const VIEW_PATH = '/api/dsh-cf-notifications/view';
        const HEARTBEAT_MS = 10_000;
        // The Host expires reports after 30s; 10s beats keep the entry fresh, while
        // a hidden window or backgrounded phone frame stops reporting instead.
        function apply(ctx) {
            ctx.effect(setupMobileComposer, 'dsh-cf-registry: mobile composer');
            const list = ctx.sessions && ctx.sessions.list;
            if (!list || typeof list.getSnapshot !== 'function' || typeof list.subscribe !== 'function')
                return;
            let client = '';
            try {
                client = (crypto && crypto.randomUUID) ? crypto.randomUUID()
                    : Math.random().toString(36).slice(2) + Date.now().toString(36);
            }
            catch (e) {
                client = Math.random().toString(36).slice(2) + Date.now().toString(36);
            }
            let queued;
            let inflight = false;
            let lastSent;
            function report(sessionId) {
                queued = sessionId;
                if (inflight)
                    return;
                inflight = true;
                const pump = async () => {
                    try {
                        while (queued !== undefined) {
                            const body = JSON.stringify({ client, sessionId: queued });
                            queued = undefined;
                            try {
                                await fetch(VIEW_PATH, {
                                    method: 'POST',
                                    headers: { 'content-type': 'application/json' },
                                    body,
                                    cache: 'no-store',
                                    keepalive: true,
                                    credentials: 'same-origin',
                                });
                            }
                            catch (e) { /* a missed beat only shortens the visible window */ }
                        }
                    }
                    finally {
                        inflight = false;
                    }
                };
                void pump();
            }
            // 0.2.x has no list `current`: the conversation view holds the `mainView`
            // reference, so infer the viewed session from it (the same read the UI's
            // own title bar and dsh-sound use).
            const viewedSessionId = () => {
                let snap;
                try {
                    snap = list.getSnapshot();
                }
                catch (e) {
                    return null;
                }
                if (!snap || typeof snap !== 'object')
                    return null;
                if (typeof snap.current === 'string' && snap.current)
                    return snap.current;
                const ids = Array.isArray(snap.ids) ? snap.ids : [];
                const byId = snap.byId || {};
                for (const id of ids) {
                    const row = byId[id];
                    if (row && row.retainedBy && row.retainedBy.mainView > 0)
                        return row.id || id;
                }
                for (const key of Object.keys(byId)) {
                    const row = byId[key];
                    if (row && row.retainedBy && row.retainedBy.mainView > 0)
                        return row.id || key;
                }
                return null;
            };
            function visible() {
                try {
                    return document.visibilityState === 'visible';
                }
                catch (e) {
                    return true;
                }
            }
            let pageHidden = false;
            let heartbeat;
            function push(force) {
                const id = !pageHidden && visible() ? viewedSessionId() : null;
                if (!force && id === lastSent)
                    return;
                lastSent = id;
                clearTimeout(heartbeat);
                if (id != null)
                    heartbeat = setTimeout(() => push(true), HEARTBEAT_MS);
                report(id);
            }
            const stopList = list.subscribe(() => push(false));
            push(false); // report the initial state as soon as the list answers
            const onVisibility = () => push(true);
            const onLeave = () => { pageHidden = true; push(false); };
            const onShow = () => { pageHidden = false; push(false); };
            document.addEventListener('visibilitychange', onVisibility);
            window.addEventListener('pagehide', onLeave);
            window.addEventListener('pageshow', onShow);
            ctx.effect(() => () => {
                clearTimeout(heartbeat);
                document.removeEventListener('visibilitychange', onVisibility);
                window.removeEventListener('pagehide', onLeave);
                window.removeEventListener('pageshow', onShow);
                try {
                    if (typeof stopList === 'function')
                        stopList();
                }
                catch (e) { /* already released */ }
            }, 'dsh-cf-notifications: view reports');
        }
        return { apply, inject };
    },
});
