/**
 * T1928b — THE SURFACE LOBES' OWN ARITHMETIC: the sheen lobe and its albedo table, spelled
 * once for the GPU (the WGSL below, which `sceneSurfaceModule` places) and once for the CPU
 * (the functions the tests compare pixels with). `docs/surface-lobes-design-2026-12-01.md`.
 *
 * SHEEN (D2). `f = sheenColor · D · V`, per unit light `f · N·L`, GGX's convention:
 *  - D, the Charlie distribution: (2 + 1/α) sin(θh)^(1/α) / 2π, α = roughness². Normalised:
 *    ∫ D cos θh dω = 1.
 *  - V, the Charlie visibility of Estevez and Kulla ("Production Friendly Microfacet Sheen
 *    BRDF", 2017), the form KHR_materials_sheen gives: 1 / ((1 + Λ(N·V) + Λ(N·L)) 4 N·V N·L),
 *    with their fitted Λ. Not the Ashikhmin/Neubelt V (three.js, Filament): its albedo is
 *    unbounded at grazing (3.9 at μ = 0.02 for roughness 0.05, 1.2 at roughness 0.3).
 *
 * ENERGY. `SHEEN_ALBEDO` is E(μ, r) = ∫ f N·L dω over the hemisphere of lights, white sheen,
 * on 17 columns of √μ (0, 1/16 … 1; μ floored at 1e-4) and 15 rows of roughness (0.125,
 * 0.1875 … 1), integrated on a 256 × 256 grid of cos θ and φ (converged to 1e-4; the test
 * integrates it again). A fragment reads it once, from its view: the lobe is divided by
 * max(1, E) (Charlie's albedo passes 1 at grazing for low roughness: fibres are not a
 * heightfield) and everything under the sheen is multiplied by 1 − max3(sheenColor)·min(E, 1).
 * Bilinear in this table is within 0.02 of the integral, and a roughness under 0.125 is held
 * at 0.125: below it the lobe at grazing is narrower than a table this size can hold to that.
 */

/** The table's shape: columns of √μ, rows of roughness. */
export const SHEEN_ALBEDO_COLUMNS = 17;
export const SHEEN_ALBEDO_ROWS = 15;
/** The roughness of the first row, and of every sheen below it. */
export const SHEEN_ROUGHNESS_FLOOR = 0.125;
/** Rows a unit of roughness: (1 − 0.125) / 14. */
const ROWS_PER_ROUGHNESS = (SHEEN_ALBEDO_ROWS - 1) / (1 - SHEEN_ROUGHNESS_FLOOR);

// prettier-ignore
export const SHEEN_ALBEDO: readonly number[] = [
  1.5453, 1.7427, 1.5007, 1.1607, 0.8385, 0.5686, 0.3596, 0.2094, 0.1102, 0.0510, 0.0201, 0.0064, 0.0015, 0.0002, 0.0000, 0.0000, 0.0000,
  1.0823, 1.2551, 1.1411, 0.9489, 0.7516, 0.5722, 0.4183, 0.2921, 0.1931, 0.1193, 0.0677, 0.0344, 0.0151, 0.0054, 0.0014, 0.0002, 0.0000,
  0.8678, 1.0238, 0.9591, 0.8289, 0.6888, 0.5561, 0.4366, 0.3325, 0.2442, 0.1717, 0.1143, 0.0709, 0.0402, 0.0201, 0.0082, 0.0022, 0.0001,
  0.7545, 0.9012, 0.8609, 0.7624, 0.6526, 0.5460, 0.4474, 0.3587, 0.2801, 0.2119, 0.1541, 0.1066, 0.0692, 0.0414, 0.0216, 0.0086, 0.0014,
  0.6934, 0.8360, 0.8097, 0.7291, 0.6367, 0.5456, 0.4601, 0.3814, 0.3100, 0.2460, 0.1893, 0.1401, 0.0989, 0.0659, 0.0397, 0.0198, 0.0057,
  0.6636, 0.8056, 0.7883, 0.7182, 0.6362, 0.5544, 0.4770, 0.4049, 0.3383, 0.2773, 0.2218, 0.1719, 0.1284, 0.0919, 0.0611, 0.0352, 0.0142,
  0.6549, 0.7983, 0.7871, 0.7233, 0.6473, 0.5711, 0.4984, 0.4303, 0.3669, 0.3078, 0.2531, 0.2027, 0.1576, 0.1186, 0.0843, 0.0538, 0.0270,
  0.6612, 0.8072, 0.8002, 0.7400, 0.6671, 0.5938, 0.5238, 0.4579, 0.3961, 0.3380, 0.2836, 0.2327, 0.1862, 0.1454, 0.1085, 0.0745, 0.0432,
  0.6783, 0.8274, 0.8232, 0.7645, 0.6928, 0.6207, 0.5518, 0.4868, 0.4256, 0.3679, 0.3132, 0.2616, 0.2139, 0.1716, 0.1328, 0.0962, 0.0616,
  0.7029, 0.8545, 0.8520, 0.7935, 0.7218, 0.6496, 0.5807, 0.5158, 0.4546, 0.3966, 0.3415, 0.2890, 0.2403, 0.1967, 0.1564, 0.1180, 0.0812,
  0.7311, 0.8844, 0.8827, 0.8234, 0.7508, 0.6779, 0.6085, 0.5432, 0.4816, 0.4231, 0.3674, 0.3142, 0.2645, 0.2200, 0.1786, 0.1390, 0.1009,
  0.7585, 0.9122, 0.9106, 0.8503, 0.7766, 0.7029, 0.6328, 0.5670, 0.5050, 0.4461, 0.3899, 0.3361, 0.2859, 0.2408, 0.1987, 0.1585, 0.1196,
  0.7799, 0.9327, 0.9310, 0.8699, 0.7955, 0.7212, 0.6509, 0.5850, 0.5229, 0.4640, 0.4078, 0.3539, 0.3034, 0.2582, 0.2161, 0.1757, 0.1368,
  0.7894, 0.9402, 0.9385, 0.8775, 0.8034, 0.7296, 0.6599, 0.5947, 0.5333, 0.4752, 0.4195, 0.3662, 0.3163, 0.2716, 0.2300, 0.1901, 0.1517,
  0.7812, 0.9292, 0.9280, 0.8686, 0.7964, 0.7247, 0.6570, 0.5937, 0.5342, 0.4778, 0.4239, 0.3721, 0.3236, 0.2802, 0.2398, 0.2011, 0.1638,
];

