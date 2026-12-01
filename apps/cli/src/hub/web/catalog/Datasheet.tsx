import { Icon } from "../ui/Icon.tsx";
import { cardFor } from "./kinds.ts";
import { type CatalogItem, type McpItem, safeHref, TIER_LABELS } from "./model.ts";
import { exposureLabel, hostOf, type Pin, pinout, shortLabel } from "./pinout.ts";

const PITCH = 30;
const BODY_X = 144;
const BODY_W = 112;
const LABEL = 14;
const LEAD = 34;

/** A DIP-style drawing of the server: what goes in on the left, what it connects to on the right. */
function PinoutDrawing({ item }: { item: McpItem }) {
  const { left, right } = pinout(item);
  const inputs: readonly Pin[] = left;
  const rows = Math.max(inputs.length, right.length, 2);
  const top = 14;
  const height = rows * PITCH + 18;
  const pinY = (index: number) => top + 9 + PITCH / 2 + index * PITCH;
  const name = shortLabel(item.metadata.name.toUpperCase(), 10);
  const right0 = inputs.length;
  return (
    <svg
      className="pinout"
      viewBox={`0 0 400 ${top + height + 8}`}
      role="img"
      aria-labelledby={`pinout-${item.slug}`}
    >
      <title id={`pinout-${item.slug}`}>
        {`Pinout of ${item.metadata.name}. Inputs: ${inputs.length ? inputs.map((pin) => pin.detail).join("; ") : "none"}. Connects: ${right.map((pin) => pin.detail).join("; ")}.`}
      </title>
      <rect className="pinout-body" x={BODY_X} y={top} width={BODY_W} height={height} />
      <path className="pinout-notch" d={`M${BODY_X + BODY_W / 2 - 9} ${top} a9 9 0 0 0 18 0`} />
      <text
        className="pinout-name"
        x={BODY_X + BODY_W / 2}
        y={top + height / 2}
        textAnchor="middle"
        dominantBaseline="middle"
      >
        {name}
      </text>
      {inputs.length === 0 && (
        <text
          className="pinout-none"
          x={BODY_X - 12}
          y={top + height / 2}
          textAnchor="end"
          dominantBaseline="middle"
        >
          No inputs
        </text>
      )}
      {inputs.map((pin, index) => (
        <g
          key={`l-${pin.label}-${pin.kind}`}
          className={`pin pin-${pin.kind} d${Math.min(index, 9)}`}
        >
          <title>{pin.detail}</title>
          <line
            className="pin-lead"
            x1={BODY_X}
            x2={BODY_X - LEAD}
            y1={pinY(index)}
            y2={pinY(index)}
          />
          <circle className="pin-end" cx={BODY_X - LEAD} cy={pinY(index)} r={3.5} />
          <text
            className="pin-label"
            x={BODY_X - LEAD - 9}
            y={pinY(index)}
            textAnchor="end"
            dominantBaseline="middle"
          >
            {shortLabel(pin.label, LABEL)}
          </text>
          <text className="pin-number" x={BODY_X + 7} y={pinY(index)} dominantBaseline="middle">
            {index + 1}
          </text>
        </g>
      ))}
      {right.map((pin, index) => (
        <g
          key={`r-${pin.label}-${pin.kind}`}
          className={`pin pin-${pin.kind} d${Math.min(index + 1, 9)}`}
        >
          <title>{pin.detail}</title>
          <line
            className="pin-lead"
            x1={BODY_X + BODY_W}
            x2={BODY_X + BODY_W + LEAD}
            y1={pinY(index)}
            y2={pinY(index)}
          />
          <circle className="pin-end" cx={BODY_X + BODY_W + LEAD} cy={pinY(index)} r={3.5} />
          <text
            className="pin-label"
            x={BODY_X + BODY_W + LEAD + 9}
            y={pinY(index)}
            dominantBaseline="middle"
          >
            {shortLabel(pin.label, LABEL)}
          </text>
          <text
            className="pin-number"
            x={BODY_X + BODY_W - 7}
            y={pinY(index)}
            textAnchor="end"
            dominantBaseline="middle"
          >
            {right0 + index + 1}
          </text>
        </g>
      ))}
    </svg>
  );
}

function Legend({ item }: { item: McpItem }) {
  const { left, right } = pinout(item);
  const kinds = new Set([...left, ...right].map((pin) => pin.kind));
  const entries = (
    [
      ["input", "You provide"],
      ["preset", "Preset by your org"],
      ["found", "Found on this machine"],
      ["missing", "Not found"],
    ] as const
  ).filter(([kind]) => kinds.has(kind));
  if (entries.length === 0) return null;
  return (
    <ul className="pinout-legend" aria-hidden="true">
      {entries.map(([kind, label]) => (
        <li key={kind} className={`legend-${kind}`}>
          {label}
        </li>
      ))}
    </ul>
  );
}

