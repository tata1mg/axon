import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  copyToClipboard,
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  type AutocompleteItem,
  Key,
  matchesKey,
  Text,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

const CONTROL_PATH = "/_axon/litellm-onboarding";
const WIDGET_KEY = "axon-litellm-onboarding";
const COMMAND = "/axon-litellm";
// Keep this bus contract in sync with axon.ts. Carries the dashboard address, never an invite link.
const DASHBOARD_HEADER_CHANNEL = "axon:litellm-dashboard";
const REVIEW_STATE_FILE = "axon-litellm-onboarding.json";

/**
 * Persisted once the administrator-review notice has been shown, so it is not repeated
 * on every Axon start. Holds no account identifier: the relay's per-run binding is not stable.
 */
function reviewNoticeShown(): boolean {
  try {
    const state: unknown = JSON.parse(readFileSync(join(getAgentDir(), REVIEW_STATE_FILE), "utf8"));
    return (
      state !== null &&
      typeof state === "object" &&
      "reviewNoticeShown" in state &&
      state.reviewNoticeShown === true
    );
  } catch {
    return false;
  }
}

function recordReviewNoticeShown(): void {
  const directory = getAgentDir();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, REVIEW_STATE_FILE);
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(
      temporary,
      `${JSON.stringify({ schemaVersion: 1, reviewNoticeShown: true }, null, 2)}\n`,
      { mode: 0o600, flag: "wx" },
    );
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** `/axon-litellm <subcommand>` shortcuts; no argument opens the full menu. */
export const SUBCOMMANDS = Object.freeze({
  dashboard: "Open your LiteLLM dashboard",
  invite: "Create a new invite link",
  open: "Open your pending invite link",
  copy: "Copy your pending invite link",
  dismiss: "Hide the dashboard card",
} as const);
type Subcommand = keyof typeof SUBCOMMANDS;

// Keep this small public view in sync with the launcher's onboarding relay.
interface OnboardingView {
  readonly enabled: boolean;
  readonly status: string;
  readonly accountBinding: string | null;
  /** Only for an unaccepted, unexpired invite returned by ensure/invitation. */
  readonly invitationUrl: string | null;
  readonly createdAt: string | null;
  readonly expiresAt: string | null;
  readonly acceptedAt: string | null;
  readonly dashboardUrl: string | null;
  readonly created: boolean;
  readonly processing: boolean;
  readonly reason: string | null;
}

/** The pending invite link, kept in process memory only. */
interface Invitation {
  readonly accountBinding: string;
  readonly url: string;
  readonly expiresAt: string;
}

interface InvitationMemory {
  latest: Invitation | undefined;
  dismissed: boolean;
  readonly announced: Set<string>;
  reviewNoticeShown: boolean;
}

interface OnboardingSession {
  present(): void;
  show(): Promise<void>;
  run(subcommand: Subcommand): Promise<void>;
  stop(): void;
}

type RelayAction = "status" | "ensure" | "invitation" | "open";
type Command = readonly [command: string, description: string];

function relayConfiguration(): { origin: string; capability: string } | undefined {
  const origin = process.env["PI_AXON_AUTH_RELAY_URL"];
  const capability = process.env["PI_AXON_AUTH_RELAY_KEY"];
  if (!origin || !capability) return undefined;
  try {
    const url = new URL(origin);
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    )
      return undefined;
    return { origin: url.origin, capability };
  } catch {
    return undefined;
  }
}

function formatTime(value: string | null): string {
  return value ? new Date(value).toLocaleString() : "unknown";
}

function usable(invitation: Invitation | undefined, view: OnboardingView | undefined): boolean {
  return (
    invitation !== undefined &&
    view?.enabled === true &&
    view.status === "invited" &&
    invitation.accountBinding === view.accountBinding &&
    Date.parse(invitation.expiresAt) > Date.now()
  );
}

/** Hard-wrap so the whole link stays visible at any terminal width. */
function chunk(value: string, width: number): string[] {
  const lines: string[] = [];
  for (let index = 0; index < value.length; index += width)
    lines.push(value.slice(index, index + width));
  return lines.length ? lines : [""];
}