/* ---------------------------------------------------------------- the CPU spelling */

const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

/** Charlie D at α, for the cosine between the normal and the half vector. */
export function sheenCharlie(alpha: number, noh: number): number {
  const inverse = 1 / alpha;
  return ((2 + inverse) * Math.pow(Math.max(1 - noh * noh, 0), 0.5 * inverse)) / (2 * Math.PI);
}

/** Estevez and Kulla's fitted exponent L(x) (the fit KHR_materials_sheen gives). */
function sheenL(x: number, alpha: number): number {
  const t = (1 - alpha) * (1 - alpha);
  const a = lerp(21.5473, 25.3245, t);
  const b = lerp(3.82987, 3.32435, t);
  const c = lerp(0.19823, 0.16801, t);
  const d = lerp(-1.9776, -1.27393, t);
  const e = lerp(-4.32054, -4.85967, t);
  return a / (1 + b * Math.pow(x, c)) + d * x + e;
}

/**
 * Λ of the Charlie visibility, for a direction at `cosine` to the normal. B328: a cosine a
 * rounding past 1 (a dot of two unit vectors that nearly agree) reads as 1: pow of the negative
 * 1 − cosine is NaN, and one such sample put a NaN pixel in the picture.
 */
export function sheenLambda(cosine: number, alpha: number): number {
  return cosine < 0.5 ? Math.exp(sheenL(cosine, alpha)) : Math.exp(2 * sheenL(0.5, alpha) - sheenL(Math.max(1 - cosine, 0), alpha));
}

/** D · V · N·L for a white sheen of `roughness` (held to the floor, as the shader holds it): what one light of intensity 1 adds. */
export function sheenLobe(nol: number, nov: number, noh: number, roughness: number): number {
  const r = Math.min(1, Math.max(SHEEN_ROUGHNESS_FLOOR, roughness));
  const alpha = r * r;
  return sheenCharlie(alpha, noh) / ((1 + sheenLambda(nov, alpha) + sheenLambda(nol, alpha)) * 4 * nov);
}

/** E(μ, r): the lobe integrated over the hemisphere of lights by an n × n grid of cos θ and φ. */
export function sheenAlbedoIntegral(mu: number, roughness: number, n = 128): number {
  const view = [Math.sqrt(Math.max(0, 1 - mu * mu)), 0, mu] as const;
  let sum = 0;
  for (let i = 0; i < n; i += 1) {
    const cosTheta = (i + 0.5) / n;
    const sinTheta = Math.sqrt(1 - cosTheta * cosTheta);
    for (let j = 0; j < n; j += 1) {
      const phi = (2 * Math.PI * (j + 0.5)) / n;
      const half = [sinTheta * Math.cos(phi) + view[0], sinTheta * Math.sin(phi) + view[1], cosTheta + view[2]];
      const noh = half[2]! / Math.hypot(half[0]!, half[1]!, half[2]!);
      sum += sheenLobe(cosTheta, mu, noh, roughness);
    }
  }
  return (sum * 2 * Math.PI) / (n * n);
}

