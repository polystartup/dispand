/** Google's authorization server, the only one the provided Google client is ever sent to. */
export const GOOGLE_ISSUER = "https://accounts.google.com";

/** Microsoft's authorization server for every account (work, school and personal): its `common` endpoints. */
export const MICROSOFT_ISSUER = "https://login.microsoftonline.com/common/v2.0";

/**
 * The vendors whose OAuth client an install may provide: the authorization server (`issuer`, as its
 * metadata names it) that client is ever sent to, and the prefix of the settings that hold it
 * (`<prefix>_OAUTH_CLIENT_ID` and `_SECRET`).
 */
export const PROVIDED_CLIENTS = {
  google: { vendor: "Google", issuer: GOOGLE_ISSUER, settings: "GOOGLE" },
  microsoft: { vendor: "Microsoft", issuer: MICROSOFT_ISSUER, settings: "MICROSOFT" },
  slack: { vendor: "Slack", issuer: "https://mcp.slack.com", settings: "SLACK" },
  hubspot: { vendor: "HubSpot", issuer: "https://mcp.hubspot.com", settings: "HUBSPOT" },
  asana: { vendor: "Asana", issuer: "https://app.asana.com", settings: "ASANA" },
  dropbox: { vendor: "Dropbox", issuer: "https://www.dropbox.com", settings: "DROPBOX" },
  box: { vendor: "Box", issuer: "https://api.box.com", settings: "BOX" },
  zoom: { vendor: "Zoom", issuer: "https://zoom.us", settings: "ZOOM" },
  docusign: { vendor: "DocuSign", issuer: "https://mcp.docusign.com", settings: "DOCUSIGN" },
} as const;
