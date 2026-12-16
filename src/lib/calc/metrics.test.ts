/**
 * `itemContributions` and `purchaseCandidates` used to reason about the whole
 * ordered purchase plan (`build.items`) rather than the loadout actually held
 * at the build's souls figure. That let a purchase still pending later in the
 * plan leak into a held item's "removed" test, and let it get force-purchased
 * (with invented souls-earned and invented boons) whenever a candidate item's
 * cost pushed past the current souls figure. These tests pin both down.
 */
import { describe, expect, it } from "vitest";
import { SEED_HERO, SEED_ITEMS, SEED_PROGRESSION } from "../data/seed";
import { createBuild, createBuildItem } from "../build";
import type { BuildItem } from "../types";
import { dpsAttribution, itemContributions, purchaseCandidates, sameTierAlternatives } from "./metrics";
import { calculateBuild } from "./engine";

const ctx = { hero: SEED_HERO, items: SEED_ITEMS, progression: SEED_PROGRESSION };
const bySlug = new Map(SEED_ITEMS.map((i) => [i.slug, i]));
const closeQuarters = bySlug.get("close-quarters")!;
const extendedMagazine = bySlug.get("extended-magazine")!;
const cheatDeath = bySlug.get("cheat-death")!; // 6400 souls, well past the souls figure below
const extraHealth = bySlug.get("extra-health")!;
// Fire rate only from a conditional (defaults off) per-stack bonus — a good
// probe for the active/stack assumption behaviour below.
const glassCannon = bySlug.get("glass-cannon")!;

describe("itemContributions", () => {
  it("only scores items actually held at the build's souls figure", () => {
    // Cheat Death is in the plan but, at 1600 souls earned, hasn't been
    // reached yet - it should not appear as an "owned" item to score.
    const build = createBuild({
      items: [createBuildItem(closeQuarters), createBuildItem(extendedMagazine), createBuildItem(cheatDeath)],
      soulsEarned: 1600,
    });
    const rows = itemContributions(build, ctx, "groundDps");
    expect(rows.map((r) => r.item.slug).sort()).toEqual(["close-quarters", "extended-magazine"]);
  });

  it("forces a held conditional item's bonus on even if the saved build has it toggled off", () => {
    // Glass Cannon's fire rate lives entirely behind a conditional the item
    // defaults to off; a saved build sitting on that default should not zero
    // out its own value-per-soul figure.
    const entry: BuildItem = { ...createBuildItem(glassCannon), active: false };
    const build = createBuild({ items: [entry], soulsEarned: 50000 });
    const row = itemContributions(build, ctx, "fireRate", "full").find((r) => r.item.slug === "glass-cannon");
    expect(row?.delta).toBeGreaterThan(0);
  });

  it("switches to ranking by raw contribution when rankBy is 'raw'", () => {
    const build = createBuild({
      items: [createBuildItem(closeQuarters), createBuildItem(extendedMagazine), createBuildItem(cheatDeath)],
      soulsEarned: 50000,
    });
    const byValue = itemContributions(build, ctx, "health", "full", "value");
    const byRaw = itemContributions(build, ctx, "health", "full", "raw");
    expect(byValue.map((r) => r.item.slug)).toEqual(
      [...byValue].sort((a, b) => b.deltaPer1kSouls - a.deltaPer1kSouls).map((r) => r.item.slug),
    );
    expect(byRaw.map((r) => r.item.slug)).toEqual(
      [...byRaw].sort((a, b) => b.delta - a.delta).map((r) => r.item.slug),
    );
  });
});

