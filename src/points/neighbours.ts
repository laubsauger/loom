/**
 * T1946b — THE NEIGHBOUR GRID A POINT KERNEL BUILDS OVER ITS OWN POINTS AND QUERIES, in one place.
 *
 * A Point Kernel that calls `nbrQuery`/`nbrNext` gets, before its first run of each frame, a
 * cell-sorted index of its own points (the build passes, `src/nodes/shaders/neighbours.wgsl.ts`)
 * and the helpers this module writes into its prelude (`src/points/codegen.ts`). Both sides
 * address the same words, so the layout is declared once, here (§V349). Design:
 * `docs/neighbour-grid-design-2026-12-02.md`.
 *
 * THE GRID is a TORUS of G × G × G buckets (G a power of two): the cell (x, y, z) of a point,
 * floor(position / Cell) per axis, lands in bucket (x mod G, y mod G, z mod G). Space is
 * unbounded and nothing is clamped to a box; two cells G apart share a bucket, which costs a
 * query extra candidates and never a missed or a doubled one (Green 2010 wraps the same way).
 *
 * THE INDEX buffer, as 32-bit words:
 *
 *   0      Cell, metres (f32), as the build used it this frame
 *   1      1 / Cell (f32): what a position is multiplied by to find its cell
 *   2      G
 *   3      0 (reserved)
 *   4..    start[b] for b in 0..G³ (G³ + 1 words): bucket b's points are list[start[b] ..
 *          start[b + 1]); start[G³] is how many points are in the grid
 *   then   list: the slots of the indexed points, bucket by bucket, each bucket's slots
 *          ASCENDING (the build's rank pass), so the list is the same bits on every run
 *
 * THE WORK buffer the build alone uses: per slot its bucket (or NONE) and its arrival order in
 * the bucket, the unordered scatter, and one word per scan block.
 */

/** Words before `start`. */
export const NBR_HEADER_WORDS = 4;

export const NBR_WORD = {
  cell: 0,
  inverse: 1,
  grid: 2,
} as const;

/** The bucket counts a grid may have along each axis: powers of two, so `& (G - 1)` wraps. */
export const NBR_GRID_SIZES = [16, 32, 64, 128] as const;
export type NeighbourGridSize = (typeof NBR_GRID_SIZES)[number];
export const NBR_DEFAULT_GRID: NeighbourGridSize = 32;

/** Cells the scan's first pass sums per workgroup (256 threads, two cells each). */
export const NBR_SCAN_BLOCK = 512;

/** A slot left out of the grid (Neighbour Mask 0) has no bucket. */
export const NBR_NONE = 0xffffffff;

/**
 * The clamp on a cell coordinate before it becomes an integer: far beyond any stage and small
 * enough that `lo + G − 1` and `hi − lo` stay inside an i32. A point beyond it lands in the
 * clamped cell; a NaN position lands in whichever cell the device makes of it.
 */
export const NBR_CELL_LIMIT = 2 ** 29;

/** Buckets in a grid of `grid` a side. */
export function nbrBuckets(grid: number): number {
  return grid * grid * grid;
}

/** Word of `start[0]`. */
export const NBR_START = NBR_HEADER_WORDS;

/** Word of `list[0]` in a grid of `grid` a side. */
export function nbrListWord(grid: number): number {
  return NBR_START + nbrBuckets(grid) + 1;
}

/** Words of the index buffer: the header, start, and one list word per slot. */
export function nbrIndexWords(grid: number, capacity: number): number {
  return nbrListWord(grid) + capacity;
}

/** Scan blocks a grid's buckets fill. */
export function nbrScanBlocks(grid: number): number {
  return Math.ceil(nbrBuckets(grid) / NBR_SCAN_BLOCK);
}

/** Words of the work buffer: bucket, arrival and scatter per slot, then one word per scan block. */
export function nbrWorkWords(grid: number, capacity: number): number {
  return 3 * capacity + nbrScanBlocks(grid);
}

/**
 * What a kernel calls, detected by use (§V309): unread, the kernel builds no grid, binds
 * nothing, and its text is the text it always was.
 */
