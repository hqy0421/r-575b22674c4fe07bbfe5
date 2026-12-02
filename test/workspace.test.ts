import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/server/http.ts";
import { compile, digest, drawing, hit, previous } from "../src/drawings/catalog.ts";
import type { EditionInput } from "../src/drawings/catalog.ts";
import { contains, identity, intersect, inverse, overlaps, transform } from "../src/geometry/plan.ts";
import { Store } from "../src/server/store.ts";
import type { Command, Seed } from "../src/server/store.ts";
import { basis, closure } from "../src/review/assessment.ts";
import { evidenceIndex, prepare } from "../src/release/package.ts";

const seed: Seed = JSON.parse(await readFile(new URL("../fixtures/north-hall.json", import.meta.url), "utf8"));

test("registered geometry yields stable fingerprints and site-coordinate hits", () => {
  const catalog = seed.drawings.map(compile);
  const current = drawing(catalog, "A101", "r2")!;
  const prior = previous(catalog, current)!;
  const wall = current.parts.find(part => part.id === "wall-n")!;
  assert.notDeepEqual(current.matrix, identity);
  assert.deepEqual(transform(inverse(current.matrix), wall.siteOutline[0]), wall.outline[0]);
  assert.equal(wall.fingerprint, prior.parts.find(part => part.id === "wall-n")!.fingerprint);
  assert.deepEqual(hit(current, [52, 22], new Set(["walls"])).map(part => part.id), ["wall-n"]);
  assert.deepEqual(hit(current, [52, 22], new Set(["grid"])), []);
  assert.deepEqual(hit(current, [60, 58], new Set(["walls"])), []);
  assert.equal(overlaps([[0, 0], [1, 0], [1, 1]], [[1, 0], [2, 0], [1, 1]]), false);
  const invalid: EditionInput = structuredClone(seed.drawings[0]);
  invalid.controls[2].site = [1, 130];
  assert.throws(() => compile(invalid), /inconsistent/);
});

test("convex intersection yields the overlapping region", () => {
  const a: [number, number][] = [[0, 0], [4, 0], [4, 4], [0, 4]];
  const b: [number, number][] = [[2, 1], [6, 1], [6, 5], [2, 5]];
  const region = intersect(a, b);
  assert.equal(region.length, 4);
  for (const expected of [[2, 1], [4, 1], [4, 4], [2, 4]]) {
    assert.ok(region.some(([x, y]) => Math.abs(x - expected[0]) < 1e-9 && Math.abs(y - expected[1]) < 1e-9),
      `missing vertex ${expected}`);
  }
  assert.deepEqual(intersect(a, [[10, 10], [11, 10], [11, 11], [10, 11]]), []);
  assert.ok(region.every(point => contains([[-1, -1], [7, -1], [7, 7], [-1, 7]], point)));
  assert.ok(!region.every(point => contains([[2, 1], [4, 1], [4, 4], [2, 3]], point)));
});