describe("purchaseCandidates", () => {
  it("prices a candidate off itself, unaffected by an unrelated pending purchase later in the plan", () => {
    // Same held loadout (just Close Quarters) in both builds; the "noisy"
    // one also has Cheat Death sitting pending in the plan, past reach at
    // this souls figure. A candidate's price and value should not depend on
    // an unrelated purchase it was never inserted next to.
    const clean = createBuild({
      items: [createBuildItem(closeQuarters)],
      soulsEarned: 800,
    });
    const noisy = createBuild({
      items: [createBuildItem(closeQuarters), createBuildItem(cheatDeath)],
      soulsEarned: 800,
    });

    const cleanCandidate = purchaseCandidates(clean, ctx, "health", 50).find(
      (c) => c.item.slug === "extra-health",
    )!;
    const noisyCandidate = purchaseCandidates(noisy, ctx, "health", 50).find(
      (c) => c.item.slug === "extra-health",
    )!;

    expect(cleanCandidate).toBeDefined();
    expect(noisyCandidate).toBeDefined();
    // The candidate costs exactly its own sticker price - Cheat Death's 6400
    // must not be folded into it.
    expect(cleanCandidate.cost).toBe(800);
    expect(noisyCandidate.cost).toBe(800);
    expect(noisyCandidate.delta).toBeCloseTo(cleanCandidate.delta, 6);
    expect(noisyCandidate.deltaPer1kSouls).toBeCloseTo(cleanCandidate.deltaPer1kSouls, 6);
  });

  it("does not invent boons to afford a candidate that outpaces the current souls figure", () => {
    // 800 souls earned isn't enough to also hold a 6400-souls item, so
    // reaching it requires bumping the simulated souls-earned figure - which
    // must not be allowed to bump the boon count (and therefore every
    // boon-scaled stat) along with it.
    const build = createBuild({ items: [createBuildItem(closeQuarters)], soulsEarned: 800 });

    const withoutBump = purchaseCandidates(build, ctx, "health", 50).find(
      (c) => c.item.slug === "extra-health",
    )!;
    // Extra Health only grants a flat 210 health with no per-boon term, so
    // its own delta is a fixed number independent of boons. If boons leaked
    // in from an invented souls-earned figure the health metric would move
    // by more than a single copy of the item's own bonus could explain.
    expect(withoutBump.delta).toBeLessThan(300);
    expect(withoutBump.delta).toBeGreaterThan(0);
  });

  it("assumes an unowned conditional item is active and honors the stack assumption toggle", () => {
    const build = createBuild({ items: [createBuildItem(closeQuarters)], soulsEarned: 50000 });

    const full = purchaseCandidates(build, ctx, "fireRate", 200, "full").find(
      (c) => c.item.slug === "glass-cannon",
    );
    // Glass Cannon's only fire rate comes from its per-stack bonus, gated
    // behind a conditional the item defaults to *off* - "what should I buy
    // next" must assume it's actually used, or the item's whole value here
    // vanishes from the ranking.
    expect(full?.delta).toBeGreaterThan(0);

    // At "no stacks" the per-stack bonus is zero regardless of the forced
    // active toggle, so the item contributes nothing to fire rate and drops
    // out of the candidate list entirely.
    const none = purchaseCandidates(build, ctx, "fireRate", 200, "none").find(
      (c) => c.item.slug === "glass-cannon",
    );
    expect(none).toBeUndefined();

    const half = purchaseCandidates(build, ctx, "fireRate", 200, "half").find(
      (c) => c.item.slug === "glass-cannon",
    );
    expect(half?.delta).toBeGreaterThan(0);
    expect(half!.delta).toBeLessThan(full!.delta);
  });

  it("prices a candidate off the held loadout's own cost, not the plan's gross historical spend", () => {
    // Cheat Death (6400 souls) is bought first and then sold to free a slot
    // for a twelfth item, so the plan's gross historical spend (all thirteen
    // buys) runs 6400 souls above what the twelve items it's currently
    // holding are actually worth - the situation any build reaches once it
    // has sold something pricier than a later candidate on the way to its
    // current loadout. A candidate's netCost must be priced off the held
    // loadout alone: pricing it against gross spend instead would make
    // Extra Health's netCost negative, clamp to 0, and zero out its /1k
    // ranking number along with every other candidate's. The fillers below
    // are all standalone (no components field, no upgrade built from one of
    // the others), so nothing here frees a slot by absorption instead of by
    // the sell this test means to exercise.
    const fillerSlugs = [
      "close-quarters",
      "extra-regen",
      "extra-stamina",
      "grit",
      "healing-rite",
      "melee-lifesteal",
      "rebuttal",
      "battle-vest",
      "bullet-lifesteal",
      "debuff-reducer",
      "enchanters-emblem",
      "spirit-lifesteal",
    ];
    const fillers = fillerSlugs.map((slug) => bySlug.get(slug)!);
    const build = createBuild({
      items: [createBuildItem(cheatDeath), ...fillers.map((i) => createBuildItem(i))],
      sellOrder: [cheatDeath.slug],
      soulsEarned: 100000,
    });
    const candidate = purchaseCandidates(build, ctx, "health", 100).find(
      (c) => c.item.slug === "extra-health",
    );
    expect(candidate).toBeDefined();
    // Extra Health's true net cost is its own sticker price (no components
    // to absorb) - not ~0, and not deflated by the sold Cheat Death.
    expect(candidate!.cost).toBe(extraHealth.cost);
    expect(candidate!.deltaPer1kSouls).toBeGreaterThan(0);
  });

  it("doesn't contaminate a candidate's value with an unrelated auto-sell when the loadout is already full", () => {
    // Twelve held items - a real build reaching max souls will often be at
    // the 12-slot cap. Without a sell order, buying a 13th item there
    // normally forces the timeline to auto-sell whatever was bought first
    // just to make room, and that unrelated loss used to swamp the
    // candidate's own number. Evaluating "what should I buy next" is a
    // hypothetical, not a concrete sell decision, so the slot cap must be
    // lifted for this one simulation.
    const fillers = SEED_ITEMS.filter((i) => i.enabled && i.slug !== "extra-health").slice(0, 12);
    const build = createBuild({
      items: fillers.map((i) => createBuildItem(i)),
      soulsEarned: 100000,
    });
    const candidate = purchaseCandidates(build, ctx, "health", 100).find(
      (c) => c.item.slug === "extra-health",
    );
    expect(candidate).toBeDefined();
    // Extra Health only ever adds health - a leftover slot-cap bug would show
    // a large negative number here instead, from auto-selling a filler item.
    expect(candidate!.delta).toBeGreaterThan(0);
  });

  it("ranks candidates purely by raw value per soul, with no net-worth-stage weighting", () => {
    // At a late-game souls figure, a net-worth-weighted floor would have
    // penalised cheap items in the ranking. With that gone, the returned
    // order must exactly match a plain sort on the candidates' own
    // deltaPer1kSouls, unweighted by the build's souls-earned figure.
    const build = createBuild({ items: [createBuildItem(closeQuarters)], soulsEarned: 62800 });
    const rows = purchaseCandidates(build, ctx, "health", 100);
    const sorted = [...rows].sort((a, b) => b.deltaPer1kSouls - a.deltaPer1kSouls);
    expect(rows.map((r) => r.item.slug)).toEqual(sorted.map((r) => r.item.slug));
  });

  it("switches to ranking by raw gain when rankBy is 'raw'", () => {
    const build = createBuild({ items: [createBuildItem(closeQuarters)], soulsEarned: 62800 });
    const byValue = purchaseCandidates(build, ctx, "health", 100, "full", "value");
    const byRaw = purchaseCandidates(build, ctx, "health", 100, "full", "raw");
    const sortedByValue = [...byValue].sort((a, b) => b.deltaPer1kSouls - a.deltaPer1kSouls);
    const sortedByRaw = [...byRaw].sort((a, b) => b.delta - a.delta);
    expect(byValue.map((r) => r.item.slug)).toEqual(sortedByValue.map((r) => r.item.slug));
    expect(byRaw.map((r) => r.item.slug)).toEqual(sortedByRaw.map((r) => r.item.slug));
    // The two orderings actually differ for a real catalogue - otherwise the
    // toggle wouldn't do anything.
    expect(byValue.map((r) => r.item.slug)).not.toEqual(byRaw.map((r) => r.item.slug));
  });
});

