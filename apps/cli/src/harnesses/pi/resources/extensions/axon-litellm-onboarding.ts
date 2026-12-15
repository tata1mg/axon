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
  readonly invitationUrl: string | null;
  readonly expiresAt: string | null;
  readonly dashboardUrl: string | null;
  readonly processing: boolean;
  readonly reason: string | null;
}

interface OnboardingSession {
  present(): void;
  show(): Promise<void>;
  stop(): void;
}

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

function startSession(
  ctx: ExtensionContext,
  announced: Set<string>,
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

  const request = async (
    action: "status" | "ensure" | "open",
    body?: unknown,
  ): Promise<Response> => {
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
        AbortSignal.timeout(action === "ensure" ? 150_000 : 15_000),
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
    if (!view?.enabled || view.status === "complete") {
      ctx.ui.setWidget(WIDGET_KEY, undefined);
      return;
    }
    let text = `LiteLLM dashboard: preparing access… · ${COMMAND}`;
    if (view.status === "pending") {
      const expires = view.expiresAt ? new Date(view.expiresAt).toLocaleString() : "unknown";
      text = `LiteLLM setup pending · expires ${expires} · ${COMMAND}`;
    } else if (view.status === "expired") {
      text = `LiteLLM setup link expired · ${view.processing ? "renewing…" : COMMAND}`;
    } else if (view.status === "attention_required") {
      text = `LiteLLM dashboard setup needs administrator review · ${COMMAND}`;
    } else if (view.status === "unavailable" || view.reason === "temporarily_unavailable") {
      text = `LiteLLM dashboard setup status unavailable · ${COMMAND}`;
    }
    ctx.ui.setWidget(WIDGET_KEY, [ctx.ui.theme.fg("dim", text)]);
    // No URL in a toast, session entry, assistant message, or event payload.
    if (view.status === "pending" && view.invitationUrl) {
      const key = `${view.accountBinding}:${view.expiresAt}`;
      if (!announced.has(key)) {
        announced.add(key);
        ctx.ui.notify(
          `Your LiteLLM dashboard invitation is ready. Run ${COMMAND} to open setup.`,
          "info",
        );
      }
    }
  };

  const read = async (ensure: boolean): Promise<void> => {
    const response = await request(ensure ? "ensure" : "status");
    if (!response.ok) {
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
    view = next;
    if (!ensure && next.enabled && next.status === "not_started") {
      await read(true);
      return;
    }
    present();
  };

  const refresh = (ensure = false): Promise<void> => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    checking ??= read(ensure)
      .catch(() => {
        // Connectivity failures must not leave a previous account's setup URL usable.
        invalidate();
      })
      .finally(() => {
        checking = undefined;
        // Only an in-flight send gets background refreshes. Ordinary pending
        // invitations are checked at startup or through an explicit user action.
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

  const showLink = async (url: string, expiresAt: string | null): Promise<void> => {
    // Custom transient rendering avoids Pi's persisted message/session APIs.
    await ctx.ui.custom<void>((_tui, _theme, _keys, done) => {
      const finish = () => done();
      closeSensitiveView = finish;
      const expiry = expiresAt ? new Date(expiresAt).toLocaleString() : "unknown";
      const text = new Text(
        `LiteLLM setup link\nExpires: ${expiry}\n\n${url}\n\nPress Enter or Escape to close.`,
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

  const show = async (): Promise<void> => {
    if (!ctx.isIdle()) {
      ctx.ui.notify("Open dashboard setup after the current turn finishes.", "info");
      return;
    }
    await refresh(true);
    if (!view?.enabled || lifetime.signal.aborted) {
      ctx.ui.notify(
        "Dashboard setup is unavailable here. Check your Axon login and try again.",
        "warning",
      );
      return;
    }
    const expectedBinding = view.accountBinding;
    const choices = [
      ...(view.invitationUrl ? ["Open setup", "Copy link", "Show link"] : []),
      ...(view.status === "complete" ? ["Open LiteLLM dashboard"] : []),
      "Check status",
      "Dismiss",
    ];
    dialog = new AbortController();
    const choice = await ctx.ui.select("LiteLLM dashboard setup", choices, {
      signal: AbortSignal.any([lifetime.signal, dialog.signal]),
    });
    dialog = undefined;
    if (!choice || choice === "Dismiss" || lifetime.signal.aborted) return;
    if (choice === "Check status") {
      await refresh(true);
      const unavailable = !view || view.status === "unavailable";
      ctx.ui.notify(
        unavailable
          ? "LiteLLM dashboard setup status is unavailable. Try again when ready."
          : view.status === "complete"
            ? "LiteLLM dashboard setup is complete."
            : "Dashboard setup status refreshed.",
        unavailable ? "warning" : "info",
      );
      return;
    }
    if (choice === "Open setup" || choice === "Open LiteLLM dashboard") {
      // The relay's open handler checks the live account and invitation itself.
      // Avoid a second status lookup immediately before that authoritative read.
      const response = await request("open", {
        accountBinding: expectedBinding,
        target: choice === "Open setup" ? "setup" : "dashboard",
      });
      ctx.ui.notify(
        response.ok
          ? "Opened LiteLLM in your browser."
          : "Could not open setup. Check status, or copy the link to another browser.",
        response.ok ? "info" : "warning",
      );
      return;
    }
    // Copy/show actions need the same live validation after an unanswered menu.
    await refresh();
    if (!view || view.accountBinding !== expectedBinding) {
      ctx.ui.notify("Your Axon account changed. Open dashboard setup again.", "warning");
      return;
    }
    if (view.invitationUrl && view.expiresAt && Date.parse(view.expiresAt) > Date.now()) {
      if (choice === "Copy link") {
        await copyToClipboard(view.invitationUrl);
        ctx.ui.notify("Setup link copied. Treat it as private.", "info");
      } else if (choice === "Show link") {
        await showLink(view.invitationUrl, view.expiresAt);
      }
    } else {
      ctx.ui.notify("The setup link is no longer available. Check status again.", "warning");
    }
  };

  void refresh(true);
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
  const announced = new Set<string>();
  let session: OnboardingSession | undefined;
  let context: ExtensionContext | undefined;
  const start = (ctx: ExtensionContext) => {
    session?.stop();
    context = ctx;
    session = startSession(ctx, announced);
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
    description: "View LiteLLM dashboard setup, open an invitation, or check its status",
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
