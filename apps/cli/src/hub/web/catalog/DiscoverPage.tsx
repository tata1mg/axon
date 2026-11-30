import { type ReactNode, useEffect, useState } from "react";
import { useHub } from "../hub-context.ts";
import { useFeedback } from "../ui/feedback.tsx";
import { Icon } from "../ui/Icon.tsx";
import { StatePanel } from "../ui/StatePanel.tsx";
import { useCatalog } from "./catalog-context.tsx";
import { Datasheet } from "./Datasheet.tsx";
import { InstallDialog } from "./InstallDialog.tsx";
import { cardFor, enabledKinds, type KindFilter, type Section, sections } from "./kinds.ts";
import type { CatalogItem, CatalogView, McpItem } from "./model.ts";
import { packageOf, pinsSummary } from "./pinout.ts";
import { CatalogSkeleton, CatalogStatus } from "./status.tsx";
import "../mcp/mcp.css";
import "./catalog.css";

function PageHead({ refresh }: { refresh?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1>Recommended</h1>
        <p className="lede">
          What your organization recommends for Pi. Installing something adds it to your user‑level
          config.
        </p>
      </div>
      {refresh && <div className="page-actions">{refresh}</div>}
    </div>
  );
}

function PartRow({
  item,
  selected,
  onSelect,
  onOpen,
}: {
  item: CatalogItem;
  selected: boolean;
  onSelect: () => void;
  onOpen: () => void;
}) {
  const { action, tag } = cardFor(item);
  const pkg = item.kind === "mcp" ? packageOf(item) : { label: "Skill" };
  return (
    <tr
      className={selected ? "part is-selected" : "part"}
      data-state={item.local.state}
      onClick={(event) => {
        if (!(event.target instanceof Element) || !event.target.closest("button, a")) onSelect();
      }}
    >
      <td className="part-main">
        <button
          className="part-name"
          type="button"
          aria-pressed={selected}
          aria-controls="datasheet"
          onClick={onSelect}
        >
          {item.metadata.name}
        </button>
        <p className={item.metadata.summary ? "part-summary" : "part-summary placeholder"}>
          {item.metadata.summary || "No description"}
        </p>
        <code className="part-code">
          {item.slug} · rev {item.revision}
        </code>
        <p className="part-meta">
          {[
            pkg.label,
            "target" in pkg ? pkg.target : undefined,
            item.kind === "mcp" && item.spec.inputs.length > 0 ? pinsSummary(item) : undefined,
          ]
            .filter(Boolean)
            .join(" · ")}
        </p>
      </td>
      <td className="part-package" data-label="Package">
        <span>{pkg.label}</span>
        {"target" in pkg && pkg.target && <code>{pkg.target}</code>}
      </td>
      <td className="part-pins num" data-label="Pins">
        {item.kind === "mcp" ? (
          <span className={item.spec.inputs.length ? undefined : "muted"}>{pinsSummary(item)}</span>
        ) : (
          <span className="muted">—</span>
        )}
      </td>
      <td className="part-status" data-label="Status">
        {tag ? (
          <span className={`status status-${tag.tone}`}>{tag.label}</span>
        ) : (
          <span className="status status-muted">Not installed</span>
        )}
      </td>
      <td className="part-action">
        <button
          className={action.primary ? "btn btn-sm btn-primary" : "btn btn-sm"}
          type="button"
          disabled={action.disabled}
          aria-label={`${action.label} ${item.metadata.name}`}
          onClick={onOpen}
        >
          {action.label}
        </button>
      </td>
    </tr>
  );
}

function SectionTable({
  section,
  titled,
  busy,
  selected,
  onSelect,
  onOpen,
}: {
  section: Section;
  titled: boolean;
  busy: boolean;
  selected: string | undefined;
  onSelect: (item: CatalogItem) => void;
  onOpen: (item: CatalogItem) => void;
}) {
  const { info, items } = section;
  const title = (
    <h2 className="parts-title" id={`cat-section-${info.kind}`}>
      {info.label}
      {info.preview && <span className="status status-muted">Preview</span>}
    </h2>
  );
  if (items.length === 0)
    return (
      <section className="parts-section" aria-labelledby={`cat-section-${info.kind}`}>
        {title}
        <StatePanel compact title={`No ${info.label.toLowerCase()} yet`} message={info.empty} />
      </section>
    );
  return (
    <section className="parts-section" aria-labelledby={`cat-section-${info.kind}`}>
      {titled ? (
        title
      ) : (
        <h2 className="sr-only" id={`cat-section-${info.kind}`}>
          {info.label}
        </h2>
      )}
      <table className="parts" aria-labelledby={`cat-section-${info.kind}`} aria-busy={busy}>
        <thead>
          <tr>
            <th scope="col">{info.kind === "mcp" ? "Server" : "Skill"}</th>
            <th scope="col">Package</th>
            <th scope="col">Pins</th>
            <th scope="col">Status</th>
            <th scope="col">
              <span className="sr-only">Action</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <PartRow
              key={item.slug}
              item={item}
              selected={selected === `${item.kind}:${item.slug}`}
              onSelect={() => onSelect(item)}
              onOpen={() => onOpen(item)}
            />
          ))}
        </tbody>
      </table>
    </section>
  );
}

