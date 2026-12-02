import { describe, expect, it } from "vitest";

import { buildMeshRing, meshRingLayout, meshRingWords } from "./mesh-ring.ts";

/**
 * T1930b — the one-ring table a shell solver and a normals pass read. What they rely on, each
 * case below checking one of them against an oracle that does not share the builder's code:
 * every vertex's neighbours are exactly the vertices it shares an edge with; consecutive
 * neighbours close a triangle of the mesh with the vertex, wound as the mesh winds it (that is
 * what lets a kernel sum a fan's cross products for an outward normal); the triangles round a
 * vertex are exactly the ones naming it; a boundary vertex's fan runs boundary to boundary; a
 * vertex where separate fans meet loses nothing.
 */

/** A regular icosahedron: every triple of vertices two apart is a face, wound outward. */
function icosahedron(): { positions: number[][]; indices: number[] } {
  const phi = (1 + Math.sqrt(5)) / 2;
  const positions: number[][] = [];
  for (const s of [-1, 1]) for (const t of [-1, 1]) positions.push([0, s, t * phi], [s, t * phi, 0], [t * phi, 0, s]);
  const distance = (a: number[], b: number[]): number => Math.hypot(a[0]! - b[0]!, a[1]! - b[1]!, a[2]! - b[2]!);
  const indices: number[] = [];
  for (let a = 0; a < 12; a += 1) {
    for (let b = a + 1; b < 12; b += 1) {
      for (let c = b + 1; c < 12; c += 1) {
        const [pa, pb, pc] = [positions[a]!, positions[b]!, positions[c]!];
        if (Math.abs(distance(pa, pb) - 2) > 1e-9 || Math.abs(distance(pb, pc) - 2) > 1e-9 || Math.abs(distance(pa, pc) - 2) > 1e-9) continue;
        const u = [pb[0]! - pa[0]!, pb[1]! - pa[1]!, pb[2]! - pa[2]!];
        const w = [pc[0]! - pa[0]!, pc[1]! - pa[1]!, pc[2]! - pa[2]!];
        const n = [u[1]! * w[2]! - u[2]! * w[1]!, u[2]! * w[0]! - u[0]! * w[2]!, u[0]! * w[1]! - u[1]! * w[0]!];
        const outward = n[0]! * pa[0]! + n[1]! * pa[1]! + n[2]! * pa[2]! > 0;
        indices.push(...(outward ? [a, b, c] : [a, c, b]));
      }
    }
  }
  return { positions, indices };
}

/** What the table says about vertex v. */
function read(table: Uint32Array, vertices: number, triangles: number, v: number) {
  const layout = meshRingLayout(vertices, triangles);
  const first = table[layout.first + v]!;
  const last = table[layout.first + v + 1]!;
  const valence = table[layout.valence + v]!;
  return {
    triangles: Array.from(table.subarray(layout.triangles + first, layout.triangles + last)),
    neighbours: Array.from(table.subarray(layout.neighbours + 2 * first, layout.neighbours + 2 * first + valence)),
  };
}

/** The oracle: every vertex's edge partners, from the triangles alone. */
function edgePartners(indices: number[], v: number): number[] {
  const partners = new Set<number>();
  for (let t = 0; t < indices.length; t += 3) {
    const corners = indices.slice(t, t + 3);
    if (!corners.includes(v)) continue;
    for (const corner of corners) if (corner !== v) partners.add(corner);
  }
  return [...partners].sort((a, b) => a - b);
}

/** True when (a, b, c) is a triangle of the mesh in its own winding (any rotation). */
function wound(indices: number[], a: number, b: number, c: number): boolean {
  for (let t = 0; t < indices.length; t += 3) {
    const [x, y, z] = indices.slice(t, t + 3) as [number, number, number];
    if ((x === a && y === b && z === c) || (y === a && z === b && x === c) || (z === a && x === b && y === c)) return true;
  }
  return false;
}

const sorted = (values: number[]): number[] => [...values].sort((a, b) => a - b);