interface CardContent {
  readonly title: string;
  readonly intro: readonly string[];
  readonly highlights?: readonly string[];
  readonly link?: { readonly heading: string; readonly url: string; readonly note: string };
  readonly commands: readonly Command[];
}

/** Width-aware bordered card in the Axon header style; plain lines on narrow terminals. */
function card(theme: Theme, content: CardContent, width: number): string[] {
  const commandWidth = Math.max(...content.commands.map(([command]) => command.length)) + 2;
  if (width < 44) {
    return [
      ...wrapTextWithAnsi(theme.bold(theme.fg("accent", content.title.trim())), width),
      ...content.intro.flatMap((line) => wrapTextWithAnsi(theme.fg("muted", line), width)),
      ...(content.link ? chunk(content.link.url, Math.max(1, width)) : []),
      ...(content.link ? wrapTextWithAnsi(theme.fg("dim", content.link.note), width) : []),
      ...content.commands.map(([command]) => theme.fg("accent", command)),
    ].map((line) => truncateToWidth(line, width));
  }
  const border = (text: string) => theme.fg("borderAccent", text);
  const inner = width - 4;
  const row = (text = "") =>
    `${border("│")} ${text}${" ".repeat(Math.max(0, inner - visibleWidth(text)))} ${border("│")}`;
  const wrapped = (text: string, color: (value: string) => string) =>
    wrapTextWithAnsi(text, inner).map((line) => row(color(line)));
  const commandRows = content.commands.flatMap(([command, description]) =>
    wrapTextWithAnsi(description, Math.max(10, inner - commandWidth)).map((line, index) =>
      row(
        (index === 0
          ? theme.fg("accent", command) + " ".repeat(commandWidth - command.length)
          : " ".repeat(commandWidth)) + theme.fg("muted", line),
      ),
    ),
  );
  const title = ` ${content.title} `;
  const topRule = Math.max(0, width - 4 - visibleWidth(title));
  return [
    border("╭─") + theme.bold(theme.fg("accent", title)) + border(`${"─".repeat(topRule)}─╮`),
    ...content.intro.flatMap((line) => wrapped(line, (text) => theme.fg("text", text))),
    ...(content.highlights ?? []).flatMap((line) =>
      wrapped(`  ✓ ${line}`, (text) => theme.fg("success", text)),
    ),
    ...(content.link
      ? [
          row(),
          ...wrapped(content.link.heading, (text) => theme.bold(text)),
          ...chunk(content.link.url, inner).map((line) => row(theme.fg("accent", line))),
          ...wrapped(content.link.note, (text) => theme.fg("dim", text)),
        ]
      : []),
    row(),
    ...commandRows,
    border(`╰${"─".repeat(width - 2)}╯`),
  ].map((line) => truncateToWidth(line, width));
}

/** Promotional card shown while an unaccepted, unexpired invite link exists. */
export function inviteCard(theme: Theme, invitation: Invitation, width: number): string[] {
  return card(
    theme,
    {
      title: "✦ Your LiteLLM dashboard is ready",
      intro: ["Your personal dashboard for everything you do with Axon models:"],
      highlights: [
        "See your model usage and spend as it happens",
        "View your API keys and budgets",
        "Track activity across every model you use",
      ],
      link: {
        heading: "Activate in under a minute — open the link and set your password:",
        url: invitation.url,
        note: `Link expires ${formatTime(invitation.expiresAt)} · personal, don't share it`,
      },
      commands: [
        [`${COMMAND} open`, SUBCOMMANDS.open],
        [`${COMMAND} copy`, SUBCOMMANDS.copy],
        [`${COMMAND} invite`, SUBCOMMANDS.invite],
        [COMMAND, "All dashboard options"],
      ],
    },
    width,
  );
}

export type CardStatus = "expired" | "invited" | "other";

