// The monitors page: the top, the thirty-day strip, and the list as a
// timeline table (a real list on phones) or as tiles.

import { useMemo, useState } from "preact/hooks";
import { ago, clock, meanShares, pct, type Shares } from "../lib/format.ts";
import {
  kindName,
  MOOD,
  dayDots,
  hero,
  isBad,
  kindOf,
  lastChecked,
  listing,
  matches,
  mergeDots,
  stateLine,
  tally,
  tone,
  uptimeOf,
  type DayDots,
} from "../lib/monitor.ts";
import * as prefs from "../lib/prefs.ts";
import type { ApiMonitor } from "../lib/types.ts";
import type { Actions, Data } from "./app.tsx";
import { Top } from "./app.tsx";
import { PauseDialog } from "./dialogs.tsx";
import { Bird, Chevron, Chip, Days, Fig, Uptime } from "./parts.tsx";
import { Selection } from "./select.tsx";
import { SidePage } from "./side.tsx";

function Flags({ m }: { m: ApiMonitor }) {
  return (
    <>
      {m.copied ? <Chip>Copied</Chip> : null}
      {m.alert_failure ? <Chip down>{m.alert_failure.alerts === 0 ? "Reminder failed" : "Alert failed"}</Chip> : null}
      {m.notify_type === null ? <Chip>No alerts</Chip> : null}
    </>
  );
}

function dotsOf(m: ApiMonitor): DayDots | undefined {
  return m.days ? dayDots(m.days, kindOf(m)) : undefined;
}