/** The table read as the shader reads it: bilinear in (√μ, roughness). */
export function sheenAlbedoAt(nov: number, roughness: number): number {
  const x = Math.sqrt(Math.min(1, Math.max(0, nov))) * (SHEEN_ALBEDO_COLUMNS - 1);
  const y = (Math.min(1, Math.max(SHEEN_ROUGHNESS_FLOOR, roughness)) - SHEEN_ROUGHNESS_FLOOR) * ROWS_PER_ROUGHNESS;
  const i = Math.min(Math.floor(x), SHEEN_ALBEDO_COLUMNS - 2);
  const j = Math.min(Math.floor(y), SHEEN_ALBEDO_ROWS - 2);
  const at = (row: number, column: number): number => SHEEN_ALBEDO[row * SHEEN_ALBEDO_COLUMNS + column] ?? 0;
  const a = lerp(at(j, i), at(j, i + 1), x - i);
  const b = lerp(at(j + 1, i), at(j + 1, i + 1), x - i);
  return lerp(a, b, y - j);
}

/* ---------------------------------------------------------------- the GPU spelling */

/**
 * The module-scope functions a lit draw with Sheen declares: the table (a `const`, never a
 * `var<private>`, which Metal copies into every invocation), its bilinear read, D and Λ.
 */
export const SHEEN_FUNCTIONS_WGSL = `/* T1928b: the sheen's directional albedo E(sqrt(mu), roughness), 17 x 15, from surface-lobes.wgsl.ts. */
const SHEEN_ALBEDO = array<f32, ${SHEEN_ALBEDO.length}>(${SHEEN_ALBEDO.map((value) => value.toFixed(4)).join(", ")});

fn sheenAlbedo(nov: f32, roughness: f32) -> f32 {
  let x = sqrt(clamp(nov, 0.0, 1.0)) * ${SHEEN_ALBEDO_COLUMNS - 1}.0;
  let y = (clamp(roughness, ${SHEEN_ROUGHNESS_FLOOR}, 1.0) - ${SHEEN_ROUGHNESS_FLOOR}) * ${ROWS_PER_ROUGHNESS.toFixed(1)};
  let i = min(u32(x), ${SHEEN_ALBEDO_COLUMNS - 2}u);
  let j = min(u32(y), ${SHEEN_ALBEDO_ROWS - 2}u);
  let tx = x - f32(i);
  let a = mix(SHEEN_ALBEDO[j * ${SHEEN_ALBEDO_COLUMNS}u + i], SHEEN_ALBEDO[j * ${SHEEN_ALBEDO_COLUMNS}u + i + 1u], tx);
  let b = mix(SHEEN_ALBEDO[(j + 1u) * ${SHEEN_ALBEDO_COLUMNS}u + i], SHEEN_ALBEDO[(j + 1u) * ${SHEEN_ALBEDO_COLUMNS}u + i + 1u], tx);
  return mix(a, b, y - f32(j));
}

/* T1928b: the Charlie distribution, normalised. */
fn sheenCharlie(alpha: f32, noh: f32) -> f32 {
  let inverse = 1.0 / alpha;
  return (2.0 + inverse) * pow(max(1.0 - noh * noh, 0.0), 0.5 * inverse) / 6.28318531;
}

/* T1928b: Estevez and Kulla's fitted exponent, and the visibility's Lambda from it. */
fn sheenL(x: f32, alpha: f32) -> f32 {
  let t = (1.0 - alpha) * (1.0 - alpha);
  let a = mix(21.5473, 25.3245, t);
  let b = mix(3.82987, 3.32435, t);
  let c = mix(0.19823, 0.16801, t);
  let d = mix(-1.9776, -1.27393, t);
  let e = mix(-4.32054, -4.85967, t);
  return a / (1.0 + b * pow(x, c)) + d * x + e;
}

/* B328: a cosine a rounding past 1 reads as 1; pow of the negative 1 - cosine is NaN. */
fn sheenLambda(cosine: f32, alpha: f32) -> f32 {
  if (cosine < 0.5) { return exp(sheenL(cosine, alpha)); }
  return exp(2.0 * sheenL(0.5, alpha) - sheenL(max(1.0 - cosine, 0.0), alpha));
}
`;