/** Card for unfinished setup without a usable link; an accepted invite needs no card. */
export function statusCard(theme: Theme, status: CardStatus, width: number): string[] {
  const dashboard: Command = [`${COMMAND} dashboard`, SUBCOMMANDS.dashboard];
  const invite: Command = [`${COMMAND} invite`, SUBCOMMANDS.invite];
  const menu: Command = [COMMAND, "All dashboard options"];
  const dismiss: Command = [`${COMMAND} dismiss`, SUBCOMMANDS.dismiss];
  const content: Record<CardStatus, CardContent> = {
    expired: {
      title: "✦ Activate your LiteLLM dashboard",
      intro: [
        "Your invite link expired before it was used. Get a fresh one to see your usage, spend, and keys.",
      ],
      commands: [invite, dashboard, menu, dismiss],
    },
    invited: {
      title: "✦ Activate your LiteLLM dashboard",
      intro: [
        "Your dashboard invite is waiting. Create a fresh link to set your password and see your usage, spend, and keys.",
      ],
      commands: [invite, dashboard, menu, dismiss],
    },
    other: {
      title: "✦ LiteLLM dashboard",
      intro: ["See your model usage, spend, API keys, and budgets in your personal dashboard."],
      commands: [invite, dashboard, menu, dismiss],
    },
  };
  return card(theme, content[status], width);
}

