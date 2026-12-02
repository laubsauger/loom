/**
 * T1930b — A MESH'S ONE-RING: for every vertex, the triangles round it and the vertices it
 * shares an edge with, both in FAN ORDER, built once per topology on the CPU from the
 * triangle list. Design and the Houdini / TouchDesigner / Notch comparison:
 * `docs/mesh-one-ring-design-2026-12-02.md`.
 *
 * Who builds it: the code that already holds a mesh's triangles on the CPU (Mesh File In's
 * loader, through `PreparedMesh.ring`; Body Mesh In's client, as its adjacency feed). Who reads
 * it: a Point Kernel over the mesh (`ringAt`, `ringTriangle`) and a Geometry that recomputes the
 * mesh's normals. Each reader owns its copy, fed from the source the `mesh:` claim names, so a
 * mesh nobody rings costs no GPU memory (`points/topology.ts`, `MeshTopology.ring`).
 *
 * ## Layout (u32 words; V vertices, T triangles; every size from V and T alone)
 *
 * | Words | At | Holds |
 * | --- | --- | --- |
 * | V + 1 | `first` (0) | where vertex v's triangles start in TRIANGLES; `first[V]` is 3T |
 * | 3T | `triangles` (V + 1) | the triangles round each vertex, by number, in fan order |
 * | 6T | `neighbours` (V + 1 + 3T) | vertex v's neighbours from `2 × first[v]`, in fan order |
 * | V | `valence` (V + 1 + 9T) | how many neighbours each vertex has |
 *
 * The first two sections are exactly Body Mesh In's old vertex-to-triangle table, so a pass
 * that sums a vertex's triangles reads this table unchanged. A vertex has at most two
 * neighbours per triangle round it (the triangle's other two corners), so `2 × first[v]` is
 * room for every neighbour any vertex can have: nothing is ever cut, and no width is a guess.
 *
 * ## Fan order
 *
 * Each triangle round v is turned to start at v: (v, a, b) in the triangle's own winding. The
 * next triangle of the fan is the one that starts (v, b, …): consistently wound neighbours cross
 * their shared edge in opposite directions. Counter-clockwise triangles seen from outside give a
 * counter-clockwise fan. Neighbour k is the `a` of fan triangle k, and an OPEN fan (v on a
 * boundary) ends with its last triangle's `b`, so:
 *
 *  - an interior vertex of a closed, consistently wound surface has as many neighbours as
 *    triangles, and fan triangle k is (v, neighbour k, neighbour (k + 1) mod n);
 *  - a boundary vertex has one neighbour more than triangles, the fan starting and ending on
 *    the boundary, and fan triangle k is (v, neighbour k, neighbour k + 1);
 *  - a vertex where two or more fans meet (not a manifold there) lists its fans one after
 *    another, open ones first, a neighbour two fans share once. Only there does "fan triangle
 *    k is (v, neighbour k, neighbour k + 1)" not hold; the triangles themselves are still all
 *    there and still wound as the file winds them.
 *
 * Every choice is deterministic: open fans start where no triangle precedes them, the rest at
 * their lowest triangle number, and a tie (an edge more than two triangles share) takes the
 * lower triangle number.
 */

export interface MeshRingLayout {
  /** Word where `first[0]` is. */
  readonly first: number;
  /** Word where the fan-ordered triangle numbers begin. */
  readonly triangles: number;
  /** Word where the neighbour slots begin; vertex v's start `2 × first[v]` after it. */
  readonly neighbours: number;
  /** Word where the valences begin. */
  readonly valence: number;
  /** Words in all. */
  readonly words: number;
}

export function meshRingLayout(vertices: number, triangles: number): MeshRingLayout {
  const fan = vertices + 1;
  const neighbours = fan + 3 * triangles;
  const valence = neighbours + 6 * triangles;
  return { first: 0, triangles: fan, neighbours, valence, words: valence + vertices };
}

/** Words in a ring table for V vertices and T triangles: 2V + 1 + 9T. */
export function meshRingWords(vertices: number, triangles: number): number {
  return meshRingLayout(vertices, triangles).words;
}