export function MonitorsPage({ data, actions, open }: { data: Data; actions: Actions; open?: string }) {
  const monitors = data.monitors!;
  const now = data.now;
  const [query, setQuery] = useState("");
  const [view, setView] = useState(prefs.view());
  const [opened, setOpened] = useState<Set<string>>(new Set());
  const [pausing, setPausing] = useState<ApiMonitor[]>();
  const [selecting, setSelecting] = useState(false);
  const top = useMemo(() => hero(monitors, now), [monitors, now]);
  const found = useMemo(() => monitors.filter((m) => matches(m, query)), [monitors, query]);
  const list = useMemo(() => listing(found), [found]);
  const showDays = monitors.some((m) => m.days !== undefined);
  const showUptime = monitors.some((m) => m.uptime_30d !== undefined);
  const lost = data.error !== undefined;
  const side = open ? <SidePage key={open} id={open} data={data} actions={actions} /> : null;

  if (monitors.length === 0) {
    return (
      <>
        <Top mood="nodata" title="No monitors yet" lead="Add the first thing Canary should watch." />
        <section class="cn-first" aria-label="Ways to add monitors">
          <div class="cn-card">
            <Chip>Web</Chip>
            <h2 class="cn-h2">Canary visits an address</h2>
            <p class="cn-soft">For websites and APIs. Canary asks the address on a schedule and tells you when it is slow or does not answer.</p>
            <a class="cn-btn cn-btn-outline" href="/add">Add a web monitor</a>
          </div>
          <div class="cn-card">
            <Chip>Port</Chip>
            <h2 class="cn-h2">Canary connects to a port</h2>
            <p class="cn-soft">For databases, mail and game servers. Canary opens a connection, sends nothing and closes it again.</p>
            <a class="cn-btn cn-btn-outline" href="/add?type=port">Add a port monitor</a>
          </div>
          <div class="cn-card">
            <Chip>Push</Chip>
            <h2 class="cn-h2">Your job reports in</h2>
            <p class="cn-soft">For backups, scripts and devices. They call Canary when they finish. Canary tells you when a call is late.</p>
            <a class="cn-btn cn-btn-outline" href="/add?type=push">Add a push monitor</a>
          </div>
          <div class="cn-card">
            <Chip>Import</Chip>
            <h2 class="cn-h2">Coming from Uptime Kuma</h2>
            <p class="cn-soft">Read a <code>kuma.db</code> or a v1 JSON backup in your browser, preview every monitor, then import the ones you choose.</p>
            <a class="cn-btn cn-btn-outline" href="/import">Import from Uptime Kuma</a>
          </div>
        </section>
        {side}
      </>
    );
  }

  const checked = lastChecked(monitors);
  const again = (
    <button type="button" class="cn-btn cn-btn-outline" onClick={() => void actions.refresh()}>
      Try again
    </button>
  );
  const since = data.updatedAt ? clock(data.updatedAt) : "";
  const head = lost ? (
    <Top
      mood="nodata"
      label="Grey outline of a canary: lost contact"
      title="Lost contact"
      lead={
        data.error!.status === 0
          ? `This page has not heard from Canary since ${since}. The figures below are from before then.`
          : `Canary answered ${data.error!.status}: ${data.error!.message}. The figures below are from ${since}.`
      }
      side={
        <>
          <p class="cn-data cn-soft">Last update {since}</p>
          {again}
        </>
      }
    />
  ) : (
    <Top
      mood={top.mood}
      title={top.title}
      lead={top.lead}
      side={
        <>
          {checked ? <p class="cn-data cn-soft">Checked {ago(checked, now)}</p> : null}
          {top.down.length ? (
            <button type="button" class="cn-btn cn-btn-outline" onClick={() => setPausing(top.down)}>
              {top.down.length === 1 ? "Pause it for 1 hour" : `Pause all ${top.down.length} for 1 hour`}
            </button>
          ) : null}
        </>
      }
    />
  );

  const overall = showUptime ? meanShares(monitors.map(uptimeOf)) : null;
  const groupsOpen = (name: string) => query.trim() !== "" || opened.has(name);
  const toggle = (name: string) => {
    const next = new Set(opened);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    setOpened(next);
  };
  const allOpen = list.groups.length > 0 && list.groups.every((g) => opened.has(g.name));
  const switchView = () => {
    const v = view === "tiles" ? "timeline" : "tiles";
    prefs.setView(v);
    setView(v);
  };
  const empty = list.pinned.length + list.groups.length + list.loose.length === 0;

  const tools = (
    <div class="cn-table-tools">
      <input
        class="cn-search"
        type="search"
        aria-label="Find a monitor"
        placeholder="Find a monitor"
        value={query}
        onInput={(e) => setQuery(e.currentTarget.value)}
      />
      <div class="cn-row-actions">
        <button type="button" class="cn-btn cn-btn-text" onClick={() => setSelecting(!selecting)}>
          {selecting ? "Done selecting" : "Select"}
        </button>
        {selecting ? null : (
          <button type="button" class="cn-btn cn-btn-text" onClick={switchView}>
            {view === "tiles" ? "Show timeline" : "Show tiles"}
          </button>
        )}
        {!selecting && view === "timeline" && list.groups.length && !query.trim() ? (
          <button type="button" class="cn-btn cn-btn-text" onClick={() => setOpened(allOpen ? new Set() : new Set(list.groups.map((g) => g.name)))}>
            {allOpen ? "Close all" : "Open all"}
          </button>
        ) : null}
      </div>
    </div>
  );
  const nothing = <p class="cn-empty">No monitor has that name.</p>;

  return (
    <>
      {head}
      {overall ? (
        <section class="cn-metrics" aria-label="Last 30 days, all monitors">
          {(["healthy", "degraded", "down"] as const).map((mood, i) => (
            <div class="cn-metric" key={mood}>
              <div class="cn-metric-label">
                <Bird mood={mood} mini label={false} />
                {["Up", "Degraded", "Down"][i]} · 30 days
              </div>
              <div class="cn-metric-value">
                <Fig text={pct(overall[i])} />
              </div>
            </div>
          ))}
        </section>
      ) : null}
      {selecting ? (
        <section class={`cn-table-card${lost ? " cn-is-stale" : ""}`} aria-label="Monitors">
          {tools}
          {found.length === 0 ? nothing : null}
          <Selection monitors={monitors} shown={found} now={now} actions={actions} maintenance={monitors.some((m) => m.pause_reason !== undefined)} cloudflare={data.installation?.platform === "cloudflare"} />
        </section>
      ) : view === "tiles" ? (
        <>
          <section class="cn-table-card" aria-label="Monitors">
            {tools}
            {empty ? nothing : null}
          </section>
          <div class={lost ? "cn-stack cn-is-stale" : "cn-stack"}>
            <Tiles list={list} now={now} />
          </div>
        </>
      ) : (
        <section class={`cn-table-card${lost ? " cn-is-stale" : ""}`} aria-label="Monitors">
          {tools}
          {empty ? (
            nothing
          ) : (
            <>
              <Table list={list} now={now} isOpen={groupsOpen} toggle={toggle} showDays={showDays} showUptime={showUptime} />
              <PhoneList list={list} now={now} isOpen={groupsOpen} toggle={toggle} showUptime={showUptime} />
            </>
          )}
        </section>
      )}
      {pausing ? (
        <PauseDialog
          targets={pausing}
          onClose={() => setPausing(undefined)}
          onChanged={(changed) => changed.forEach(actions.put)}
          onRefresh={() => void actions.refresh()}
          maintenance={monitors.some((m) => m.pause_reason !== undefined)}
          onExpired={actions.sessionExpired}
        />
      ) : null}
      {side}
    </>
  );
}