function startSession(
  ctx: ExtensionContext,
  memory: InvitationMemory,
  publishDashboard: (url: string | undefined) => void,
): OnboardingSession | undefined {
  const relay = relayConfiguration();
  const rpc = ctx.mode === "rpc" && process.env["PASEO_AGENT_ID"] !== undefined;
  if (!ctx.hasUI || (ctx.mode !== "tui" && !rpc) || process.env["CI"] || !relay) return undefined;
  const lifetime = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let view: OnboardingView | undefined;
  let checking: Promise<void> | undefined;
  let menu: Promise<void> | undefined;
  let dialog: AbortController | undefined;
  let closeSensitiveView: (() => void) | undefined;

  const request = async (action: RelayAction, body?: unknown): Promise<Response> => {
    const path = action === "status" ? CONTROL_PATH : `${CONTROL_PATH}/${action}`;
    return fetch(new URL(path, relay.origin), {
      method: action === "status" ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${relay.capability}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.any([
        lifetime.signal,
        AbortSignal.timeout(action === "ensure" || action === "invitation" ? 150_000 : 15_000),
      ]),
    });
  };

  const invalidate = (): void => {
    view = undefined;
    publishDashboard(undefined);
    dialog?.abort();
    closeSensitiveView?.();
    if (!rpc) ctx.ui.setWidget(WIDGET_KEY, undefined);
  };

  const widget = (render: (theme: Theme, width: number) => string[]): void => {
    // Transient UI only: never a session entry, assistant message, or event payload.
    ctx.ui.setWidget(WIDGET_KEY, (_tui, theme) => ({
      render: (width: number) => render(theme, width),
      invalidate: () => {},
    }));
  };

  const present = (): void => {
    if (!ctx.isIdle() || lifetime.signal.aborted) return;
    const invitation = memory.latest;
    if (view?.enabled && view.processing) {
      if (rpc) return;
      ctx.ui.setWidget(WIDGET_KEY, [
        ctx.ui.theme.fg("dim", `LiteLLM dashboard: preparing your invite link… · ${COMMAND}`),
      ]);
      return;
    }
    // Setup is done once accepted: the header link and /axon-litellm remain.
    if (memory.dismissed || !view?.enabled || view.status === "accepted") {
      if (!rpc) ctx.ui.setWidget(WIDGET_KEY, undefined);
      return;
    }
    if (view.status === "attention_required") {
      // Informational only: never a persistent card. Announce once per account.
      if (!rpc) ctx.ui.setWidget(WIDGET_KEY, undefined);
      if (memory.reviewNoticeShown || reviewNoticeShown()) return;
      memory.reviewNoticeShown = true;
      try {
        recordReviewNoticeShown();
      } catch {
        // Unwritable state only means the notice may repeat on a later start.
      }
      ctx.ui.notify(
        `LiteLLM dashboard invites for this account need administrator review. Run ${COMMAND} dashboard if you already have access.`,
        "warning",
      );
      return;
    }
    if (rpc) {
      // Paseo renders notifications, not TUI widgets. Never put the private link in
      // a notification, session entry, assistant message, or event payload.
      const pending = usable(invitation, view);
      const key = `rpc:${view.accountBinding}:${view.status}:${invitation?.url ?? ""}:${pending}`;
      if (memory.announced.has(key)) return;
      memory.announced.add(key);
      const message = pending
        ? `Your LiteLLM dashboard invite is waiting. Run ${COMMAND} open to set your password and see your model usage, spend, and keys. The link expires ${formatTime(view.expiresAt)}.`
        : view.status === "expired" || view.status === "invited"
          ? `Your LiteLLM dashboard invite ${view.status === "expired" ? "expired before it was accepted" : "is still pending"}. Run ${COMMAND} invite to create a fresh link and activate your dashboard.`
          : `Your LiteLLM dashboard setup is unfinished. Run ${COMMAND} to see your dashboard options.`;
      ctx.ui.notify(message, "warning");
      return;
    }
    if (invitation && usable(invitation, view)) {
      widget((theme, width) => inviteCard(theme, invitation, width));
      const key = `${invitation.accountBinding}:${invitation.url}`;
      if (!memory.announced.has(key)) {
        memory.announced.add(key);
        ctx.ui.notify(
          `✦ Your personal LiteLLM dashboard is ready. Activate it with ${COMMAND} open.`,
          "info",
        );
      }
      return;
    }
    const status: CardStatus =
      (["expired", "invited"] as const).find((value) => value === view?.status) ?? "other";
    widget((theme, width) => statusCard(theme, status, width));
  };

  const read = async (action: "status" | "ensure" | "invitation"): Promise<void> => {
    const response = await request(action);
    if (!response.ok) {
      await response.body?.cancel();
      invalidate();
      return;
    }
    const next = (await response.json()) as OnboardingView;
    if (lifetime.signal.aborted) return;
    if (typeof next.enabled !== "boolean" || typeof next.status !== "string") {
      invalidate();
      return;
    }
    if (view?.accountBinding !== next.accountBinding) invalidate();
    if (memory.latest && memory.latest.accountBinding !== next.accountBinding) {
      // Never keep another account's link usable.
      memory.latest = undefined;
    }
    if (next.status === "accepted" && memory.latest) {
      // Accepted while this process still offered the link.
      memory.latest = undefined;
      memory.dismissed = false;
      ctx.ui.notify(
        "✓ LiteLLM dashboard activated. Open it anytime with /axon-litellm dashboard.",
        "info",
      );
    }
    view = next;
    publishDashboard((next.enabled && next.dashboardUrl) || undefined);
    if (next.invitationUrl && next.accountBinding && next.expiresAt) {
      if (memory.latest?.url !== next.invitationUrl) memory.dismissed = false;
      memory.latest = {
        accountBinding: next.accountBinding,
        url: next.invitationUrl,
        expiresAt: next.expiresAt,
      };
    }
    present();
  };

  const settle = (action: "status" | "ensure" | "invitation"): Promise<void> =>
    read(action).catch(() => {
      // Connectivity failures must not leave a previous account's setup URL usable.
      invalidate();
    });

  const refresh = (action: "status" | "ensure" = "status"): Promise<void> => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    checking ??= settle(action).finally(() => {
      checking = undefined;
      // Another session is generating the first link; follow it until it settles.
      if (!lifetime.signal.aborted && view?.enabled && view.processing) {
        timer = setTimeout(() => {
          timer = undefined;
          void refresh();
        }, 3_000);
        timer.unref?.();
      }
    });
    return checking;
  };

  const showLink = async (invitation: Invitation): Promise<void> => {
    if (rpc) {
      // Custom views are unsupported over RPC; open the link via the validated relay.
      await open("invitation", invitation);
      return;
    }
    // Custom transient rendering avoids Pi's persisted message/session APIs.
    await ctx.ui.custom<void>((_tui, _theme, _keys, done) => {
      const finish = () => done();
      closeSensitiveView = finish;
      const text = new Text(
        `LiteLLM dashboard invite link\nExpires: ${formatTime(invitation.expiresAt)}\n\n${invitation.url}\n\nPress Enter or Escape to close.`,
        1,
        1,
      );
      return {
        render: (width) => text.render(width),
        invalidate: () => text.invalidate(),
        handleInput: (data) => {
          if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter)) finish();
        },
        dispose: () => {
          if (closeSensitiveView === finish) closeSensitiveView = undefined;
        },
      };
    });
  };

  const unavailable = (): void => {
    ctx.ui.notify(
      view?.status === "attention_required"
        ? "LiteLLM dashboard access needs administrator review for this account."
        : "LiteLLM dashboard setup is unavailable right now. Try again shortly.",
      "warning",
    );
  };

  const ready = async (): Promise<boolean> => {
    if (!ctx.isIdle()) {
      ctx.ui.notify("Open dashboard setup after the current turn finishes.", "info");
      return false;
    }
    // Ensure never regenerates a recorded link; it only refreshes acceptance.
    await refresh("ensure");
    if (!view?.enabled || lifetime.signal.aborted) {
      unavailable();
      return false;
    }
    return true;
  };

  const open = async (target: "invitation" | "dashboard", invitation?: Invitation) => {
    // The relay re-checks the live account and validates the link's origin itself.
    const response = await request("open", {
      accountBinding: invitation?.accountBinding ?? view?.accountBinding,
      target,
      ...(invitation ? { url: invitation.url } : {}),
    });
    await response.body?.cancel();
    ctx.ui.notify(
      response.ok
        ? "Opened LiteLLM in your browser."
        : "Could not open the browser. Copy the link and open it manually.",
      response.ok ? "info" : "warning",
    );
  };

  const generate = async (): Promise<void> => {
    const before = memory.latest;
    // Explicit generation always reaches the backend, after any in-flight read.
    await checking;
    await settle("invitation");
    const invitation = memory.latest;
    if (!invitation || invitation === before || !usable(invitation, view)) {
      unavailable();
      return;
    }
    ctx.ui.notify("Generated a new LiteLLM dashboard invite link.", "info");
    await showLink(invitation);
  };

  const pending = (): Invitation | undefined => {
    const invitation = memory.latest;
    if (invitation && usable(invitation, view)) return invitation;
    ctx.ui.notify(
      view?.status === "accepted"
        ? `Your dashboard is already active. Use ${COMMAND} dashboard, or ${COMMAND} invite for a new link.`
        : `No active invite link. Run ${COMMAND} invite to create one.`,
      "info",
    );
    return undefined;
  };

  const run = async (subcommand: Subcommand): Promise<void> => {
    if (subcommand === "dismiss") {
      memory.dismissed = true;
      present();
      return;
    }
    if (!(await ready())) return;
    if (subcommand === "dashboard") await open("dashboard");
    else if (subcommand === "invite") await generate();
    else {
      const invitation = pending();
      if (!invitation) return;
      if (subcommand === "open") await open("invitation", invitation);
      else if (rpc) {
        ctx.ui.notify(`Run ${COMMAND} open to activate your dashboard in the browser.`, "info");
      } else {
        await copyToClipboard(invitation.url);
        ctx.ui.notify("Invite link copied. Treat it as private.", "info");
      }
    }
  };

  const title = (current: OnboardingView): string => {
    if (current.status === "attention_required")
      return "LiteLLM dashboard · needs administrator review";
    if (current.status === "accepted") return "✓ LiteLLM dashboard · active";
    if (current.status === "invited")
      return `✦ LiteLLM dashboard · invite pending, expires ${formatTime(current.expiresAt)}`;
    if (current.status === "expired") return "✦ LiteLLM dashboard · your invite link expired";
    return "✦ LiteLLM dashboard · track your model usage, spend, and keys";
  };

  const show = async (): Promise<void> => {
    if (!(await ready()) || !view) return;
    const invitation = usable(memory.latest, view) ? memory.latest : undefined;
    const choices = [
      ...(invitation
        ? ["Open invite link", ...(rpc ? [] : ["Copy invite link", "Show invite link"])]
        : []),
      "Open LiteLLM dashboard",
      invitation || view.createdAt ? "Generate new invite link" : "Generate invite link",
      ...(!memory.dismissed && view.status !== "accepted" ? ["Dismiss card"] : []),
      "Close",
    ];
    dialog = new AbortController();
    const choice = await ctx.ui.select(title(view), choices, {
      signal: AbortSignal.any([lifetime.signal, dialog.signal]),
    });
    dialog = undefined;
    if (!choice || choice === "Close" || lifetime.signal.aborted) return;
    if (choice === "Dismiss card") {
      memory.dismissed = true;
      present();
      return;
    }
    if (choice === "Generate invite link" || choice === "Generate new invite link") {
      await generate();
      return;
    }
    if (choice === "Open LiteLLM dashboard") {
      await open("dashboard");
      return;
    }
    // Link actions need a live, same-account link after an unanswered menu.
    if (!invitation || !usable(invitation, view) || memory.latest !== invitation) {
      ctx.ui.notify("The invite link is no longer available. Generate a new one.", "warning");
      return;
    }
    if (choice === "Open invite link") await open("invitation", invitation);
    else if (choice === "Copy invite link") {
      await copyToClipboard(invitation.url);
      ctx.ui.notify("Invite link copied. Treat it as private.", "info");
    } else if (choice === "Show invite link") await showLink(invitation);
  };

  const guarded = (task: () => Promise<void>): Promise<void> => {
    menu ??= task()
      .catch(() => {
        if (!lifetime.signal.aborted)
          ctx.ui.notify("Could not access dashboard setup. Retry when ready.", "warning");
      })
      .finally(() => {
        menu = undefined;
      });
    return menu;
  };

  // Generates the link only when none was ever recorded; otherwise checks acceptance.
  void refresh("ensure");
  return {
    present,
    show: () => guarded(show),
    run: (subcommand) => guarded(() => run(subcommand)),
    stop() {
      lifetime.abort();
      if (timer !== undefined) clearTimeout(timer);
      invalidate();
    },
  };
}