function published(at: string): string | undefined {
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

function stateNote(item: McpItem): string | undefined {
  const local = item.local;
  switch (local.state) {
    case "installed":
      return `Installed as ${local.name}.`;
    case "update_available":
      return `Installed as ${local.name} at revision ${local.installedRevision}. Revision ${item.revision} is available.`;
    case "changed_locally":
      return `Installed as ${local.name}, then changed locally. Resetting restores the catalog version.`;
    case "name_in_use":
      return `You already have a server named ${local.name}. Install this one under another name.`;
    default:
      return undefined;
  }
}

function McpSpec({ item }: { item: McpItem }) {
  const server = item.spec.server;
  const status = new Map(item.prerequisiteStatus.map((entry) => [entry.id, entry]));
  const date = published(item.publishedAt);
  const docs = item.metadata.docsUrl ? safeHref(item.metadata.docsUrl) : undefined;
  return (
    <dl className="spec">
      <div>
        <dt>Setup</dt>
        <dd>{item.tier ? TIER_LABELS[item.tier] : "Steps only"}</dd>
      </div>
      {server && (
        <div>
          <dt>Runs</dt>
          <dd>
            {server.command !== undefined ? (
              <>
                Local · <code>{[server.command, ...(server.args ?? [])].join(" ")}</code>
              </>
            ) : server.url !== undefined ? (
              <>
                Remote · <code>{hostOf(server.url)}</code>
              </>
            ) : (
              "—"
            )}
          </dd>
        </div>
      )}
      {item.spec.prerequisites.length > 0 && (
        <div>
          <dt>Requires</dt>
          <dd>
            <ul className="spec-list">
              {item.spec.prerequisites.map((prerequisite) => {
                const found = status.get(prerequisite.id);
                const checked = prerequisite.detect !== undefined;
                return (
                  <li key={prerequisite.id}>
                    <span
                      className={
                        !checked
                          ? "status status-muted"
                          : found?.found
                            ? "status status-ok"
                            : "status status-warn"
                      }
                    >
                      {prerequisite.label}
                    </span>
                    {checked && (
                      <span className="spec-aside">
                        {found?.found ? (found.path ?? "Found") : "Not found"}
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          </dd>
        </div>
      )}
      <div>
        <dt>Inputs</dt>
        <dd>
          {item.spec.inputs.length === 0 ? (
            <span className="spec-aside">None needed</span>
          ) : (
            <ul className="spec-list">
              {item.spec.inputs.map((input) => (
                <li key={input.id}>
                  {input.label}
                  <span className="spec-aside">
                    {input.type === "secret"
                      ? "Secret"
                      : input.type === "url"
                        ? "URL"
                        : input.type === "path"
                          ? "Path"
                          : "Text"}
                    {input.required ? "" : " · optional"}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </dd>
      </div>
      {server && (
        <div>
          <dt>Tools</dt>
          <dd>{exposureLabel(server.exposure)}</dd>
        </div>
      )}
      {date && (
        <div>
          <dt>Published</dt>
          <dd className="num">{date}</dd>
        </div>
      )}
      {docs && (
        <div>
          <dt>Docs</dt>
          <dd>
            <a href={docs} target="_blank" rel="noreferrer noopener">
              {hostOf(docs)}
              <Icon name="external" className="inline-icon" />
            </a>
          </dd>
        </div>
      )}
    </dl>
  );
}

/** The selected part's sheet. Install opens the same dialog as the row's button. */
export function Datasheet({ item, onOpen }: { item: CatalogItem; onOpen: () => void }) {
  const { action, tag } = cardFor(item);
  const note = item.kind === "mcp" ? stateNote(item) : undefined;
  return (
    <aside className="sheet" id="datasheet" aria-labelledby="sheet-title" aria-live="polite">
      <div className="sheet-head">
        <h2 id="sheet-title">{item.metadata.name}</h2>
        <code className="part-code">
          {item.slug} · rev {item.revision}
        </code>
      </div>
      {item.metadata.summary && <p className="sheet-summary">{item.metadata.summary}</p>}
      {item.kind === "mcp" ? (
        <>
          <figure className="pinout-figure" key={`${item.slug}:${item.revision}`}>
            <PinoutDrawing item={item} />
            <Legend item={item} />
          </figure>
          <McpSpec item={item} />
        </>
      ) : (
        <p className="sheet-note">
          Skills from the catalog are in preview. Installing them from the hub isn’t available yet.
        </p>
      )}
      {tag && <p className={`sheet-state status status-${tag.tone}`}>{tag.label}</p>}
      {note && <p className="sheet-note">{note}</p>}
      <div className="sheet-action">
        <button
          className={action.primary ? "btn btn-primary" : "btn"}
          type="button"
          disabled={action.disabled}
          onClick={onOpen}
        >
          {action.label === "Install as…" ? "Install as…" : `${action.label} ${item.metadata.name}`}
        </button>
      </div>
    </aside>
  );
}