type Listing = ReturnType<typeof listing>;

interface ListProps {
  list: Listing;
  now: number;
  isOpen(name: string): boolean;
  toggle(name: string): void;
  showUptime: boolean;
}

const link = (m: ApiMonitor) => `/monitors/${encodeURIComponent(m.id)}`;

function groupDots(list: readonly ApiMonitor[]): DayDots | undefined {
  const all = list.map(dotsOf);
  return all.some((d) => d) ? mergeDots(all.filter((d): d is DayDots => !!d)) : undefined;
}

function groupShares(list: readonly ApiMonitor[]): Shares | null {
  return meanShares(list.map(uptimeOf));
}

function Table({ list, now, isOpen, toggle, showDays, showUptime }: ListProps & { showDays: boolean }) {
  // The columns the server has data for; the name takes the space of any left out.
  const nameWidth = 36 + (showDays ? 0 : 24) + (showUptime ? 0 : 10);
  const row = (m: ApiMonitor, opts: { pinned?: boolean; last?: boolean; indent?: boolean; hidden?: boolean }) => {
    const kind = kindOf(m);
    const dots = dotsOf(m);
    return (
      <tr
        key={`${opts.pinned ? "p" : "g"}-${m.id}`}
        class={`cn-row cn-row-monitor${opts.pinned ? " cn-row-pinned" : ""}${opts.last ? " cn-row-divider" : ""}`}
        hidden={opts.hidden}
      >
        <th scope="row">
          <a class={`cn-monitor${opts.indent ? " cn-indent" : ""}`} href={link(m)} data-monitor={m.id}>
            {isBad(kind) ? <Bird mood={MOOD[kind]} mini label={false} /> : null}
            <span class="cn-name">{m.name}</span>
            <Flags m={m} />
          </a>
        </th>
        <td class="cn-col-type">
          <Chip>{kindName(m)}</Chip>
        </td>
        {showDays ? <td class="cn-col-days">{dots ? <Days dots={dots} /> : null}</td> : null}
        {showUptime ? (
          <td class="cn-num cn-col-uptime">
            <Uptime shares={uptimeOf(m) ?? null} />
          </td>
        ) : null}
        <td class={`cn-num cn-col-now ${tone(kind)}`}>{stateLine(m, now)}</td>
      </tr>
    );
  };
  return (
    <table class="cn-table cn-only-wide">
      <thead>
        <tr>
          <th scope="col" style={{ width: `${nameWidth}%` }}>Monitor</th>
          <th scope="col" style={{ width: "8%" }}>Type</th>
          {showDays ? <th scope="col" style={{ width: "24%" }}>Last 30 days</th> : null}
          {showUptime ? <th scope="col" class="cn-num" style={{ width: "10%" }}>Uptime</th> : null}
          <th scope="col" class="cn-num" style={{ width: "22%" }}>Now</th>
        </tr>
      </thead>
      <tbody>
        {list.pinned.map((m, i) => row(m, { pinned: true, last: i === list.pinned.length - 1 }))}
        {list.groups.map((g) => {
          const t = tally(g.monitors);
          const on = isOpen(g.name);
          const dots = showDays ? groupDots(g.monitors) : undefined;
          return [
            <tr key={`group-${g.name}`} class="cn-row cn-row-group">
              <th scope="row">
                <button type="button" class="cn-group" aria-expanded={on} onClick={() => toggle(g.name)}>
                  <Chevron />
                  <span class="cn-name">{g.name}</span>
                  <span class="cn-count">{g.monitors.length}</span>
                </button>
              </th>
              <td />
              {showDays ? <td class="cn-col-days">{dots ? <Days dots={dots} /> : null}</td> : null}
              {showUptime ? (
                <td class="cn-num cn-col-uptime">
                  <Uptime shares={groupShares(g.monitors)} />
                </td>
              ) : null}
              <td class={`cn-num cn-col-now${t.worst ? ` cn-is-${t.worst}` : ""}`}>{t.text}</td>
            </tr>,
            ...g.monitors.map((m) => row(m, { indent: true, hidden: !on })),
          ];
        })}
        {list.loose.map((m) => row(m, { indent: false }))}
      </tbody>
    </table>
  );
}