test("split part IDs cannot retain approval and closure exposes pinned dependencies", async t => {
  const folder = await mkdtemp(join(tmpdir(), "sheetverdict-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const store = new Store(join(folder, "workspace.json"), seed);
  const state = store.snapshot();
  const current = drawing(state.catalog, "A101", "r2")!;
  const find = (id: string) => current.parts.find(part => part.id === id)!;
  assert.equal(basis(state, current, find("wall-n"))?.target.edition, "r1");
  assert.equal(basis(state, current, find("core")), undefined);
  assert.equal(basis(state, current, find("core-e")), undefined);
  assert.deepEqual(closure(state).blockers.filter(row => row.kind === "review").map(row => row.at).sort(),
    ["A101/r2/core", "A101/r2/core-e"]);
  assert.equal(closure(state).clashes.length, 2);

  store.apply("select", { generation: state.generation, sheet: "A101", edition: "r1" });
  assert.ok(closure(store.snapshot()).blockers.some(row => row.kind === "inactive-reference" &&
    row.path.join(":") === "M101/r1/grille:A101/r2/wall-n"));
});

test("conditional clash exemption needs both disciplines and a containing scope", async t => {
  const folder = await mkdtemp(join(tmpdir(), "sheetverdict-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const store = new Store(join(folder, "workspace.json"), seed);
  let generation = store.snapshot().generation;
  const apply = (command: Command, body: object) => {
    const result = store.apply(command, { ...body, generation });
    generation = result.generation;
    return result;
  };

  const [first, second] = closure(store.snapshot()).clashes;
  assert.equal(first.exempt, false);
  const xs = first.intersection.map(point => point[0]);
  const ys = first.intersection.map(point => point[1]);
  const scope: [number, number][] = [
    [Math.min(...xs) - 1, Math.min(...ys) - 1], [Math.max(...xs) + 1, Math.min(...ys) - 1],
    [Math.max(...xs) + 1, Math.max(...ys) + 1], [Math.min(...xs) - 1, Math.max(...ys) + 1]
  ];

  assert.throws(() => store.apply("exempt", { generation, clash: "unknown", scope, discipline: "ARC", note: "x" }),
    /outside the selected drawing set/);
  assert.throws(() => store.apply("exempt", { generation, clash: first.id, scope: [[0, 0], [1, 0], [1, 1]], discipline: "ARC", note: "too small" }),
    /contain the actual intersection/);
  assert.throws(() => store.apply("exempt", { generation, clash: first.id, scope: [[0, 0], [4, 0], [2, 1], [4, 4], [0, 4]], discipline: "ARC", note: "concave" }),
    /convex/);
  assert.throws(() => store.apply("exempt", { generation, clash: first.id, scope, discipline: "STR", note: "wrong trade" }),
    /an end of the clash/);

  apply("exempt", { clash: first.id, scope, discipline: "ARC", note: "ARC accepts the shared zone" });
  const halfway = closure(store.snapshot());
  assert.equal(halfway.clashes.find(clash => clash.id === first.id)!.exempt, false);
  assert.ok(halfway.blockers.some(row => row.kind === "clash" && row.at === first.id));

  assert.throws(() => store.apply("exempt", { generation, clash: first.id, scope, discipline: "ARC", note: "again" }),
    /already confirmed/);
  const shifted = scope.map(([x, y]) => [x + 0.5, y] as [number, number]);
  assert.throws(() => store.apply("exempt", { generation, clash: first.id, scope: shifted, discipline: "MEP", note: "other scope" }),
    /does not match/);

  apply("exempt", { clash: first.id, scope, discipline: "MEP", note: "MEP accepts the shared zone" });
  const cleared = closure(store.snapshot());
  assert.equal(cleared.clashes.find(clash => clash.id === first.id)!.exempt, true);
  assert.ok(!cleared.blockers.some(row => row.kind === "clash" && row.at === first.id));
  assert.ok(cleared.blockers.some(row => row.kind === "clash" && row.at === second.id));

  const tampered = store.snapshot();
  tampered.exemptions.push({
    clash: second.id, scope: [[0, 0], [1, 0], [1, 1]],
    confirmations: [
      { serial: 1, discipline: "ARC", note: "forged" },
      { serial: 2, discipline: "MEP", note: "forged" }
    ]
  });
  const rechecked = closure(tampered);
  assert.equal(rechecked.clashes.find(clash => clash.id === second.id)!.exempt, false);
  assert.ok(rechecked.blockers.some(row => row.kind === "clash" && row.at === second.id));

  for (const row of closure(store.snapshot()).rows.filter(row => !row.review)) {
    apply("review", { target: row.target, fingerprint: row.part.fingerprint, decision: "accepted", note: "Checked split clearance" });
  }
  apply("resolve", { clash: second.id, note: "Confirmed coordinated opening" });
  assert.ok(prepare(store.snapshot(), generation).canIssue);
  apply("issue", {});

  const record = store.snapshot().packages.at(-1)!;
  const exempted = record.clashes.find(clash => clash.id === first.id)!;
  assert.equal(exempted.exempt, true);
  assert.deepEqual(exempted.exemption!.scope, scope);
  assert.deepEqual(exempted.exemption!.confirmations.map(entry => entry.discipline).sort(), ["ARC", "MEP"]);
  const evidence = evidenceIndex(record).clashes.find(clash => clash.id === first.id)!;
  assert.equal(evidence.exemption!.confirmations.length, 2);
  assert.ok(evidence.intersection!.length >= 3);

  apply("select", { sheet: "A101", edition: "r1" });
  const switched = closure(store.snapshot());
  assert.ok(switched.clashes.length > 0);
  assert.ok(switched.clashes.every(clash => !clash.exempt));
  assert.ok(switched.blockers.some(row => row.kind === "clash"));
});

test("HTTP issues the reviewed generation and reopens immutable package evidence", async t => {
  const folder = await mkdtemp(join(tmpdir(), "sheetverdict-"));
  const file = join(folder, "workspace.json");
  const app = createApp(file);
  await new Promise<void>(resolve => app.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise<void>((resolve, reject) => app.close(error => error ? reject(error) : resolve()));
    await rm(folder, { recursive: true, force: true });
  });
  const bound = app.address();
  assert.ok(bound && typeof bound === "object");
  const origin = `http://127.0.0.1:${bound.port}`;
  const get = (path: string) => fetch(origin + path).then(response => response.json());
  const post = (path: string, body: object) => fetch(origin + path, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  assert.match(await fetch(origin).then(response => response.text()), /Drawing workbench/);
  const initial = await get("/api/preview");
  let generation = initial.generation;
  assert.equal((await post("/api/issue", { generation })).status, 400);
  assert.equal((await get("/api/preview")).generation, generation);
  assert.deepEqual((await get("/api/hit?sheet=A101&edition=r2&layer=walls&x=52&y=22")).parts
    .map((part: { id: string }) => part.id), ["wall-n"]);

  async function command(path: string, body: object) {
    const response = await post(path, { ...body, generation });
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    generation = result.generation;
    return result;
  }

  for (const row of initial.rows.filter((row: { review?: unknown }) => !row.review)) {
    await command("/api/review", {
      target: row.target, fingerprint: row.part.fingerprint, decision: "accepted", note: "Checked split clearance"
    });
  }
  const [exempted, resolved] = initial.clashes;
  const xs = exempted.intersection.map((point: number[]) => point[0]);
  const ys = exempted.intersection.map((point: number[]) => point[1]);
  const scope = [
    [Math.min(...xs) - 1, Math.min(...ys) - 1], [Math.max(...xs) + 1, Math.min(...ys) - 1],
    [Math.max(...xs) + 1, Math.max(...ys) + 1], [Math.min(...xs) - 1, Math.max(...ys) + 1]
  ];
  const ends = exempted.ends.map((end: { sheet: string; edition: string }) =>
    initial.selected.find((item: { sheet: string; edition: string }) =>
      item.sheet === end.sheet && item.edition === end.edition).discipline);
  assert.equal((await post("/api/exempt", { generation, clash: exempted.id, scope: [[0, 0], [1, 0], [1, 1]], discipline: ends[0], note: "too small" })).status, 400);
  await command("/api/exempt", { clash: exempted.id, scope, discipline: ends[0], note: `${ends[0]} accepts the shared zone` });
  assert.equal((await get("/api/preview")).canIssue, false);
  await command("/api/exempt", { clash: exempted.id, scope, discipline: ends[1], note: `${ends[1]} accepts the shared zone` });
  await command("/api/resolve", { clash: resolved.id, note: "Confirmed coordinated opening" });
  assert.equal((await post("/api/issue", { generation: initial.generation })).status, 409);
  assert.equal((await get("/api/preview")).canIssue, true);
  const expectedGeneration = generation;
  const { issued } = await command("/api/issue", {});
  const path = `/api/releases/${issued}`;
  const { id, ...evidence } = await get(path);
  assert.equal(id, digest(evidence));
  assert.equal(evidence.generation, expectedGeneration);
  const index = await get(`${path}/evidence`);
  assert.ok(index.components.some((row: { at: string; basis: string }) =>
    row.at === "A101/r2/wall-n" && row.basis === "A101/r1/wall-n"));
  const exemptedEvidence = index.clashes.find((row: { id: string }) => row.id === exempted.id);
  assert.equal(exemptedEvidence.exemption.confirmations.length, 2);
  assert.deepEqual(exemptedEvidence.exemption.confirmations.map((row: { discipline: string }) => row.discipline).sort(),
    [...ends].sort());
  assert.deepEqual(exemptedEvidence.exemption.scope, scope);
  assert.ok(exemptedEvidence.intersection.length >= 3);
  assert.equal(index.clashes.find((row: { id: string }) => row.id === resolved.id).resolution,
    "Confirmed coordinated opening");

  await command("/api/select", { sheet: "M101", edition: "r2" });
  assert.deepEqual(await get(path), { id, ...evidence });
  assert.equal(new Store(file, seed).snapshot().packages[0].id, id);
  assert.equal(new Store(file, seed).snapshot().active.M101, "r2");
});
