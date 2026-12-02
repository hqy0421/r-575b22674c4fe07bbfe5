import { address, digest, drawing, key, previous, resolve } from "../drawings/catalog.ts";
import type { Component, Drawing, Target } from "../drawings/catalog.ts";
import { contains, intersect, overlaps } from "../geometry/plan.ts";
import type { Point } from "../geometry/plan.ts";

export interface Review {
  serial: number;
  target: Target;
  fingerprint: string;
  decision: "accepted" | "revise";
  note: string;
}
export interface ClashResolution { serial: number; clash: string; note: string }
export interface ClashConfirmation { serial: number; discipline: string; note: string }
export interface ClashExemption { clash: string; scope: Point[]; confirmations: ClashConfirmation[] }
export interface ReviewState {
  catalog: Drawing[];
  active: Record<string, string>;
  reviews: Review[];
  resolutions: ClashResolution[];
  exemptions: ClashExemption[];
}
export interface Clash { id: string; ends: [Target, Target]; intersection: Point[] }

export function basis(state: ReviewState, sheet: Drawing, part: Component): Review | undefined {
  const own = state.reviews.findLast(review => key(review.target) === key(address(sheet, part)) &&
    review.fingerprint === part.fingerprint);
  if (own) return own;

  const predecessor = previous(state.catalog, sheet);
  if (!predecessor || predecessor.discipline !== sheet.discipline) return undefined;
  const priorParts = predecessor.parts.filter(candidate => candidate.layer === part.layer &&
    overlaps(candidate.siteOutline, part.siteOutline));
  if (priorParts.length !== 1) return undefined;
  const [prior] = priorParts;
  if (prior.fingerprint !== part.fingerprint || prior.occupancy !== part.occupancy ||
      JSON.stringify(prior.refs.map(key).sort()) !== JSON.stringify(part.refs.map(key).sort())) return undefined;
  if (sheet.parts.filter(candidate => candidate.layer === part.layer &&
      overlaps(prior.siteOutline, candidate.siteOutline)).length !== 1) return undefined;

  const inherited = basis(state, predecessor, prior);
  return inherited?.decision === "accepted" ? inherited : undefined;
}

export function activeDrawings(state: ReviewState): Drawing[] {
  return Object.entries(state.active).sort(([a], [b]) => a.localeCompare(b)).map(([sheet, edition]) => {
    const selected = drawing(state.catalog, sheet, edition);
    if (!selected) throw new Error(`Unknown active drawing ${sheet}/${edition}`);
    return selected;
  });
}

export function clashes(selected: Drawing[]): Clash[] {
  const results: Clash[] = [];
  for (const [index, first] of selected.entries()) {
    for (const second of selected.slice(index + 1)) {
      if (first.discipline === second.discipline) continue;
      for (const a of first.parts.filter(part => part.occupancy)) {
        for (const b of second.parts.filter(part => part.occupancy)) {
          if (!overlaps(a.siteOutline, b.siteOutline)) continue;
          const ends: Clash["ends"] = [address(first, a), address(second, b)];
          results.push({ id: digest(ends.map(key).sort()), ends, intersection: intersect(a.siteOutline, b.siteOutline) });
        }
      }
    }
  }
  return results.sort((a, b) => a.id.localeCompare(b.id));
}

export interface Blocker {
  kind: "review" | "missing-reference" | "inactive-reference" | "reference-cycle" | "clash";
  at: string;
  path: string[];
}
export interface ClosureRow { target: Target; part: Component; review?: Review }

export function closure(state: ReviewState) {
  const selected = activeDrawings(state);
  const rows = new Map<string, ClosureRow>();
  const complete = new Set<string>();
  const blockers: Blocker[] = [];
  const issue = (kind: Blocker["kind"], at: string, path: string[]) => blockers.push({ kind, at, path });

  function visit(ref: Target, trail: string[]) {
    const at = key(ref);
    const path = [...trail, at];
    if (trail.includes(at)) {
      issue("reference-cycle", at, path);
      return;
    }
    if (complete.has(at)) return;
    const found = resolve(state.catalog, ref);
    if (!found) {
      issue("missing-reference", at, path);
      return;
    }
    if (state.active[ref.sheet] !== ref.edition) {
      issue("inactive-reference", at, path);
      return;
    }
    const { sheet, part } = found;
    const review = basis(state, sheet, part);
    rows.set(at, { target: ref, part, review });
    if (review?.decision !== "accepted") issue("review", at, path);
    for (const next of part.refs) visit(next, path);
    complete.add(at);
  }

  for (const sheet of selected) for (const part of sheet.parts) visit(address(sheet, part), []);
  const disciplines = new Map(selected.map(sheet => [`${sheet.sheet}/${sheet.edition}`, sheet.discipline]));
  const collisionRows = clashes(selected).map(clash => {
    const resolution = state.resolutions.findLast(entry => entry.clash === clash.id);
    const exemption = state.exemptions.findLast(entry => entry.clash === clash.id);
    const required = clash.ends.map(end => disciplines.get(`${end.sheet}/${end.edition}`));
    const confirmed = new Set(exemption?.confirmations.map(entry => entry.discipline));
    const covered = !!exemption && clash.intersection.every(point => contains(exemption.scope, point));
    const exempt = covered && required.every(discipline => confirmed.has(discipline));
    if (!resolution && !exempt) issue("clash", clash.id, clash.ends.map(key));
    return { ...clash, resolution, exemption, exempt };
  });
  return { selected, rows: [...rows.values()], clashes: collisionRows, blockers };
}