/** On phones: a real list. Line one is the name and the state, line two the kind and the uptime. */
function PhoneList({ list, now, isOpen, toggle, showUptime }: ListProps) {
  const item = (m: ApiMonitor, key: string) => {
    const kind = kindOf(m);
    return (
      <li key={key} class="cn-pitem">
        <a class="cn-pmonitor" href={link(m)} data-monitor={m.id}>
          <span class="cn-pname">
            {isBad(kind) ? <Bird mood={MOOD[kind]} mini label={false} /> : null}
            <span>{m.name}</span>
          </span>
          <span class={`cn-pnow ${tone(kind)}`}>{stateLine(m, now)}</span>
          <span class="cn-pchips">
            <Chip>{kindName(m)}</Chip>
            <Flags m={m} />
          </span>
          {showUptime ? (
            <span class="cn-pup">
              <Uptime shares={uptimeOf(m) ?? null} />
            </span>
          ) : null}
        </a>
      </li>
    );
  };
  return (
    <ul class="cn-plist cn-only-narrow" aria-label="Monitors">
      {list.pinned.map((m) => item(m, `p-${m.id}`))}
      {list.groups.map((g) => {
        const t = tally(g.monitors);
        const on = isOpen(g.name);
        return (
          <li key={`group-${g.name}`} class="cn-pgroup">
            <button type="button" class="cn-group" aria-expanded={on} onClick={() => toggle(g.name)}>
              <Chevron />
              <span class="cn-name">{g.name}</span>
              <span class="cn-count">{g.monitors.length}</span>
              <span class={`cn-count cn-pcount${t.worst ? ` cn-is-${t.worst}` : ""}`}>{t.text}</span>
            </button>
            {on ? <ul>{g.monitors.map((m) => item(m, `g-${m.id}`))}</ul> : null}
          </li>
        );
      })}
      {list.loose.map((m) => item(m, `l-${m.id}`))}
    </ul>
  );
}

function Tiles({ list, now }: { list: Listing; now: number }) {
  const sections: { title: string; count: string; monitors: ApiMonitor[] }[] = [];
  if (list.pinned.length) sections.push({ title: "Needs attention", count: String(list.pinned.length), monitors: list.pinned });
  for (const g of list.groups) sections.push({ title: g.name, count: tally(g.monitors).text, monitors: g.monitors });
  if (list.loose.length) sections.push({ title: list.groups.length ? "Other" : "Monitors", count: tally(list.loose).text, monitors: list.loose });
  return (
    <>
      {sections.map((s) => (
        <section key={s.title} aria-label={s.title} class="cn-stack cn-tiles-group">
          <h2 class="cn-tiles-title">
            {s.title} <span class="cn-count">{s.count}</span>
          </h2>
          <ul class="cn-tiles">
            {s.monitors.map((m) => {
              const kind = kindOf(m);
              return (
                <li key={m.id}>
                  <a class="cn-tile" href={link(m)} data-monitor={m.id}>
                    <span class="cn-tile-top cn-on-card">
                      <Bird mood={MOOD[kind]} mini label={false} />
                      <span class="cn-name">
                        {m.name}
                        <span class={`cn-tile-now ${tone(kind)}`}>{stateLine(m, now)}</span>
                      </span>
                    </span>
                    <span class="cn-tile-foot">
                      <span class="cn-row-actions">
                        <Chip>{kindName(m)}</Chip>
                        <Flags m={m} />
                      </span>
                      {m.uptime_30d !== undefined ? <Uptime shares={uptimeOf(m) ?? null} /> : null}
                    </span>
                  </a>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </>
  );
}