export const NBR_REFERENCE = /\bnbr(?:Query|Next|Count|CellSize)\s*\(/;

/** What the codegen needs: the grid's buckets a side (a literal in the helpers). */
export interface KernelNeighbourRequest {
  readonly grid: number;
}

/**
 * T1980b — NEIGHBOURS OFF: the kernel still calls the helpers, and they walk nothing. No grid
 * is built, bound or sized, so the seven build passes leave the plan (`neighbourQueryWgsl`).
 */
export interface KernelNeighboursOff {
  readonly off: true;
}

/** What a kernel's walk is, the same struct whether the grid is built or off. */
const NBR_QUERY_STRUCT = `struct NbrQuery {
  /* The point nbrNext stepped to: a slot of this kernel's points (pointAt(q.slot)). */
  slot: u32,
  at: u32,
  end: u32,
  x: i32,
  y: i32,
  z: i32,
  lo: vec3i,
  hi: vec3i,
};
`;

/**
 * The cell of a position: one WGSL text, written into the build's count pass and into the
 * kernel's query, so the two cannot disagree about a point on a cell's boundary. A
 * multiplication by the inverse (correctly rounded), never a division (2.5 ulp in WGSL).
 */
export function nbrCellOfWgsl(name: string): string {
  return `fn ${name}(p: vec3f, inverse: f32) -> vec3i {
  return vec3i(floor(clamp(p * inverse, vec3f(-${NBR_CELL_LIMIT}.0), vec3f(${NBR_CELL_LIMIT}.0))));
}
`;
}

/**
 * The helpers, over the binding `nbrGrid`.
 *
 * `nbrQuery(p, r)` starts a walk over every point whose cell (as the grid was built, at the
 * start of this frame) lies in the box of cells round [p − r, p + r]; `nbrNext(&q)` steps it,
 * putting the next point's slot in `q.slot`, and returns false at the end. That is a SUPERSET
 * of the points within r of p: the kernel tests the distance itself (it may want a radius per
 * pair). Each point comes once. Inside a bucket slots ascend; buckets go x, then y, then z.
 *
 * A row of the box is one or two runs of the list (two where it crosses the torus's seam), so
 * a 3 × 3 × 3 box reads 9 to 18 pairs of `start` words, not 27. A box wider than the grid is
 * cut to one turn of it, so no bucket is walked twice.
 *
 * The box is grown by (r + Cell) / 4096 each side: a point the kernel finds within r (its own
 * f32 distance, rounded) is never in a cell one past the box's edge.
 *
 * T1980b: with Neighbours Off the same four helpers read no binding: every walk is empty,
 * `nbrCount()` is 0 and `nbrCellSize()` 0, so a kernel whose search is a mode compiles either way.
 */
export function neighbourQueryWgsl(request: KernelNeighbourRequest | KernelNeighboursOff): string {
  if ("off" in request) {
    return `/* T1980b: Neighbours is Off on this node: no neighbour grid is built, and every walk is empty. */
${NBR_QUERY_STRUCT}
fn nbrQuery(p: vec3f, radius: f32) -> NbrQuery {
  return NbrQuery(0u, 0u, 0u, 0, 0, 0, vec3i(0), vec3i(0));
}

fn nbrNext(q: ptr<function, NbrQuery>) -> bool { return false; }

fn nbrCount() -> u32 { return 0u; }

fn nbrCellSize() -> f32 { return 0.0; }
`;
  }
  const g = request.grid;
  const start = NBR_START;
  const list = nbrListWord(g);
  return `/* T1946b: a walk over this kernel's own points near p, through the neighbour grid built over
   them at the start of this frame (Neighbour Cell, Neighbour Grid). */
${NBR_QUERY_STRUCT}
${nbrCellOfWgsl("nbrCellOf_")}
/* Every point whose cell lies in the box of cells round [p - radius, p + radius], each once:
   test the distance yourself. */
fn nbrQuery(p: vec3f, radius: f32) -> NbrQuery {
  let h = bitcast<f32>(nbrGrid[${NBR_WORD.cell}u]);
  let inverse = bitcast<f32>(nbrGrid[${NBR_WORD.inverse}u]);
  let r = max(radius, 0.0);
  let reach = r + (r + h) * (1.0 / 4096.0);
  let lo = nbrCellOf_(p - vec3f(reach), inverse);
  let hi = nbrCellOf_(p + vec3f(reach), inverse);
  /* A NaN position or radius can order the corners backwards: the walk is then empty. */
  let z = select(lo.z, hi.z + 1, any(hi < lo));
  return NbrQuery(0u, 0u, 0u, lo.x, lo.y, z, lo, select(hi, lo + vec3i(${g - 1}), hi - lo >= vec3i(${g})));
}

/* The next point of the walk into q.slot; false when there is none. */
fn nbrNext(q: ptr<function, NbrQuery>) -> bool {
  loop {
    if ((*q).at < (*q).end) {
      (*q).slot = nbrGrid[${list}u + (*q).at];
      (*q).at += 1u;
      return true;
    }
    if ((*q).x > (*q).hi.x) {
      (*q).x = (*q).lo.x;
      (*q).y += 1;
      if ((*q).y > (*q).hi.y) {
        (*q).y = (*q).lo.y;
        (*q).z += 1;
      }
    }
    if ((*q).z > (*q).hi.z) {
      return false;
    }
    let a = (*q).x & ${g - 1};
    let b = min(${g - 1}, a + ((*q).hi.x - (*q).x));
    (*q).x += b - a + 1;
    let row = (((*q).z & ${g - 1}) * ${g} + ((*q).y & ${g - 1})) * ${g};
    (*q).at = nbrGrid[${start}u + u32(row + a)];
    (*q).end = nbrGrid[${start}u + u32(row + b) + 1u];
  }
}

/* How many of this kernel's points are in the grid this frame (Neighbour Mask leaves some out). */
fn nbrCount() -> u32 { return nbrGrid[${start + nbrBuckets(g)}u]; }

/* The cell the grid was built with this frame, in metres. */
fn nbrCellSize() -> f32 { return bitcast<f32>(nbrGrid[${NBR_WORD.cell}u]); }
`;
}
