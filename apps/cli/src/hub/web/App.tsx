import "./app.css";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { api, errorMessage, type HubSession, isRequestError } from "./api.ts";
import { CatalogProvider, useCatalog } from "./catalog/catalog-context.tsx";
import { DiscoverPage } from "./catalog/DiscoverPage.tsx";
import { catalogSummary, enabledKinds } from "./catalog/kinds.ts";
import { CatalogSkeleton } from "./catalog/status.tsx";
import { HubContext, useHub } from "./hub-context.ts";
import { McpPage } from "./mcp/McpPage.tsx";
import { SkillsPage } from "./skills/SkillsPage.tsx";
import { FeedbackProvider } from "./ui/feedback.tsx";
import { StatePanel } from "./ui/StatePanel.tsx";

const RESTART_HINT = "Run `axon hub` in your terminal and open the new link it prints.";

type Phase =
  | { readonly kind: "connecting" }
  | { readonly kind: "ready"; readonly session: HubSession }
  | {
      readonly kind: "failed";
      readonly title: string;
      readonly message?: string;
      readonly hint: string;
      readonly retry?: boolean;
    };

function failure(error: unknown, hadToken: boolean): Phase {
  if (isRequestError(error) && error.status === 401)
    return hadToken
      ? {
          kind: "failed",
          title: "This link has expired",
          message: "Hub links work once, in one browser, for five minutes.",
          hint: RESTART_HINT,
        }
      : { kind: "failed", title: "Your hub session ended", hint: RESTART_HINT };
  if (isRequestError(error) && error.status === 0)
    return {
      kind: "failed",
      title: "Can’t reach the hub",
      message: errorMessage(error),
      hint: RESTART_HINT,
    };
  return {
    kind: "failed",
    title: "Couldn’t start the hub session",
    message: errorMessage(error),
    hint: "Try again. If it keeps failing, restart `axon hub`.",
    retry: true,
  };
}

type Tab = "mcp" | "skills" | "discover";

/**
 * The organization catalog comes first: it is the hub's main feature. Then one "My …" tab per
 * installable kind.
 */
const TABS: readonly { id: Tab; label: string; feature: string; title?: string }[] = [
  {
    id: "discover",
    label: "Recommended",
    feature: "catalog",
    title: "What your organization recommends for Pi",
  },
  { id: "mcp", label: "My MCP servers", feature: "localMcps" },
  { id: "skills", label: "My skills", feature: "localSkills" },
];

/** How long the first page waits for the catalog before opening without it. */
const CATALOG_WAIT_MS = 1_500;

/** The wordmark's glyph: a small part with its pins, drawn rather than lettered. */
function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <rect x="6" y="3" width="12" height="18" />
      <path d="M2 7.5h4M2 12h4M2 16.5h4M18 7.5h4M18 12h4M18 16.5h4" />
      <path className="brand-notch" d="M10 3a2 2 0 0 0 4 0" />
    </svg>
  );
}

/** The rail: wordmark, sections, and what this page talks to. Collapses to a top bar on phones. */
/** `/Users/me/.axon/pi/mcp.json` → `~/.axon/pi/mcp.json`, so the rail can show it whole. */
function homeRelative(path: string): string {
  return path.replace(/^\/(?:Users|home)\/[^/]+(?=\/)/, "~");
}

function Rail({ nav, configPath }: { nav?: ReactNode; configPath?: string }) {
  return (
    <header className="rail">
      <div className="rail-top">
        <span className="brand">
          <BrandMark />
          Axon Hub
        </span>
        {nav}
      </div>
      <p
        className="rail-foot"
        title="This page only talks to the axon hub process running in your terminal."
      >
        <span className="status status-ok">Local only</span>
        <span className="rail-note">Talks only to axon in your terminal.</span>
        {configPath && (
          <code className="rail-path" title={configPath}>
            {homeRelative(configPath)}
          </code>
        )}
      </p>
    </header>
  );
}

