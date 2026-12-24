import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { LEDGER_TOOL_WORDS } from "@knox/config";
import { BrandMark } from "@/components/brand-mark";
import { DashboardNav } from "@/components/dashboard-nav";
import { DiscordText } from "@/components/discord-text";
import { requireAiViewer } from "@/app/dashboard/_lib/ai-access";
import { channelLabel, ownLink, personLabel, type TextContext } from "@/app/dashboard/_lib/ai-text";
import { DAYS, filterQuery, type Group, type Query, type Step, type Timeline } from "@/app/dashboard/_lib/ai-view";
import { loadTimeline } from "@/app/dashboard/_lib/ask-zaru";

export const dynamic = "force-dynamic";

/** What ZARU's AI did in this server. Read only: nothing here changes the server, a card or a setting. */
export default async function AiPage({ params, searchParams }: { params: Promise<{ guildId: string }>; searchParams: Promise<Query> }) {
  const { guildId } = await params;
  const viewer = await requireAiViewer(guildId);
  if (!viewer.ok && "to" in viewer) redirect(viewer.to);
  const query = await searchParams;

  return (
    <main>
      <DashboardNav guildId={guildId} />
      <p className="brand">
        <BrandMark />
      </p>
      <h1>AI</h1>
      <p className="muted">What ZARU&apos;s AI did in this server, for whom and why. To change something, use Discord.</p>
      {viewer.ok ? (
        <Suspense
          fallback={
            <p className="muted" role="status">
              Asking ZARU…
            </p>
          }
        >
          <TimelineView guildId={guildId} query={query} />
        </Suspense>
      ) : (
        <p role="status">{viewer.line}</p>
      )}
    </main>
  );
}

async function TimelineView({ guildId, query }: { guildId: string; query: Query }) {
  const result = await loadTimeline(guildId, query);
  if (result.kind === "closed") return <p role="status">{result.line}</p>;
  const { timeline } = result;
  const context: TextContext = { guildId, names: timeline.names, channels: timeline.channels };
  const base = `/dashboard/${guildId}/ai`;

  return (
    <>
      <p className="muted" role="status">
        {timeline.status}
      </p>
      {timeline.waiting.length > 0 && (
        <section className="panel grid" aria-labelledby="ai-waiting">
          <h2 id="ai-waiting" className="ai-title">
            Waiting for a tap in Discord
          </h2>
          {timeline.waiting.map((card) => (
            <div key={card.id} className="ai-head">
              <span>
                <DiscordText text={card.text} context={context} />
              </span>
              <DiscordLink href={ownLink(card.link, guildId)}>Open the card in Discord</DiscordLink>
            </div>
          ))}
        </section>
      )}
      {timeline.paused.length > 0 && (
        <section className="panel grid" aria-labelledby="ai-paused">
          <h2 id="ai-paused" className="ai-title">
            Paused by ZARU&apos;s safety limits
          </h2>
          {timeline.paused.map((text) => (
            <div key={text}>
              <DiscordText text={text} context={context} />
            </div>
          ))}
          <span className="muted">The server owner can lift a pause with the button in ZARU&apos;s message about it.</span>
        </section>
      )}
      <FilterForm timeline={timeline} context={context} action={base} />
      {timeline.days.length === 0 && !timeline.left && <p className="muted">ZARU&apos;s AI hasn&apos;t changed anything here in this time.</p>}
      {timeline.days.map(({ day, groups }) => (
        <section key={day} aria-labelledby={`day-${day}`}>
          <h2 id={`day-${day}`} className="ai-day">
            {new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })} <span className="muted">(UTC)</span>
          </h2>
          {groups.map((group) => (
            <GroupBox key={group.key} group={group} context={context} />
          ))}
        </section>
      ))}
      {timeline.left && <p className="muted">{timeline.left}</p>}
      {timeline.older !== undefined && (
        <p>
          <Link href={`${base}${filterQuery(timeline.filters, timeline.older)}`} prefetch={false}>
            Older
          </Link>
        </p>
      )}
      <p className="muted">Commands and things done by hand are in Discord&apos;s audit log and the mod log.</p>
    </>
  );
}

