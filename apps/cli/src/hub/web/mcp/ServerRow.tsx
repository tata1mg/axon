import { Icon } from "../ui/Icon.tsx";
import { EXPOSURES, isExposure, type McpServer, plural, serverState } from "./model.ts";

interface ServerRowProps {
  readonly server: McpServer;
  /** Key of the request in flight, such as `toggle:github`. */
  readonly pending: string | null;
  readonly onToggle: () => void;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
}

/** Column labels over the server rows; each row repeats them for screen readers. */
export function ServerListHead() {
  return (
    <div className="server-list-head" aria-hidden="true">
      <span>Server</span>
      <span>Package</span>
      <span>Pins</span>
      <span>Tools</span>
      <span className="server-list-head-end">Enabled</span>
    </div>
  );
}

function keyCounts(server: McpServer): string[] {
  const counts: string[] = [];
  if (server.argumentCount) counts.push(plural(server.argumentCount, "arg"));
  if (server.environmentKeys.length) counts.push(`${server.environmentKeys.length} env`);
  if (server.headerKeys.length) counts.push(plural(server.headerKeys.length, "header"));
  return counts;
}

function keyNames(server: McpServer): string {
  return [
    server.environmentKeys.length ? `Env: ${server.environmentKeys.join(", ")}` : "",
    server.headerKeys.length ? `Headers: ${server.headerKeys.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join(". ");
}

export function ServerRow({ server, pending, onToggle, onEdit, onRemove }: ServerRowProps) {
  const kind = serverState(server);
  const toggling = pending === `toggle:${server.name}`;
  // Optimistic: the switch flips while the request is in flight.
  const checked = toggling ? !server.enabled : server.enabled;
  const target = server.command ?? server.url;
  const counts = keyCounts(server);
  const names = keyNames(server);
  return (
    <li className="server" data-state={kind}>
      <div className="server-main">
        <div className="server-head">
          <h2 className="server-name">{server.name}</h2>
          {server.catalog && (
            <span className="server-origin" title={`Catalog revision ${server.catalog.revision}`}>
              From catalog · rev {server.catalog.revision}
            </span>
          )}
        </div>
        {kind === "invalid" ? (
          <p className="server-desc">
            Not a supported local command or HTTP server. Fix it in the config file, or remove it.
          </p>
        ) : (
          <p className={server.description ? "server-desc" : "server-desc placeholder"}>
            {server.description || "No description"}
          </p>
        )}
        {target ? (
          <code className="server-target">{target}</code>
        ) : (
          server.hasStoredUrl && (
            <p className="server-target private">
              Private URL, not shown (it includes credentials or a query string)
            </p>
          )
        )}
      </div>
      <div className="server-col">
        <span className="sr-only">Package: </span>
        {kind === "invalid" ? (
          <span className="muted">Unknown</span>
        ) : server.transport === "stdio" ? (
          <span className="server-package">
            <Icon name="terminal" />
            Local
          </span>
        ) : (
          <span className="server-package">
            <Icon name="globe" />
            Remote
          </span>
        )}
      </div>
      <div className="server-col num" title={names || undefined}>
        <span className="sr-only">Pins: </span>
        {counts.length > 0 ? (
          counts.map((count) => (
            <span key={count} className="server-count">
              {count}
            </span>
          ))
        ) : (
          <span className="muted">None</span>
        )}
        {names && <span className="sr-only">. {names}</span>}
      </div>
      <div className="server-col">
        <span className="sr-only">Tools: </span>
        {kind === "invalid" ? (
          <span className="muted">—</span>
        ) : isExposure(server.exposure) ? (
          EXPOSURES[server.exposure].label
        ) : (
          server.exposure
        )}
      </div>
      <div className="server-actions">
        {kind === "invalid" && <span className="status status-danger">Needs repair</span>}
        {kind !== "invalid" && (
          <>
            <button
              className={toggling ? "switch is-pending" : "switch"}
              type="button"
              role="switch"
              aria-checked={checked}
              aria-label={`Enable ${server.name}`}
              title={checked ? "Enabled" : "Disabled"}
              onClick={onToggle}
            >
              <span className="switch-thumb" />
            </button>
            <button
              className="btn btn-sm edit"
              type="button"
              aria-label={`Edit ${server.name}`}
              onClick={onEdit}
            >
              Edit
            </button>
          </>
        )}
        <button
          className={
            pending === `remove:${server.name}`
              ? "btn btn-icon btn-ghost btn-sm remove is-pending"
              : "btn btn-icon btn-ghost btn-sm remove"
          }
          type="button"
          aria-label={`Remove ${server.name}`}
          title="Remove"
          onClick={onRemove}
        >
          <Icon name="trash" />
        </button>
      </div>
    </li>
  );
}