/** Neutral placeholder while the session starts or the first page is chosen. */
function PageSkeleton() {
  return (
    <div className="cat-body cat-body-spaced">
      <CatalogSkeleton />
    </div>
  );
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Tabs and pages for a ready session. Opens on Recommended while it has something to install. */
function HubShell() {
  const { session } = useHub();
  const { view, error, load } = useCatalog();
  const features = session.features;
  const catalogEnabled = features["catalog"] === true;
  const summary = catalogSummary(view, enabledKinds(features));
  const available = summary?.available ?? 0;
  const updates = summary?.updates ?? 0;
  const [tab, setTab] = useState<Tab | null>(null);
  const [counts, setCounts] = useState<{ mcp?: number; skills?: number }>({});
  const [configPath, setConfigPath] = useState<string>();
  const reportMcp = useCallback((servers: number, path: string) => {
    setCounts((current) => ({ ...current, mcp: servers }));
    setConfigPath(path);
  }, []);
  const reportSkills = useCallback(
    (skills: number) => setCounts((current) => ({ ...current, skills })),
    [],
  );

  // The rail counts every section up front; the pages keep them current after edits.
  useEffect(() => {
    api<{ servers: readonly unknown[]; configPath: string }>("/mcps").then(
      (result) => reportMcp(result.servers.length, result.configPath),
      () => {},
    );
    if (features["localSkills"])
      api<{ skills: readonly unknown[] }>("/skills").then(
        (result) => reportSkills(result.skills.length),
        () => {},
      );
  }, [features, reportMcp, reportSkills]);
  const [waited, setWaited] = useState(false);

  // Fetched up front so the tab can show what is waiting; Discover reuses the result.
  useEffect(() => {
    if (catalogEnabled && !view && !error) void load();
  }, [catalogEnabled, view, error, load]);
  useEffect(() => {
    const timer = setTimeout(() => setWaited(true), CATALOG_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  const settled = !catalogEnabled || view !== undefined || error !== undefined || waited;
  // Chosen once: a catalog that arrives late never pulls the user away from a page.
  useEffect(() => {
    if (tab === null && settled) setTab(available > 0 ? "discover" : "mcp");
  }, [tab, settled, available]);

  const nav = (
    <nav className="rail-nav" aria-label="Hub sections">
      {TABS.filter(({ feature }) => features[feature] === true).map(({ id, label, title }) => (
        <button
          key={id}
          className="rail-tab"
          type="button"
          aria-current={tab === id ? "page" : undefined}
          title={title}
          onClick={() => setTab(id)}
        >
          <span className="rail-tab-label">{label}</span>
          <span className="rail-tab-meta" aria-hidden="true">
            {id === "discover" && updates > 0 && <span className="rail-tab-update" />}
            {id === "discover" && available > 0 && <span className="num">{available}</span>}
            {id === "mcp" && counts.mcp !== undefined && <span className="num">{counts.mcp}</span>}
            {id === "skills" && counts.skills !== undefined && (
              <span className="num">{counts.skills}</span>
            )}
          </span>
          {id === "discover" && (available > 0 || updates > 0) && (
            <span className="sr-only">
              {[
                available > 0 ? `, ${available} not installed` : "",
                updates > 0 ? `, ${plural(updates, "update", "updates")}` : "",
              ].join("")}
            </span>
          )}
        </button>
      ))}
    </nav>
  );

  let page: ReactNode;
  if (tab === null) page = <PageSkeleton />;
  else if (tab === "discover" && catalogEnabled) page = <DiscoverPage />;
  else if (tab === "skills" && features["localSkills"])
    page = <SkillsPage onCount={reportSkills} />;
  else
    page = (
      <McpPage
        onLoad={reportMcp}
        {...(catalogEnabled && summary
          ? { recommended: { ...summary, browse: () => setTab("discover") } }
          : {})}
      />
    );

  return (
    <div className="shell">
      <Rail nav={nav} {...(configPath ? { configPath } : {})} />
      <main className="page">{page}</main>
    </div>
  );
}

/** `launch` starts once at module load so the single-use token is exchanged exactly once. */
export function App({ launch, hadToken }: { launch: Promise<HubSession>; hadToken: boolean }) {
  const [phase, setPhase] = useState<Phase>({ kind: "connecting" });

  useEffect(() => {
    let current = true;
    launch.then(
      (session) => current && setPhase({ kind: "ready", session }),
      (error: unknown) => current && setPhase(failure(error, hadToken)),
    );
    return () => {
      current = false;
    };
  }, [launch, hadToken]);

  const endSession = useCallback(
    () => setPhase({ kind: "failed", title: "Your hub session ended", hint: RESTART_HINT }),
    [],
  );
  const hub = useMemo(
    () => (phase.kind === "ready" ? { session: phase.session, endSession } : null),
    [phase, endSession],
  );

  return (
    <FeedbackProvider>
      {hub ? (
        <HubContext.Provider value={hub}>
          <CatalogProvider>
            <HubShell />
          </CatalogProvider>
        </HubContext.Provider>
      ) : (
        <div className="shell">
          <Rail />
          <main className="page">
            {phase.kind === "failed" ? (
              <StatePanel
                icon="unlink"
                tone="danger"
                title={phase.title}
                hint={phase.hint}
                {...(phase.message ? { message: phase.message } : {})}
              >
                {phase.retry && (
                  <button className="btn" type="button" onClick={() => window.location.reload()}>
                    Try again
                  </button>
                )}
              </StatePanel>
            ) : (
              <PageSkeleton />
            )}
          </main>
        </div>
      )}
    </FeedbackProvider>
  );
}