describe("sameTierAlternatives", () => {
  const weakeningHeadshot = bySlug.get("weakening-headshot")!; // tier 2
  const hollowPoint = bySlug.get("hollow-point")!; // tier 3, bought after

  it("only offers same-tier items, sorted by flight DPS, including the actual pick", () => {
    const build = createBuild({
      items: [createBuildItem(closeQuarters), createBuildItem(weakeningHeadshot), createBuildItem(hollowPoint)],
      soulsEarned: 62800,
    });
    const rows = sameTierAlternatives(build, ctx, 1);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.item.tier).toBe(2);
    expect(rows.some((r) => r.isCurrent && r.item.slug === "weakening-headshot")).toBe(true);
    const current = rows.find((r) => r.isCurrent)!;
    expect(current.groundDelta).toBe(0);
    expect(current.flightDelta).toBe(0);
    const sorted = [...rows].sort((a, b) => b.flightDps - a.flightDps);
    expect(rows.map((r) => r.item.slug)).toEqual(sorted.map((r) => r.item.slug));
  });

  it("ignores purchases later in the plan and excludes items already owned earlier", () => {
    // Extended Magazine (tier 1) bought before the tier-2 slot must not leak
    // in as a "tier 2" candidate, and buying it again should not be offered.
    const build = createBuild({
      items: [createBuildItem(extendedMagazine), createBuildItem(weakeningHeadshot)],
      soulsEarned: 62800,
    });
    const rows = sameTierAlternatives(build, ctx, 1);
    expect(rows.some((r) => r.item.slug === "extended-magazine")).toBe(false);
  });

  it("caps the list at the requested limit but always keeps the actual pick", () => {
    const build = createBuild({
      items: [createBuildItem(weakeningHeadshot)],
      soulsEarned: 62800,
    });
    const rows = sameTierAlternatives(build, ctx, 0, 3);
    expect(rows.length).toBe(3);
    expect(rows.some((r) => r.isCurrent)).toBe(true);
  });

  it("returns nothing for an out-of-range index", () => {
    const build = createBuild({ items: [createBuildItem(weakeningHeadshot)], soulsEarned: 1600 });
    expect(sameTierAlternatives(build, ctx, 5)).toEqual([]);
  });

  it("honors the stack assumption, same as itemContributions/purchaseCandidates", () => {
    // Glass Cannon's fire rate lives entirely behind a conditional per-stack
    // bonus that defaults off - "full" stacks should score it higher than
    // "none", the same distinction the compare page's toggle makes.
    const build = createBuild({ items: [createBuildItem(glassCannon)], soulsEarned: 62800 });
    const none = sameTierAlternatives(build, ctx, 0, 5, "none").find((r) => r.isCurrent)!;
    const full = sameTierAlternatives(build, ctx, 0, 5, "full").find((r) => r.isCurrent)!;
    expect(full.flightDps).toBeGreaterThan(none.flightDps);
  });

  it("uses the boons at that slot, not the boons the souls slider has reached since", () => {
    // Slider far past the end of the plan: boons there are much higher than
    // when Weakening Headshot was actually bought. The actual pick's row must
    // equal the build page's own number with the slider parked right at that
    // purchase, and nothing bought after it.
    const items = [createBuildItem(closeQuarters), createBuildItem(weakeningHeadshot), createBuildItem(hollowPoint)];
    const build = createBuild({ items, soulsEarned: 62800 });
    const current = sameTierAlternatives(build, ctx, 1, 50).find((r) => r.isCurrent)!;
    const atSlot = calculateBuild({ ...build, items: items.slice(0, 2) }, ctx);
    const threshold = atSlot.timeline.transactions[1].threshold;
    const expected = calculateBuild({ ...build, items: items.slice(0, 2), soulsEarned: threshold }, ctx);
    expect(current.groundDps).toBeCloseTo(expected.burstDps.ground.shredded, 6);
    expect(current.flightDps).toBeCloseTo(expected.burstDps.flight.shredded, 6);
    const atSlider = calculateBuild(build, ctx);
    expect(expected.boons).toBeLessThan(atSlider.boons);
  });

  it("pins the same boons for every candidate, whatever it costs", () => {
    const items = [createBuildItem(extendedMagazine), createBuildItem(weakeningHeadshot)];
    const build = createBuild({ items, soulsEarned: 62800 });
    // Titanic Magazine (if tier 2 and absorbing Extended Magazine) would cost
    // less here; all rows should still be judged at one boon count, which we
    // can see indirectly: no row moves if the slider moves further.
    const a = sameTierAlternatives(build, ctx, 1, 50);
    const b = sameTierAlternatives({ ...build, soulsEarned: 20000 }, ctx, 1, 50);
    expect(a.map((r) => [r.item.slug, r.flightDps])).toEqual(b.map((r) => [r.item.slug, r.flightDps]));
  });
});

