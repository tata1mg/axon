/**
 * The page the browser lands on when an OIDC sign-in returns to the CLI's loopback server.
 *
 * It is shown before the CLI redeems the authorization code, so success is worded as "approved":
 * the terminal confirms when the session is saved. Self-contained (no scripts, fonts or remote
 * assets) and locked down with a CSP, because it is served from 127.0.0.1 by the CLI itself.
 */

import { PRODUCT_IDENTITY } from "../../product/identity.ts";

export type CallbackPageKind = "approved" | "cancelled" | "expired";

interface PageContent {
  readonly status: number;
  readonly tone: "success" | "neutral" | "warning";
  readonly title: string;
  readonly message: string;
  /** A command to show, for pages that ask the user to try again. */
  readonly command?: string;
  readonly icon: string;
}

const ICON_ATTRIBUTES =
  'viewBox="0 0 24 24" width="26" height="26" fill="none" ' +
  'stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"';
const ICONS = {
  check: `<svg ${ICON_ATTRIBUTES}><path d="M20 6 9 17l-5-5"/></svg>`,
  cross: `<svg ${ICON_ATTRIBUTES}><path d="M18 6 6 18M6 6l12 12"/></svg>`,
  clock: `<svg ${ICON_ATTRIBUTES}><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`,
};

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function content(kind: CallbackPageKind): PageContent {
  const { displayName, command } = PRODUCT_IDENTITY;
  const retry = `${command} auth login`;
  switch (kind) {
    case "approved":
      return {
        status: 200,
        tone: "success",
        title: "Sign-in approved",
        message: `${displayName} is finishing sign-in in your terminal. You can close this tab.`,
        icon: ICONS.check,
      };
    case "cancelled":
      return {
        status: 200,
        tone: "neutral",
        title: "Sign-in cancelled",
        message: "Nothing was changed. To try again, run this in your terminal:",
        command: retry,
        icon: ICONS.cross,
      };
    case "expired":
      return {
        status: 400,
        tone: "warning",
        title: "This sign-in link is no longer valid",
        message:
          "It belongs to an earlier or different sign-in attempt. Start again from your terminal:",
        command: retry,
        icon: ICONS.clock,
      };
  }
}

// Neutral palette mirrors the admin console (shadcn tokens); tones only tint the status badge.
const STYLES = `
:root{color-scheme:light dark;--bg:oklch(0.985 0 0);--card:oklch(1 0 0);--fg:oklch(0.145 0 0);
--muted:oklch(0.556 0 0);--border:oklch(0.922 0 0);--code:oklch(0.97 0 0);
--success:oklch(0.6 0.16 150);--neutral:oklch(0.556 0 0);--warning:oklch(0.68 0.16 65)}
@media (prefers-color-scheme:dark){:root{--bg:oklch(0.145 0 0);--card:oklch(0.205 0 0);--fg:oklch(0.985 0 0);
--muted:oklch(0.708 0 0);--border:oklch(1 0 0 / 10%);--code:oklch(0.269 0 0);
--success:oklch(0.72 0.17 150);--neutral:oklch(0.708 0 0);--warning:oklch(0.78 0.15 70)}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--fg);
font:15px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
-webkit-font-smoothing:antialiased}
main{width:100%;max-width:420px;padding:36px 32px 28px;text-align:center;background:var(--card);
border:1px solid var(--border);border-radius:14px;box-shadow:0 1px 2px oklch(0 0 0 / 4%),0 8px 24px oklch(0 0 0 / 6%);
animation:rise .35s ease-out both}
.badge{width:56px;height:56px;margin:0 auto 20px;display:grid;place-items:center;border-radius:50%;
color:var(--tone);background:color-mix(in oklch,var(--tone) 14%,transparent);
box-shadow:0 0 0 6px color-mix(in oklch,var(--tone) 6%,transparent)}
main[data-tone=success]{--tone:var(--success)}main[data-tone=neutral]{--tone:var(--neutral)}
main[data-tone=warning]{--tone:var(--warning)}
h1{margin:0 0 8px;font-size:20px;font-weight:600;letter-spacing:-0.01em}
p{margin:0;color:var(--muted)}
code{display:inline-block;margin-top:16px;padding:8px 14px;border:1px solid var(--border);border-radius:8px;
background:var(--code);color:var(--fg);font:13px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
user-select:all}
footer{margin-top:28px;padding-top:16px;border-top:1px solid var(--border);font-size:12px;color:var(--muted)}
@keyframes rise{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){main{animation:none}}
`;

export function renderCallbackPage(kind: CallbackPageKind): string {
  const page = content(kind);
  const product = escapeHtml(PRODUCT_IDENTITY.displayName);
  const command = page.command === undefined ? "" : `<code>${escapeHtml(page.command)}</code>`;
  return (
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="color-scheme" content="light dark">` +
    `<title>${escapeHtml(page.title)} · ${product}</title><style>${STYLES}</style></head>` +
    `<body><main data-tone="${page.tone}" role="status">` +
    `<div class="badge">${page.icon}</div>` +
    `<h1>${escapeHtml(page.title)}</h1><p>${escapeHtml(page.message)}</p>${command}` +
    `<footer>${product} CLI · served from this computer</footer>` +
    `</main></body></html>`
  );
}

export function callbackPage(kind: CallbackPageKind): Response {
  return new Response(renderCallbackPage(kind), {
    status: content(kind).status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    },
  });
}
