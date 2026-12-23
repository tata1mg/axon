import {
  copyToClipboard,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, Text } from "@earendil-works/pi-tui";

const CONTROL_PATH = "/_axon/litellm-onboarding";
const WIDGET_KEY = "axon-litellm-onboarding";
const COMMAND = "/axon-litellm";

// Keep this small public view in sync with the launcher's onboarding relay.
interface OnboardingView {
  readonly enabled: boolean;
  readonly status: string;
  readonly accountBinding: string | null;
  /** Only present in the response of the request that generated the link. */
  readonly invitationUrl: string | null;
  readonly createdAt: string | null;
  readonly expiresAt: string | null;
  readonly dashboardUrl: string | null;
  readonly created: boolean;
  readonly processing: boolean;
  readonly reason: string | null;
}

/** The most recently generated link, kept in process memory only. */
interface Invitation {
  readonly accountBinding: string;
  readonly url: string;
  readonly expiresAt: string;
}

interface InvitationMemory {
  latest: Invitation | undefined;
  dismissed: boolean;
  readonly announced: Set<string>;
}

interface OnboardingSession {
  present(): void;
  show(): Promise<void>;
  stop(): void;
}

type RelayAction = "status" | "ensure" | "invitation" | "open";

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
    invitation.accountBinding === view.accountBinding &&
    Date.parse(invitation.expiresAt) > Date.now()
  );
}

function startSession(
  ctx: ExtensionContext,
  memory: InvitationMemory,
): OnboardingSession | undefined {
  const relay = relayConfiguration();
  if (!ctx.hasUI || ctx.mode !== "tui" || process.env["CI"] || !relay) return undefined;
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
    dialog?.abort();
    closeSensitiveView?.();
    ctx.ui.setWidget(WIDGET_KEY, undefined);
  };

  const present = (): void => {
    if (!ctx.isIdle() || lifetime.signal.aborted) return;
    const invitation = memory.latest;
    if (invitation && usable(invitation, view) && !memory.dismissed) {
      // Transient UI only: never a session entry, assistant message, or event payload.
      ctx.ui.setWidget(
        WIDGET_KEY,
        (_tui, theme) =>
          new Text(
            [
              theme.fg("accent", "LiteLLM dashboard invite link") +
                theme.fg("dim", ` · expires ${formatTime(invitation.expiresAt)}`),
              invitation.url,
              theme.fg(
                "dim",
                `Open it to set your dashboard password. ${COMMAND} to open, copy, or dismiss.`,
              ),
            ].join("\n"),
            0,
            0,
          ),
      );
      const key = `${invitation.accountBinding}:${invitation.url}`;
      if (!memory.announced.has(key)) {
        memory.announced.add(key);
        ctx.ui.notify(
          `Your LiteLLM dashboard invite link is ready. Run ${COMMAND} to open it.`,
          "info",
        );
      }
      return;
    }
    if (view?.enabled && view.processing) {
      ctx.ui.setWidget(WIDGET_KEY, [
        ctx.ui.theme.fg("dim", `LiteLLM dashboard: preparing your invite link… · ${COMMAND}`),
      ]);
      return;
    }
    ctx.ui.setWidget(WIDGET_KEY, undefined);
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
    view = next;
    if (next.created && next.invitationUrl && next.accountBinding && next.expiresAt) {
      memory.latest = {
        accountBinding: next.accountBinding,
        url: next.invitationUrl,
        expiresAt: next.expiresAt,
      };
      memory.dismissed = false;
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

  const show = async (): Promise<void> => {
    if (!ctx.isIdle()) {
      ctx.ui.notify("Open dashboard setup after the current turn finishes.", "info");
      return;
    }
    await refresh();
    if (!view?.enabled || lifetime.signal.aborted) {
      ctx.ui.notify(
        "LiteLLM dashboard setup is unavailable here. Check your Axon login and try again.",
        "warning",
      );
      return;
    }
    const invitation = usable(memory.latest, view) ? memory.latest : undefined;
    const choices = [
      ...(invitation ? ["Open invite link", "Copy invite link", "Show invite link"] : []),
      invitation || view.createdAt ? "Generate new invite link" : "Generate invite link",
      "Open LiteLLM dashboard",
      ...(invitation && !memory.dismissed ? ["Dismiss"] : []),
      "Close",
    ];
    const title =
      view.status === "attention_required"
        ? "LiteLLM dashboard · needs administrator review"
        : view.createdAt
          ? `LiteLLM dashboard · last invite created ${formatTime(view.createdAt)}`
          : "LiteLLM dashboard";
    dialog = new AbortController();
    const choice = await ctx.ui.select(title, choices, {
      signal: AbortSignal.any([lifetime.signal, dialog.signal]),
    });
    dialog = undefined;
    if (!choice || choice === "Close" || lifetime.signal.aborted) return;
    if (choice === "Dismiss") {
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

  // Generates the link only when none was ever recorded for this user.
  void refresh("ensure");
  return {
    present,
    show() {
      menu ??= show()
        .catch(() => {
          if (!lifetime.signal.aborted)
            ctx.ui.notify("Could not access dashboard setup. Retry when ready.", "warning");
        })
        .finally(() => {
          menu = undefined;
        });
      return menu;
    },
    stop() {
      lifetime.abort();
      if (timer !== undefined) clearTimeout(timer);
      invalidate();
    },
  };
}

export default function axonLiteLLMOnboarding(pi: ExtensionAPI): void {
  const memory: InvitationMemory = { latest: undefined, dismissed: false, announced: new Set() };
  let session: OnboardingSession | undefined;
  let context: ExtensionContext | undefined;
  const start = (ctx: ExtensionContext) => {
    session?.stop();
    context = ctx;
    session = startSession(ctx, memory);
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
    description: "Open, copy, or generate your LiteLLM dashboard invite link",
    handler: async (args, ctx) => {
      if (args.trim()) {
        ctx.ui.notify(`Usage: ${COMMAND}`, "warning");
        return;
      }
      await session?.show();
      if (!session)
        ctx.ui.notify("Dashboard setup is available in the interactive Axon TUI.", "info");
    },
  });
}