describe("dpsAttribution", () => {
  const ctxItems = (slugs: string[]) => slugs.map((slug) => createBuildItem(bySlug.get(slug)!));

  it("splits the headline DPS into a base plus per-item shares that add up exactly", () => {
    const build = createBuild({
      items: ctxItems([
        "close-quarters",
        "extended-magazine",
        "weakening-headshot",
        "hollow-point",
        "glass-cannon",
        "extra-health",
      ]),
      soulsEarned: 30000,
    });
    const headline = calculateBuild(build, ctx);
    const { base, shares, total } = dpsAttribution(build, ctx);
    expect(shares.size).toBe(headline.timeline.held.length);
    for (const mode of ["ground", "flight"] as const) {
      for (const kind of ["raw", "shredded"] as const) {
        const sum = [...shares.values()].reduce((s, p) => s + p[mode][kind], base[mode][kind]);
        expect(sum).toBeCloseTo(headline.burstDps[mode][kind], 6);
        expect(total[mode][kind]).toBeCloseTo(headline.burstDps[mode][kind], 6);
      }
    }
    // A pure health item adds no damage.
    expect(shares.get("extra-health")!.ground.shredded).toBeCloseTo(0, 6);
  });

  it("scores items as the build has them set, not with forced assumptions", () => {
    const entry = { ...createBuildItem(glassCannon), active: false, stacks: 0 };
    const build = createBuild({ items: [entry], soulsEarned: 30000 });
    const headline = calculateBuild(build, ctx);
    const { base, shares } = dpsAttribution(build, ctx);
    expect(base.ground.shredded + shares.get("glass-cannon")!.ground.shredded).toBeCloseTo(
      headline.groundDps,
      6,
    );
  });

  it("only scores held items", () => {
    const build = createBuild({
      items: [createBuildItem(closeQuarters), createBuildItem(cheatDeath)],
      soulsEarned: 1600,
    });
    expect([...dpsAttribution(build, ctx).shares.keys()]).toEqual(["close-quarters"]);
  });
});

describe("dpsAttribution and resist shred", () => {
  it("credits a shred-only item with the extra damage its shred adds to everything else", () => {
    // Rusted Barrel deals no damage itself; its share is purely its bullet
    // shred multiplying the rest of the build's weapon damage.
    const entries = ["close-quarters", "hollow-point", "rusted-barrel"].map((slug) => ({
      ...createBuildItem(bySlug.get(slug)!),
      shredActive: true,
    }));
    const build = createBuild({ items: entries, soulsEarned: 30000, enemyBulletResistPct: 30 });
    const headline = calculateBuild(build, ctx);
    const { base, shares } = dpsAttribution(build, ctx);
    const barrel = shares.get("rusted-barrel")!;
    // With shred switched off, all that's left is the small weapon-investment
    // bump from its souls counting toward the Weapon category.
    expect(barrel.ground.raw).toBeLessThan(2);
    expect(barrel.ground.shredded).toBeGreaterThan(barrel.ground.raw + 10);
    const sum = [...shares.values()].reduce((s, p) => s + p.ground.shredded, base.ground.shredded);
    expect(sum).toBeCloseTo(headline.groundDps, 6);
  });
});