/**
 * The ring table of the triangle list `indices` (three vertex numbers per triangle) over
 * `vertices` vertices. Refuses a vertex number past the count by name, as the triangles would
 * draw it.
 */
export function buildMeshRing(indices: ArrayLike<number>, vertices: number): Uint32Array {
  const triangleCount = Math.floor(indices.length / 3);
  const layout = meshRingLayout(vertices, triangleCount);
  const table = new Uint32Array(layout.words);
  const corners = triangleCount * 3;
  /* Vertex-to-corner CSR: how many corners each vertex has, then where its run starts. */
  for (let corner = 0; corner < corners; corner += 1) {
    const vertex = indices[corner] as number;
    if (!(vertex < vertices)) {
      throw new Error(`triangle ${Math.floor(corner / 3)} names vertex ${vertex}, and the mesh has ${vertices}`);
    }
    table[vertex + 1] = (table[vertex + 1] as number) + 1;
  }
  for (let vertex = 0; vertex < vertices; vertex += 1) {
    table[vertex + 1] = (table[vertex + 1] as number) + (table[vertex] as number);
  }
  /* Each vertex's corners in triangle order: the corner, so a triangle naming v twice turns
     from each of its two corners. */
  const cornerOf = new Uint32Array(corners);
  const cursor = table.slice(0, vertices);
  for (let corner = 0; corner < corners; corner += 1) {
    const vertex = indices[corner] as number;
    cornerOf[cursor[vertex] as number] = corner;
    cursor[vertex] = (cursor[vertex] as number) + 1;
  }

  const forward: number[] = [];
  const backward: number[] = [];
  const triangleOf: number[] = [];
  const visited: boolean[] = [];
  const order: number[] = [];
  const ring: number[] = [];
  for (let vertex = 0; vertex < vertices; vertex += 1) {
    const start = table[vertex] as number;
    const count = (table[vertex + 1] as number) - start;
    forward.length = backward.length = triangleOf.length = visited.length = order.length = ring.length = 0;
    for (let entry = 0; entry < count; entry += 1) {
      const corner = cornerOf[start + entry] as number;
      const triangle = Math.floor(corner / 3);
      const at = corner - triangle * 3;
      triangleOf.push(triangle);
      forward.push(indices[triangle * 3 + ((at + 1) % 3)] as number);
      backward.push(indices[triangle * 3 + ((at + 2) % 3)] as number);
      visited.push(false);
    }
    const add = (neighbour: number): void => {
      if (neighbour !== vertex && !ring.includes(neighbour)) ring.push(neighbour);
    };
    const walk = (first: number): void => {
      let entry = first;
      for (;;) {
        visited[entry] = true;
        order.push(entry);
        add(forward[entry] as number);
        const next = backward[entry] as number;
        let following = -1;
        for (let other = 0; other < count; other += 1) {
          if (!visited[other] && forward[other] === next) {
            following = other;
            break;
          }
        }
        if (following < 0) {
          add(next); // an open fan's last edge; a closed fan's is its first, already listed
          return;
        }
        entry = following;
      }
    };
    /* Open fans first: a triangle whose leading edge (v, a) no other triangle ends on. */
    for (let entry = 0; entry < count; entry += 1) {
      if (visited[entry]) continue;
      let preceded = false;
      for (let other = 0; other < count; other += 1) {
        if (other !== entry && backward[other] === forward[entry]) {
          preceded = true;
          break;
        }
      }
      if (!preceded) walk(entry);
    }
    for (let entry = 0; entry < count; entry += 1) {
      if (!visited[entry]) walk(entry);
    }
    for (let k = 0; k < order.length; k += 1) {
      table[layout.triangles + start + k] = triangleOf[order[k] as number] as number;
    }
    for (let k = 0; k < ring.length; k += 1) {
      table[layout.neighbours + 2 * start + k] = ring[k] as number;
    }
    table[layout.valence + vertex] = ring.length;
  }
  return table;
}