describe("a mesh's one-ring (T1930b)", () => {
  it("sizes its table from the vertex and triangle counts alone: 2V + 1 + 9T", () => {
    expect(meshRingWords(12, 20)).toBe(2 * 12 + 1 + 9 * 20);
    expect(meshRingLayout(12, 20)).toEqual({ first: 0, triangles: 13, neighbours: 13 + 60, valence: 13 + 60 + 120, words: 205 });
  });

  it("gives every vertex of a closed icosahedron its five edge partners, in a fan that closes outward", () => {
    const { indices } = icosahedron();
    expect(indices.length).toBe(60);
    const table = buildMeshRing(indices, 12);
    for (let v = 0; v < 12; v += 1) {
      const ring = read(table, 12, 20, v);
      expect(sorted(ring.neighbours), `vertex ${v}`).toEqual(edgePartners(indices, v));
      expect(ring.neighbours.length).toBe(5);
      // Closed: as many triangles as neighbours, and triangle k is (v, n_k, n_k+1) as wound.
      expect(ring.triangles.length).toBe(5);
      for (let k = 0; k < 5; k += 1) {
        const [a, b] = [ring.neighbours[k]!, ring.neighbours[(k + 1) % 5]!];
        expect(wound(indices, v, a, b), `vertex ${v}: (${v}, ${a}, ${b})`).toBe(true);
        const triangle = ring.triangles[k]!;
        expect(sorted(indices.slice(triangle * 3, triangle * 3 + 3))).toEqual(sorted([v, a, b]));
      }
    }
  });

  it("runs a boundary vertex's fan from one boundary edge to the other, one neighbour more than triangles", () => {
    // A 3 × 3 grid of vertices, two counter-clockwise triangles a cell: 0 1 2 / 3 4 5 / 6 7 8.
    const indices: number[] = [];
    for (let j = 0; j < 2; j += 1) {
      for (let i = 0; i < 2; i += 1) {
        const a = j * 3 + i;
        indices.push(a, a + 1, a + 4, a, a + 4, a + 3);
      }
    }
    const table = buildMeshRing(indices, 9);
    // The middle vertex is interior: six triangles, six neighbours, closed.
    const middle = read(table, 9, 8, 4);
    expect(sorted(middle.neighbours)).toEqual([0, 1, 3, 5, 7, 8]);
    expect(middle.triangles.length).toBe(6);
    for (let k = 0; k < 6; k += 1) expect(wound(indices, 4, middle.neighbours[k]!, middle.neighbours[(k + 1) % 6]!)).toBe(true);
    // An edge vertex: open, from the boundary neighbour the winding leaves first.
    const edge = read(table, 9, 8, 1);
    expect(edge.neighbours).toEqual([2, 5, 4, 0]);
    expect(edge.triangles.length).toBe(3);
    for (let k = 0; k < 3; k += 1) expect(wound(indices, 1, edge.neighbours[k]!, edge.neighbours[k + 1]!)).toBe(true);
    // A corner touched by one triangle: its two other corners.
    expect(read(table, 9, 8, 2)).toEqual({ triangles: [2], neighbours: [5, 1] });
  });

  it("lists every fan where separate fans meet at a vertex, and every triangle, so nothing is cut", () => {
    // Two triangles touching at vertex 0 only (a bowtie), then a lone triangle elsewhere.
    const indices = [0, 1, 2, 0, 3, 4, 5, 6, 7];
    const table = buildMeshRing(indices, 8);
    expect(read(table, 8, 3, 0)).toEqual({ triangles: [0, 1], neighbours: [1, 2, 3, 4] });
    // Its valence (4) is past one more than its triangles (3): the width 2 × triangles holds it.
    expect(read(table, 8, 3, 6)).toEqual({ triangles: [2], neighbours: [7, 5] });
  });

  it("refuses a triangle that names a vertex past the count, by number", () => {
    expect(() => buildMeshRing([0, 1, 5], 4)).toThrow("triangle 0 names vertex 5, and the mesh has 4");
  });
});