export function subcommandCompletions(prefix: string): AutocompleteItem[] | null {
  const items = Object.entries(SUBCOMMANDS)
    .filter(([name]) => name.startsWith(prefix.trim()))
    .map(([name, description]) => ({ value: name, label: name, description }));
  return items.length ? items : null;
}

export default function axonLiteLLMOnboarding(pi: ExtensionAPI): void {
  const memory: InvitationMemory = {
    latest: undefined,
    dismissed: false,
    announced: new Set(),
    reviewNoticeShown: false,
  };
  let session: OnboardingSession | undefined;
  let context: ExtensionContext | undefined;
  const start = (ctx: ExtensionContext) => {
    session?.stop();
    context = ctx;
    session = startSession(ctx, memory, (url) => pi.events.emit(DASHBOARD_HEADER_CHANNEL, url));
  };
  pi.on("session_start", (_event, ctx) => start(ctx));
  pi.on("agent_settled", () => {
    // A turn ending may make the UI idle, but must never trigger network I/O.
    session?.present();
  });
  pi.events.on("axon:auth-changed", () => {
    if (context) start(context);
  });
  pi.on("session_shutdown", () => {
    session?.stop();
    session = undefined;
    context = undefined;
  });
  pi.registerCommand("axon-litellm", {
    description: "LiteLLM dashboard: open it, or open/copy/create your invite link",
    getArgumentCompletions: subcommandCompletions,
    handler: async (args, ctx) => {
      const subcommand = args.trim().toLowerCase();
      if (subcommand && !Object.hasOwn(SUBCOMMANDS, subcommand)) {
        ctx.ui.notify(`Usage: ${COMMAND} [${Object.keys(SUBCOMMANDS).join("|")}]`, "warning");
        return;
      }
      if (!session) {
        ctx.ui.notify("Dashboard setup is available in the Axon TUI and Paseo GUI.", "info");
        return;
      }
      if (subcommand) await session.run(subcommand as Subcommand);
      else await session.show();
    },
  });
}
