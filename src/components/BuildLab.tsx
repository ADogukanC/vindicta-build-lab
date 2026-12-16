"use client";

import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { useBuilds } from "@/lib/store/useBuilds";
import { calculateBuild } from "@/lib/calc/engine";
import { dpsAttribution } from "@/lib/calc/metrics";
import { encodeBuildCode, resolveBuildCode, toSharedBuild } from "@/lib/buildCode";
import { normalizeBuild } from "@/lib/build";
import { roundToTotal } from "@/lib/format";
import type { Build, CalcContext } from "@/lib/types";
import { BuildTabs } from "./BuildTabs";
import { HeroControls } from "./HeroControls";
import { ItemShop } from "./ItemShop";
import { LoadoutPanel } from "./LoadoutPanel";
import { SharePrompt } from "./SharePrompt";
import { StatsPanel } from "./StatsPanel";
import { FalloffChart } from "./FalloffChart";
import { buildBreakpoints, NetWorthSlider } from "./NetWorthSlider";

export function BuildLab({ ctx, sharedCode }: { ctx: CalcContext; sharedCode?: string }) {
  const store = useBuilds();
  const [sharePromptOpen, setSharePromptOpen] = useState(false);
  const [shareResult, setShareResult] = useState<
    { code: string; url: string; dbBacked: boolean; published: boolean; publishedName?: string } | null
  >(null);
  const [sharing, setSharing] = useState(false);
  // Tracks only the post-hoc "list it" button's own async lifecycle —
  // whether a build ended up listed lives on `shareResult.published` itself.
  const [submission, setSubmission] = useState<"idle" | "submitting" | "error">("idle");
  const [sharedBanner, setSharedBanner] = useState<{ name: string } | "error" | null>(null);
  // Shared by the Output panel's toggle and the falloff chart, so both agree on
  // whether they're showing this build's own resist shred.
  const [shred, setShred] = useState(true);

  useEffect(() => {
    void store.hydrate();
    // `hydrate` is idempotent and reads the latest state itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A build arriving via /b/<code> is resolved from the database first (or
  // decoded client-side as a fallback — see `resolveBuildCode`) and added
  // once, the first time it is seen.
  useEffect(() => {
    if (!sharedCode || !store.hydrated) return;
    let cancelled = false;
    (async () => {
      try {
        const decoded = await resolveBuildCode(sharedCode);
        const build = normalizeBuild(decoded as Partial<Build>);
        if (cancelled) return;
        if (
          store.builds.some((b) => b.name === build.name && b.createdAt === build.createdAt)
        ) {
          setSharedBanner({ name: build.name });
          return;
        }
        store.addBuild(build);
        setSharedBanner({ name: build.name });
      } catch {
        if (!cancelled) setSharedBanner("error");
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sharedCode, store.hydrated]);

  const build = store.activeBuild();

  const result = useMemo(() => (build ? calculateBuild(build, ctx) : null), [build, ctx]);

  const itemsBySlug = useMemo(
    () => new Map(ctx.items.map((i) => [i.slug, i])),
    [ctx.items],
  );

  const loadoutRows = useMemo(() => {
    if (!build) return [];
    return build.items
      .map((entry) => {
        const item = itemsBySlug.get(entry.slug);
        return item ? { item, entry } : null;
      })
      .filter((r): r is { item: NonNullable<ReturnType<typeof itemsBySlug.get>>; entry: typeof build.items[number] } =>
        Boolean(r),
      );
  }, [build, itemsBySlug]);

  const ownedSlugs = useMemo(
    () => new Set(build?.items.map((i) => i.slug) ?? []),
    [build],
  );

  // Each held item's share of the headline Ground/Flight DPS, plus the hero's
  // own baseline, adding up exactly to the Output panel's numbers (see
  // `dpsAttribution`). Up to 4096 engine runs, so it trails the input by a
  // frame rather than blocking the slider.
  const deferredBuild = useDeferredValue(build);
  const attribution = useMemo(
    () => (deferredBuild ? dpsAttribution(deferredBuild, ctx) : null),
    [deferredBuild, ctx],
  );
  const dpsContributions = useMemo(() => {
    const pick = (set: { raw: number; shredded: number }) => (shred ? set.shredded : set.raw);
    const shares = new Map<string, { ground: number; flight: number }>();
    if (!attribution) return { base: null, shares };
    // Rounded together so the whole numbers shown add up to the headline's.
    const slugs = [...attribution.shares.keys()];
    const rounded = (mode: "ground" | "flight") =>
      roundToTotal([
        pick(attribution.base[mode]),
        ...slugs.map((slug) => pick(attribution.shares.get(slug)![mode])),
      ]);
    const ground = rounded("ground");
    const flight = rounded("flight");
    slugs.forEach((slug, i) => shares.set(slug, { ground: ground[i + 1], flight: flight[i + 1] }));
    return { base: { ground: ground[0], flight: flight[0] }, shares };
  }, [attribution, shred]);

  async function share(publish: boolean) {
    if (!build) return;
    setSharing(true);
    setSubmission("idle");
    try {
      let code: string;
      let dbBacked = true;
      try {
        const response = await fetch("/api/builds", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(toSharedBuild(build)),
        });
        if (!response.ok) throw new Error("share API failed");
        ({ code } = (await response.json()) as { code: string });
      } catch {
        // Offline, or the database is down — fall back to the old
        // client-only code so sharing still works, just longer (and without
        // a "list on the build browser" option, since there's no row to list).
        code = await encodeBuildCode(build);
        dbBacked = false;
      }
      const url = `${window.location.origin}/b/${code}`;
      // Listing is immediate — no admin approval queue — so this either
      // succeeds right away or the result box below offers the same "list
      // it" button as a fallback.
      let published = false;
      let publishedName: string | undefined;
      if (publish && dbBacked) {
        try {
          const response = await fetch(`/api/builds/${code}/publish`, { method: "POST" });
          published = response.ok;
          if (response.ok) ({ name: publishedName } = (await response.json()) as { name: string });
        } catch {
          published = false;
        }
      }
      setShareResult({ code, url, dbBacked, published, publishedName });
      await navigator.clipboard.writeText(code).catch(() => {});
    } catch {
      alert("Could not generate a share code for this build.");
    } finally {
      setSharing(false);
    }
  }

  async function publishToDirectory() {
    if (!shareResult) return;
    setSubmission("submitting");
    try {
      const response = await fetch(`/api/builds/${shareResult.code}/publish`, { method: "POST" });
      if (!response.ok) throw new Error("publish failed");
      const { name } = (await response.json()) as { name: string };
      setShareResult((current) => (current ? { ...current, published: true, publishedName: name } : current));
      setSubmission("idle");
    } catch {
      setSubmission("error");
    }
  }

  if (!store.hydrated || !build || !result) {
    return <div className="py-20 text-center text-sm text-ink-300">Loading builds…</div>;
  }

  return (
    <>
      <BuildTabs
        builds={store.builds}
        activeId={store.activeId}
        compareIds={store.compareIds}
        onSelect={store.setActive}
        onAdd={() => store.addBuild()}
        onRename={store.renameBuild}
        onRecolor={store.recolorBuild}
        onDuplicate={store.duplicate}
        onDelete={store.deleteBuild}
        onToggleCompare={store.toggleCompare}
        onImport={(builds) => store.importBuilds(builds)}
        onShare={() => setSharePromptOpen(true)}
        soulsFor={(b) => calculateBuild(b, ctx).timeline.itemValue}
      />

      {sharePromptOpen && (
        <SharePrompt
          buildName={build.name}
          submitting={sharing}
          onCancel={() => setSharePromptOpen(false)}
          onConfirm={(publish) => {
            setSharePromptOpen(false);
            void share(publish);
          }}
        />
      )}

      {sharedBanner && sharedBanner !== "error" && (
        <div className="mb-3 flex items-center gap-2 rounded-lg border border-amber-brand/40 bg-amber-brand/10 px-3 py-2 text-[13px] text-amber-brand">
          Opened a shared build: <strong>{sharedBanner.name}</strong>. It has been added to your
          library as a copy — edit away, the original is untouched.
          <button className="btn ml-auto px-2 py-0.5 text-[11px]" onClick={() => setSharedBanner(null)}>
            Dismiss
          </button>
        </div>
      )}
      {sharedBanner === "error" && (
        <div className="mb-3 flex items-center gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-[13px] text-red-300">
          That share link doesn&apos;t look like a valid build code.
          <button className="btn ml-auto px-2 py-0.5 text-[11px]" onClick={() => setSharedBanner(null)}>
            Dismiss
          </button>
        </div>
      )}

      {shareResult && (
        <div className="mb-3 rounded-lg border border-amber-brand/40 bg-amber-brand/10 px-3 py-2 text-[13px]">
          <div className="flex items-center gap-2">
            <span className="shrink-0 text-amber-brand">Share code copied:</span>
            <code className="min-w-0 flex-1 truncate text-ink-100">{shareResult.code}</code>
            <button
              className="btn shrink-0 px-2 py-0.5 text-[11px]"
              onClick={() => void navigator.clipboard.writeText(shareResult.code).catch(() => {})}
            >
              Copy code
            </button>
            <button
              className="btn shrink-0 px-2 py-0.5 text-[11px]"
              onClick={() => setShareResult(null)}
            >
              Dismiss
            </button>
          </div>
          <div className="mt-1 flex items-center gap-2 text-[11px] text-ink-500">
            <span className="shrink-0">
              Paste that into "Import code" on another computer. Or, once this site is hosted
              somewhere you can both reach, send the link instead:
            </span>
            <code className="min-w-0 flex-1 truncate">{shareResult.url}</code>
            <button
              className="btn shrink-0 px-1.5 py-0 text-[10px]"
              onClick={() => void navigator.clipboard.writeText(shareResult.url).catch(() => {})}
            >
              Copy link
            </button>
          </div>
          {shareResult.dbBacked && (
            <div className="mt-1.5 flex items-center gap-2 border-t border-amber-brand/20 pt-1.5 text-[11px]">
              {shareResult.published ? (
                <span className="text-emerald-400">
                  ✓ Listed on the build browser
                  {shareResult.publishedName && shareResult.publishedName !== build.name
                    ? ` as "${shareResult.publishedName}" (that name was already taken).`
                    : "."}
                </span>
              ) : (
                <>
                  <span className="text-ink-500">
                    Want this listed on the build browser for others to find?
                  </span>
                  <button
                    className="btn shrink-0 px-2 py-0.5 text-[10px]"
                    disabled={submission === "submitting"}
                    onClick={() => void publishToDirectory()}
                  >
                    {submission === "submitting" ? "Listing…" : "List it"}
                  </button>
                  {submission === "error" && (
                    <span className="text-red-300">Listing failed — try again.</span>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}
      {sharing && <p className="mb-3 text-[13px] text-ink-300">Generating share code…</p>}

      <section className="panel mb-3 px-3 py-2">
        <NetWorthSlider
          value={build.soulsEarned}
          onChange={store.setSouls}
          breakpoints={buildBreakpoints(result.timeline.transactions, itemsBySlug)}
          detail={
            <span className="tnum mr-2 text-[10px] text-ink-500">
              {result.boons} boons · {result.timeline.heldSlugs.size} items worth{" "}
              {result.timeline.itemValue.toLocaleString()}
            </span>
          }
        />
      </section>

      <div className="grid gap-3 xl:grid-cols-12">
        <div className="flex flex-col gap-3 xl:col-span-8">
          <HeroControls
            build={build}
            hero={ctx.hero}
            progression={ctx.progression}
            result={result}
            onChange={(patch) => store.updateActive(patch)}
          />
          <LoadoutPanel
            build={build}
            ctx={ctx}
            rows={loadoutRows}
            result={result}
            dpsContributions={dpsContributions}
            sellOrder={build.sellOrder ?? []}
            onRemove={store.removeItem}
            onPatch={store.patchItem}
            onMove={store.moveItem}
            onSetSells={store.setSells}
            onClear={() => store.updateActive({ items: [], sellOrder: [] })}
            onSetAllConditionals={(active) =>
              store.updateActive({
                items: build.items.map((i) =>
                  itemsBySlug.get(i.slug)?.conditional ? { ...i, active } : i,
                ),
              })
            }
            abilities={ctx.hero.abilities
              .slice()
              .sort((a, b) => a.slot - b.slot)
              .map((a) => ({ key: a.key, name: a.name, slot: a.slot }))}
            imbueTargets={build.imbueTargets ?? {}}
            onImbue={(slug, abilityKey) => {
              const next = { ...(build.imbueTargets ?? {}) };
              if (abilityKey) next[slug] = abilityKey;
              else delete next[slug];
              store.updateActive({ imbueTargets: next });
            }}
          />
          <FalloffChart
            result={result}
            rangeMeters={build.rangeMeters}
            onRangeChange={(rangeMeters) => store.updateActive({ rangeMeters })}
            shred={shred}
          />
          <div className="min-h-[28rem]">
            <ItemShop
              items={ctx.items}
              ownedSlugs={ownedSlugs}
              ctx={result ? { spiritPower: result.spiritPower, boons: result.boons } : undefined}
              onAdd={(item) => store.addItem(item)}
              onRemove={store.removeItem}
            />
          </div>
        </div>

        <div className="xl:col-span-4">
          <div className="xl:sticky xl:top-[4.5rem]">
            <StatsPanel
              result={result}
              rows={loadoutRows}
              enemyBulletResistPct={build.enemyBulletResistPct}
              enemySpiritResistPct={build.enemySpiritResistPct}
              enemyHasPlatedArmor={build.enemyHasPlatedArmor}
              onEnemyResistChange={(patch) => store.updateActive(patch)}
              shred={shred}
              onShredChange={setShred}
            />
          </div>
        </div>
      </div>
    </>
  );
}
