// Motion Step Applier — main thread
// -----------------------------------------------------------------------------
// Converts smooth keyframe animation on the selected nodes into a "stepped"
// (low-frame-rate) look. It samples the *eased* trajectory of each track at a
// fixed time interval and rewrites the track as a series of HOLD keyframes, so
// the value snaps from step to step instead of gliding.
//
// Because we read each keyframe's existing easing before sampling:
//   - a LINEAR track produces equal value jumps per step;
//   - an EASE_OUT track keeps the steps equally spaced in time, but the value
//     jumps a lot at the start and less at the end (and vice-versa for EASE_IN).
//
// The result is fully discrete: every keyframe after the first is set to HOLD.
//
// Figma Motion API used:
//   node.manualKeyframeTracks                   -> read tracks (readonly)
//   node.applyManualKeyframeTrack(field, track) -> write a track back
// Types (KeyframeValue, ManualKeyframe, MotionEasing, KeyframePropertyFieldName,
// …) come from @figma/plugin-typings.

// ---------------------------------------------------------------------------
// Message contract with the UI
// ---------------------------------------------------------------------------

// UI track "groups"; each expands to one or more real property field names.
type TrackGroup = 'All' | 'TRANSLATION' | 'ROTATION' | 'OPACITY' | 'SCALE';

interface ApplyOptions {
  stepPercent: number; // step interval as a % of each track's duration (1–100)
  tracks: TrackGroup[]; // groups to affect, or ['All']
}

type UIMessage = { type: 'apply'; options: ApplyOptions } | { type: 'cancel' };

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const TIME_TOLERANCE = 0.01; // seconds; matching + duplicate-insert tolerance
const VALUE_EPSILON = 1e-6; // "no motion" threshold for numeric values

const TRACK_GROUPS: { [K in Exclude<TrackGroup, 'All'>]: KeyframePropertyFieldName[] } = {
  TRANSLATION: ['TRANSLATION_XY', 'TRANSLATION_X', 'TRANSLATION_Y'],
  ROTATION: ['ROTATION'],
  OPACITY: ['OPACITY'],
  SCALE: ['SCALE_XY', 'SCALE_X', 'SCALE_Y'],
};

const NON_PROPERTY_KEYS = ['fills', 'strokes', 'effects'];

const HOLD_EASING: MotionEasing = { type: 'HOLD' };

// Control points for Figma's named easings, as cubic-bezier (x1,y1,x2,y2).
const NAMED_BEZIER: { [type: string]: [number, number, number, number] } = {
  EASE_IN: [0.42, 0, 1, 1],
  EASE_OUT: [0, 0, 0.58, 1],
  EASE_IN_AND_OUT: [0.42, 0, 0.58, 1],
  EASE_IN_BACK: [0.36, 0, 0.66, -0.56],
  EASE_OUT_BACK: [0.34, 1.56, 0.64, 1],
  EASE_IN_AND_OUT_BACK: [0.68, -0.6, 0.32, 1.6],
};

// ---------------------------------------------------------------------------
// Value helpers — only FLOAT and VECTOR are interpolated; other value kinds
// (COLOR, TEXT_DATA, BOOL, …) are sample-and-held as-is.
// ---------------------------------------------------------------------------

function lerp(a: number, b: number, f: number): number {
  return a + (b - a) * f;
}

function isInterpolatable(v: KeyframeValue): boolean {
  return v.type === 'FLOAT' || v.type === 'VECTOR';
}

function cloneValue(v: KeyframeValue): KeyframeValue {
  if (v.type === 'FLOAT') return { type: 'FLOAT', value: v.value };
  if (v.type === 'VECTOR') return { type: 'VECTOR', value: { x: v.value.x, y: v.value.y } };
  return JSON.parse(JSON.stringify(v)) as KeyframeValue;
}