function DiscordLink({ href, children }: { href: string | undefined; children: React.ReactNode }) {
  if (!href) return null;
  return (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

function GroupBox({ group, context }: { group: Group; context: TextContext }) {
  return (
    <article className="panel ai-item">
      <div className="ai-head">
        <span>
          <strong>
            <DiscordText text={group.head} context={context} />
          </strong>
          {group.onCard && <span className="muted"> · from a card</span>}
        </span>
        <span className="muted">
          <DiscordText text={group.at} context={context} />
          {ownLink(group.link, context.guildId) && " · "}
          <DiscordLink href={ownLink(group.link, context.guildId)}>Open in Discord</DiscordLink>
        </span>
      </div>
      {group.wrote !== undefined && (
        <p className="ai-wrote">
          <span className="muted">wrote:</span> “<DiscordText text={group.wrote} context={context} />”
        </p>
      )}
      {group.wroteNote && <p className="ai-wrote muted">{group.wroteNote}</p>}
      <ol className="ai-steps">
        {group.steps.map((step) => (
          <StepLine key={step.id} step={step} context={context} />
        ))}
      </ol>
      {group.cut && <p className="ai-wrote muted">More steps of this request are on the next page.</p>}
    </article>
  );
}

function StepLine({ step, context }: { step: Step; context: TextContext }) {
  return (
    <li>
      <span className={step.state.bad ? "ai-state bad" : "ai-state"}>
        <span aria-hidden="true">{step.state.sign}</span> {step.state.word}
      </span>
      <span className="ai-text">
        <DiscordText text={step.text} context={context} />
        {step.notes.map((note) => (
          <span key={note} className="ai-note muted">
            <DiscordText text={note} context={context} />
          </span>
        ))}
        {step.undoUntil && (
          <span className="ai-note muted">
            To undo it, press Undo under ZARU&apos;s answer in Discord, or write “zaru, undo action {step.id}”. Possible until <DiscordText text={step.undoUntil} context={context} />.
          </span>
        )}
      </span>
      <span className="muted">#{step.id}</span>
    </li>
  );
}

/** a plain GET form: the filters stand in the address, so a view can be shared with another admin */
function FilterForm({ timeline, context, action }: { timeline: Timeline; context: TextContext; action: string }) {
  const { filters } = timeline;
  const tools = Object.entries(LEDGER_TOOL_WORDS).sort(([, a], [, b]) => a.localeCompare(b, "en"));
  return (
    <form key={filterQuery(filters)} className="row ai-filters" action={action} aria-label="Filter the timeline">
      <label>
        Who
        <select name="who" defaultValue={filters.requesterId ?? ""}>
          <option value="">Everyone</option>
          {timeline.people.map((id) => (
            <option key={id} value={id}>
              {personLabel(id, context)}
            </option>
          ))}
        </select>
      </label>
      <label>
        What
        <select name="what" defaultValue={filters.tool ?? ""}>
          <option value="">Everything</option>
          {tools.map(([tool, word]) => (
            <option key={tool} value={tool}>
              {word}
            </option>
          ))}
        </select>
      </label>
      <label>
        Where
        <select name="where" defaultValue={filters.channelId ?? ""}>
          <option value="">Every channel</option>
          {timeline.places.map((id) => (
            <option key={id} value={id}>
              {channelLabel(id, context)}
            </option>
          ))}
        </select>
      </label>
      <label>
        Show
        <select name="show" defaultValue={filters.state ?? ""}>
          <option value="">All steps</option>
          <option value="undoable">Can still be undone</option>
          <option value="problems">Failed or refused</option>
        </select>
      </label>
      <label>
        Since
        <select name="since" defaultValue={String(filters.days)}>
          {DAYS.map((days) => (
            <option key={days} value={days}>
              {days === 1 ? "24 hours" : `${days} days`}
            </option>
          ))}
        </select>
      </label>
      <button className="btn secondary" type="submit">
        Show
      </button>
    </form>
  );
}
