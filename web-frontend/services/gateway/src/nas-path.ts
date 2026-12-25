// Only data-plane requests. OAuth navigation, executable assets and control planes stay on Portal.
export const nasPath = /^\/api\/(?:chat(?!\/openui\/map-worker\.js$)|ambient|connectors(?!\/[^/]+\/callback$)|platform\/models)(?:\/|$)/;