function interpValue(a: KeyframeValue, b: KeyframeValue, f: number): KeyframeValue {
  if (a.type === 'FLOAT' && b.type === 'FLOAT') {
    return { type: 'FLOAT', value: lerp(a.value, b.value, f) };
  }
  if (a.type === 'VECTOR' && b.type === 'VECTOR') {
    return {
      type: 'VECTOR',
      value: { x: lerp(a.value.x, b.value.x, f), y: lerp(a.value.y, b.value.y, f) },
    };
  }
  return cloneValue(a); // mixed / non-numeric: hold the earlier value
}

function valuesEqual(a: KeyframeValue, b: KeyframeValue): boolean {
  if (a.type !== b.type) return false;
  if (a.type === 'FLOAT' && b.type === 'FLOAT') return Math.abs(a.value - b.value) < VALUE_EPSILON;
  if (a.type === 'VECTOR' && b.type === 'VECTOR') {
    return (
      Math.abs(a.value.x - b.value.x) < VALUE_EPSILON &&
      Math.abs(a.value.y - b.value.y) < VALUE_EPSILON
    );
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

// ---------------------------------------------------------------------------
// Easing evaluation. A keyframe's easing governs the interpolation INTO it
// (from the previous keyframe). Given a normalized time u in [0,1] across a
// segment, easedFraction returns the eased progress (which the value follows).
// ---------------------------------------------------------------------------

function easingTypeOf(e: MotionEasing | VariableAlias): string | undefined {
  return (e as { type?: string }).type;
}

// Cubic-bezier timing function: returns u -> eased Y, solving X(t)=u first.
function makeCubicBezier(
  x1: number,
  y1: number,
  x2: number,
  y2: number
): (u: number) => number {
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;

  const sampleX = (t: number) => ((ax * t + bx) * t + cx) * t;
  const sampleY = (t: number) => ((ay * t + by) * t + cy) * t;
  const dX = (t: number) => (3 * ax * t + 2 * bx) * t + cx;

  function solveX(x: number): number {
    let t = x;
    for (let i = 0; i < 8; i++) {
      const err = sampleX(t) - x;
      if (Math.abs(err) < 1e-6) return t;
      const d = dX(t);
      if (Math.abs(d) < 1e-6) break;
      t -= err / d;
    }
    let lo = 0;
    let hi = 1;
    let tt = x;
    for (let i = 0; i < 24; i++) {
      const err = sampleX(tt) - x;
      if (Math.abs(err) < 1e-6) break;
      if (err > 0) hi = tt;
      else lo = tt;
      tt = (lo + hi) / 2;
    }
    return tt;
  }

  return (u: number) => sampleY(solveX(u));
}

function easedFraction(easing: MotionEasing | VariableAlias, u: number): number {
  if (u <= 0) return 0;
  if (u >= 1) return 1;
  const type = easingTypeOf(easing);

  // HOLD holds the previous value until the keyframe time, then snaps.
  if (type === 'HOLD') return 0;
  if (type === 'LINEAR' || type === undefined) return u;

  if (type === 'CUSTOM_CUBIC_BEZIER') {
    const b = (easing as MotionEasing).easingFunctionCubicBezier;
    if (b) return makeCubicBezier(b.x1, b.y1, b.x2, b.y2)(u);
    return u;
  }

  const cp = NAMED_BEZIER[type];
  if (cp) return makeCubicBezier(cp[0], cp[1], cp[2], cp[3])(u);

  // Springs / variable-bound easing: no bezier available — approximate linear.
  return u;
}

// ---------------------------------------------------------------------------
// Working keyframe (the API's ManualKeyframe is readonly).
// ---------------------------------------------------------------------------

interface WorkingKeyframe {
  id?: string;
  timelinePosition: number;
  value: KeyframeValue;
  easing: MotionEasing | VariableAlias;
}

function toWorking(kf: ManualKeyframe): WorkingKeyframe {
  return {
    id: kf.id,
    timelinePosition: kf.timelinePosition,
    value: cloneValue(kf.value),
    easing: kf.easing,
  };
}

function toInput(kf: WorkingKeyframe): ManualKeyframeInput {
  const base = { timelinePosition: kf.timelinePosition, value: kf.value, easing: kf.easing };
  return kf.id ? { ...base, id: kf.id } : base;
}

// Sample the eased value of the (sorted) track at time t.
function sampleEased(sorted: WorkingKeyframe[], t: number): KeyframeValue {
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  if (t <= first.timelinePosition) return cloneValue(first.value);
  if (t >= last.timelinePosition) return cloneValue(last.value);

  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (t >= a.timelinePosition && t <= b.timelinePosition) {
      const span = b.timelinePosition - a.timelinePosition;
      const u = span <= 0 ? 0 : (t - a.timelinePosition) / span;
      // `b.easing` drives the interpolation from a -> b.
      return interpValue(a.value, b.value, easedFraction(b.easing, u));
    }
  }
  return cloneValue(last.value);
}

function hasKeyframeNear(sorted: WorkingKeyframe[], t: number): boolean {
  return sorted.some((k) => Math.abs(k.timelinePosition - t) <= TIME_TOLERANCE);
}

// ---------------------------------------------------------------------------
// Core: step one track's keyframes across their whole range.
// ---------------------------------------------------------------------------

function stepKeyframes(
  keyframes: ReadonlyArray<ManualKeyframe>,
  stepFraction: number
): { keyframes: WorkingKeyframe[]; inserted: number } | null {
  if (keyframes.length < 2) return null;

  const sorted = keyframes.map(toWorking).sort((a, b) => a.timelinePosition - b.timelinePosition);
  if (!isInterpolatable(sorted[0].value)) return null;

  const t0 = sorted[0].timelinePosition;
  const tEnd = sorted[sorted.length - 1].timelinePosition;
  const duration = tEnd - t0;
  if (duration <= TIME_TOLERANCE) return null;

  // Skip tracks with no motion.
  if (!sorted.some((k) => !valuesEqual(k.value, sorted[0].value))) return null;

  const interval = stepFraction * duration;
  if (interval <= 0) return null;

  // Sample the eased curve at each grid time BEFORE we flatten easings to HOLD.
  const newKfs: WorkingKeyframe[] = [];
  for (let n = 1; ; n++) {
    const t = t0 + n * interval;
    if (t >= tEnd - TIME_TOLERANCE) break; // strictly before the endpoint
    if (hasKeyframeNear(sorted, t)) continue; // duplicate-time prevention
    newKfs.push({ timelinePosition: t, value: sampleEased(sorted, t), easing: HOLD_EASING });
  }

  const merged = sorted.concat(newKfs).sort((a, b) => a.timelinePosition - b.timelinePosition);

  // Make the whole range discrete: every keyframe after the first snaps (HOLD).
  // The first keyframe's easing (interpolation into the animation) is preserved.
  let easingChanged = false;
  for (let i = 1; i < merged.length; i++) {
    if (easingTypeOf(merged[i].easing) !== 'HOLD') {
      merged[i].easing = HOLD_EASING;
      easingChanged = true;
    }
  }

  if (newKfs.length === 0 && !easingChanged) return null;
  return { keyframes: merged, inserted: newKfs.length };
}

// ---------------------------------------------------------------------------
// Node processing
// ---------------------------------------------------------------------------

type MotionCapableNode = SceneNode & {
  manualKeyframeTracks: ManualKeyframeTracks;
  applyManualKeyframeTrack: (field: KeyframeField, track: ManualKeyframeTrackInput) => void;
};

function isMotionCapable(node: SceneNode): node is MotionCapableNode {
  const n = node as Partial<MotionCapableNode>;
  return (
    typeof n.applyManualKeyframeTrack === 'function' &&
    typeof n.manualKeyframeTracks === 'object' &&
    n.manualKeyframeTracks !== null
  );
}

function propertyFieldsOf(tracks: ManualKeyframeTracks): KeyframePropertyFieldName[] {
  return Object.keys(tracks).filter(
    (k) => NON_PROPERTY_KEYS.indexOf(k) === -1
  ) as KeyframePropertyFieldName[];
}

function resolveFields(
  available: KeyframePropertyFieldName[],
  requested: TrackGroup[]
): KeyframePropertyFieldName[] {
  if (requested.length === 0 || requested.indexOf('All') !== -1) return available;
  const wanted = new Set<string>();
  for (const group of requested) {
    if (group === 'All') continue;
    for (const field of TRACK_GROUPS[group]) wanted.add(field);
  }
  return available.filter((f) => wanted.has(f));
}

interface NodeResult {
  nodeTouched: boolean;
  insertedTotal: number;
  tracksTouched: number;
}

function applySteppingToNode(node: SceneNode, opts: ApplyOptions): NodeResult {
  const out: NodeResult = { nodeTouched: false, insertedTotal: 0, tracksTouched: 0 };
  if (!isMotionCapable(node)) return out;

  const tracks = node.manualKeyframeTracks;
  const fields = resolveFields(propertyFieldsOf(tracks), opts.tracks);
  const stepFraction = opts.stepPercent / 100;

  for (const field of fields) {
    const binding = tracks[field];
    if (!binding) continue;

    const result = stepKeyframes(binding.keyframes, stepFraction);
    if (!result) continue;

    node.applyManualKeyframeTrack(
      { type: 'PROPERTY', name: field },
      { id: binding.id, baseValue: binding.baseValue, keyframes: result.keyframes.map(toInput) }
    );

    out.nodeTouched = true;
    out.tracksTouched += 1;
    out.insertedTotal += result.inserted;
  }

  return out;
}

// ---------------------------------------------------------------------------
// Selection info — report the animation duration so the UI can show ms/step.
// ---------------------------------------------------------------------------

function selectionDurationSeconds(): { duration: number; trackCount: number } {
  let duration = 0;
  let trackCount = 0;
  for (const node of figma.currentPage.selection) {
    if (!isMotionCapable(node)) continue;
    const tracks = node.manualKeyframeTracks;
    for (const field of propertyFieldsOf(tracks)) {
      const binding = tracks[field];
      if (!binding || binding.keyframes.length < 2) continue;
      trackCount += 1;
      const times = binding.keyframes.map((k) => k.timelinePosition);
      const d = Math.max.apply(null, times) - Math.min.apply(null, times);
      if (d > duration) duration = d;
    }
  }
  return { duration, trackCount };
}

function postSelectionInfo(): void {
  const info = selectionDurationSeconds();
  figma.ui.postMessage({
    type: 'selectionInfo',
    durationSeconds: info.duration,
    trackCount: info.trackCount,
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function runApply(opts: ApplyOptions): string {
  const selection = figma.currentPage.selection;
  if (selection.length === 0) return 'Select one or more animated nodes first.';
  if (!(opts.stepPercent > 0)) return 'Step density must be greater than 0%.';

  let nodesTouched = 0;
  let insertedTotal = 0;
  let tracksTouched = 0;

  for (const node of selection) {
    const res = applySteppingToNode(node, opts);
    if (res.nodeTouched) {
      nodesTouched += 1;
      insertedTotal += res.insertedTotal;
      tracksTouched += res.tracksTouched;
    }
  }

  if (nodesTouched === 0) return 'No matching animated tracks found in the selection.';
  return `Stepped ${tracksTouched} track(s) across ${nodesTouched} node(s) — inserted ${insertedTotal} hold keyframe(s).`;
}

figma.showUI(__html__, { width: 320, height: 380, themeColors: true });
postSelectionInfo();
figma.on('selectionchange', postSelectionInfo);

figma.ui.onmessage = (msg: UIMessage) => {
  if (msg.type === 'cancel') {
    figma.closePlugin();
    return;
  }
  if (msg.type === 'apply') {
    let summary: string;
    try {
      summary = runApply(msg.options);
    } catch (err) {
      summary = 'Error: ' + (err instanceof Error ? err.message : String(err));
    }
    figma.notify(summary);
    figma.ui.postMessage({ type: 'result', message: summary });
    postSelectionInfo();
  }
};