export function DiscoverPage() {
  const { session } = useHub();
  const { view, error, loading, load, replace } = useCatalog();
  const { toast } = useFeedback();
  const [filter, setFilter] = useState<KindFilter>("all");
  const [open, setOpen] = useState<string | null>(null);
  const [installed, setInstalled] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const kinds = enabledKinds(session.features);

  useEffect(() => {
    if (!view && !error) void load();
  }, [view, error, load]);

  const refresh = (
    <button
      className={loading ? "btn btn-icon is-pending" : "btn btn-icon"}
      type="button"
      aria-label="Refresh the catalog"
      title="Refresh the catalog"
      onClick={() => void load()}
    >
      <Icon name="refresh" />
    </button>
  );

  if (error || (view && view.status !== "ok"))
    return (
      <>
        <PageHead refresh={refresh} />
        <CatalogStatus
          {...(view ? { view } : {})}
          {...(error ? { error } : {})}
          retry={() => void load()}
        />
      </>
    );
  if (view?.status !== "ok")
    return (
      <>
        <PageHead />
        <CatalogSkeleton />
      </>
    );

  const items = view.items.filter((item) => kinds.some(({ kind }) => kind === item.kind));
  const shown = sections(items, kinds, filter);
  const selected = view.items.find(
    (item): item is McpItem => item.kind === "mcp" && item.slug === open,
  );
  const multiple = kinds.length > 1;

  const listed = shown.flatMap((section) => section.items);
  const sheetItem =
    listed.find((item) => `${item.kind}:${item.slug}` === picked) ??
    listed.find((item) => item.kind === "mcp") ??
    listed[0];
  const select = (item: CatalogItem) => {
    setPicked(`${item.kind}:${item.slug}`);
    // On narrow screens the sheet sits under the table; bring it into view.
    if (window.matchMedia("(max-width: 1100px)").matches)
      requestAnimationFrame(() =>
        document
          .getElementById("datasheet")
          ?.scrollIntoView({ behavior: "smooth", block: "start" }),
      );
  };
  const openItem = (item: CatalogItem) => {
    if (item.kind === "mcp") setOpen(item.slug);
  };

  let body: ReactNode;
  if (items.length === 0)
    body = (
      <StatePanel
        icon="plug"
        title="Nothing published yet"
        message="When your admins publish to the catalog, it appears here."
      />
    );
  else
    body = (
      <div className="discover">
        <div className="discover-parts">
          {shown.map((section) => (
            <SectionTable
              key={section.info.kind}
              section={section}
              titled={multiple}
              busy={loading}
              selected={sheetItem ? `${sheetItem.kind}:${sheetItem.slug}` : undefined}
              onSelect={select}
              onOpen={openItem}
            />
          ))}
        </div>
        {sheetItem && <Datasheet item={sheetItem} onOpen={() => openItem(sheetItem)} />}
      </div>
    );

  return (
    <>
      <PageHead {...(items.length === 0 ? { refresh } : {})} />
      {installed && (
        <div className="banner">
          <Icon name="refresh" />
          <p>
            <strong>Saved to your config.</strong> Run <code>/reload</code> in each running Pi
            session to load it, or start a new session.
          </p>
          <button
            className="btn btn-icon btn-ghost"
            type="button"
            aria-label="Dismiss"
            onClick={() => setInstalled(false)}
          >
            <Icon name="x" />
          </button>
        </div>
      )}
      {items.length > 0 && (
        <div className="toolbar toolbar-inline">
          {multiple && (
            <fieldset className="filters">
              <legend className="sr-only">Show</legend>
              {[
                { id: "all" as const, label: "All", count: items.length },
                ...kinds.map((info) => ({
                  id: info.kind,
                  label: info.label,
                  count: items.filter(({ kind }) => kind === info.kind).length,
                })),
              ].map(({ id, label, count }) => (
                <button
                  key={id}
                  className="filter"
                  type="button"
                  aria-pressed={filter === id}
                  onClick={() => setFilter(id)}
                >
                  {label} <span className="count">{count}</span>
                </button>
              ))}
            </fieldset>
          )}
          <div className="toolbar-end">{refresh}</div>
        </div>
      )}
      {body}
      {view.skipped > 0 && (
        <p className="page-foot cat-skipped">
          {view.skipped === 1 ? "One entry needs" : `${view.skipped} entries need`} a newer axon to
          show. Update axon to see {view.skipped === 1 ? "it" : "them"}.
        </p>
      )}
      {selected && (
        <InstallDialog
          key={`${selected.slug}:${selected.revision}`}
          item={selected}
          configRevision={view.configRevision}
          onInstalled={(next: CatalogView, name) => {
            replace(next);
            setInstalled(true);
            toast(`Saved ${name}`);
          }}
          onStale={() => {
            setOpen(null);
            void load();
          }}
          onClose={() => setOpen(null)}
        />
      )}
    </>
  );
}
