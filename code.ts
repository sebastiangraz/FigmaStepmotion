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
// Property granularity
// --------------------
// Figma's Motion API does NOT expose which keyframes are selected in the
// timeline — a plugin only sees `figma.currentPage.selection` (scene nodes).
// So "step only rotation" is driven from the panel instead: the plugin
// enumerates every animatable track on the selection (translate, rotation,
// opacity, scale, corner radius, width, fill/stroke COLOR, effect fields, …)
// and the UI shows one checkbox per track. Ticking all == stepping the whole
// node; ticking one == stepping only that property. No property is filtered
// out — anything with keyframes can be stepped.
//
// Figma Motion API used:
//   node.manualKeyframeTracks                   -> read tracks (readonly)
//   node.applyManualKeyframeTrack(field, track) -> write a track back
// Types (KeyframeValue, ManualKeyframe, MotionEasing, KeyframePropertyFieldName,
// …) come from @figma/plugin-typings.

// ---------------------------------------------------------------------------
// Message contract with the UI
// ---------------------------------------------------------------------------

// One steppable track surfaced to the UI. `key` is stable across nodes so the
// same logical property (e.g. "Rotation", "Fill 1 color") groups into a single
// checkbox even when several nodes are selected.
interface TrackInfo {
  key: string;
  label: string;
}

interface ApplyOptions {
  stepPercent: number; // step interval as a % of each track's duration (1–100)
  // Track keys to step, or 'ALL' to step every animatable track on the node.
  keys: string[] | 'ALL';
}

type UIMessage = { type: 'apply'; options: ApplyOptions } | { type: 'cancel' };

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const TIME_TOLERANCE = 0.01; // seconds; matching + duplicate-insert tolerance
const VALUE_EPSILON = 1e-6; // "no motion" threshold for numeric values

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

// Friendly labels for the property fields the panel is most likely to show.
// Any field not listed falls back to a title-cased version of its enum name,
// so nothing is ever hidden from the user.
const PROPERTY_LABELS: Partial<Record<KeyframePropertyFieldName, string>> = {
  TRANSLATION_X: 'Translate X',
  TRANSLATION_Y: 'Translate Y',
  TRANSLATION_XY: 'Translate',
  ROTATION: 'Rotation',
  SCALE_X: 'Scale X',
  SCALE_Y: 'Scale Y',
  SCALE_XY: 'Scale',
  OPACITY: 'Opacity',
  CORNER_RADIUS: 'Corner radius',
  STROKE_WEIGHT: 'Stroke weight',
  WIDTH: 'Width',
  HEIGHT: 'Height',
  STACK_SPACING: 'Gap',
  GRID_ROW_GAP: 'Row gap',
  GRID_COLUMN_GAP: 'Column gap',
  PATH_TRIM_START: 'Trim start',
  PATH_TRIM_END: 'Trim end',
};

const EFFECT_LABELS: Partial<Record<EffectKeyframeFieldName, string>> = {
  COLOR: 'color',
  SECONDARY_COLOR: 'secondary color',
  RADIUS: 'radius',
  SPREAD: 'spread',
  OFFSET_X: 'offset X',
  OFFSET_Y: 'offset Y',
  EFFECT_OPACITY: 'opacity',
};

// ---------------------------------------------------------------------------
// Value helpers — FLOAT, VECTOR, COLOR and the compound geometric values are
// interpolated; other value kinds (TEXT_DATA, BOOL) are sample-and-held as-is.
// ---------------------------------------------------------------------------

function lerp(a: number, b: number, f: number): number {
  return a + (b - a) * f;
}

function lerpRGBA(a: RGBA, b: RGBA, f: number): RGBA {
  return { r: lerp(a.r, b.r, f), g: lerp(a.g, b.g, f), b: lerp(a.b, b.b, f), a: lerp(a.a, b.a, f) };
}

function isInterpolatable(v: KeyframeValue): boolean {
  return (
    v.type === 'FLOAT' ||
    v.type === 'VECTOR' ||
    v.type === 'COLOR' ||
    v.type === 'CIRCLE' ||
    v.type === 'LINE' ||
    v.type === 'CIRCLE_POINT' ||
    v.type === 'COLOR_POINT'
  );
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
  if (a.type === 'COLOR' && b.type === 'COLOR') {
    return { type: 'COLOR', value: lerpRGBA(a.value, b.value, f) };
  }
  if (a.type === 'CIRCLE' && b.type === 'CIRCLE') {
    return {
      type: 'CIRCLE',
      value: {
        x: lerp(a.value.x, b.value.x, f),
        y: lerp(a.value.y, b.value.y, f),
        radius: lerp(a.value.radius, b.value.radius, f),
      },
    };
  }
  if (a.type === 'LINE' && b.type === 'LINE') {
    return {
      type: 'LINE',
      value: {
        x: lerp(a.value.x, b.value.x, f),
        y: lerp(a.value.y, b.value.y, f),
        x2: lerp(a.value.x2, b.value.x2, f),
        y2: lerp(a.value.y2, b.value.y2, f),
      },
    };
  }
  if (a.type === 'CIRCLE_POINT' && b.type === 'CIRCLE_POINT') {
    return {
      type: 'CIRCLE_POINT',
      value: {
        x: lerp(a.value.x, b.value.x, f),
        y: lerp(a.value.y, b.value.y, f),
        radius: lerp(a.value.radius, b.value.radius, f),
        angle: lerp(a.value.angle, b.value.angle, f),
      },
    };
  }
  if (a.type === 'COLOR_POINT' && b.type === 'COLOR_POINT') {
    return {
      type: 'COLOR_POINT',
      value: {
        x: lerp(a.value.x, b.value.x, f),
        y: lerp(a.value.y, b.value.y, f),
        color: lerpRGBA(a.value.color, b.value.color, f),
      },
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
  if (a.type === 'COLOR' && b.type === 'COLOR') {
    return (
      Math.abs(a.value.r - b.value.r) < VALUE_EPSILON &&
      Math.abs(a.value.g - b.value.g) < VALUE_EPSILON &&
      Math.abs(a.value.b - b.value.b) < VALUE_EPSILON &&
      Math.abs(a.value.a - b.value.a) < VALUE_EPSILON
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

  const t0 = sorted[0].timelinePosition;
  const tEnd = sorted[sorted.length - 1].timelinePosition;
  const duration = tEnd - t0;
  if (duration <= TIME_TOLERANCE) return null;

  // Skip tracks with no motion.
  if (!sorted.some((k) => !valuesEqual(k.value, sorted[0].value))) return null;

  // Continuous values get intermediate samples inserted at the step grid.
  // Discrete values (text/bool) can't be sampled meaningfully — we still make
  // them fully discrete below by flattening every easing to HOLD.
  const newKfs: WorkingKeyframe[] = [];
  if (isInterpolatable(sorted[0].value)) {
    const interval = stepFraction * duration;
    if (interval > 0) {
      // Sample the eased curve at each grid time BEFORE we flatten to HOLD.
      for (let n = 1; ; n++) {
        const t = t0 + n * interval;
        if (t >= tEnd - TIME_TOLERANCE) break; // strictly before the endpoint
        if (hasKeyframeNear(sorted, t)) continue; // duplicate-time prevention
        newKfs.push({ timelinePosition: t, value: sampleEased(sorted, t), easing: HOLD_EASING });
      }
    }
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
// Track enumeration — turn a node's manualKeyframeTracks into a flat list of
// steppable tracks, covering property fields AND fills / strokes / effects.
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

// A steppable track resolved on a specific node: the binding to read plus the
// field descriptor needed to write it back.
interface TrackDescriptor {
  key: string;
  label: string;
  field: KeyframeField;
  binding: ManualKeyframeBinding;
}

function isBinding(x: PaintManualKeyframeTrack): x is ManualKeyframeBinding {
  return Array.isArray((x as ManualKeyframeBinding).keyframes);
}

function titleCase(name: string): string {
  const lower = name.toLowerCase().split('_').join(' ');
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

function propertyLabel(name: KeyframePropertyFieldName): string {
  return PROPERTY_LABELS[name] || titleCase(name);
}

function effectFieldLabel(field: EffectKeyframeFieldName): string {
  return EFFECT_LABELS[field] || titleCase(field).toLowerCase();
}

function paintLabel(
  collection: 'fills' | 'strokes',
  index: number,
  binding: ManualKeyframeBinding
): string {
  const base = (collection === 'fills' ? 'Fill' : 'Stroke') + ' ' + (index + 1);
  return binding.baseValue && binding.baseValue.type === 'COLOR' ? base + ' color' : base;
}

function collectPaint(
  coll: Partial<Record<number, PaintManualKeyframeTrack>> | undefined,
  collection: 'fills' | 'strokes',
  out: TrackDescriptor[]
): void {
  if (!coll) return;
  for (const idxStr of Object.keys(coll)) {
    const index = Number(idxStr);
    const track = coll[index];
    if (!track) continue;
    if (isBinding(track)) {
      out.push({
        key: collection + ':' + index,
        label: paintLabel(collection, index, track),
        field: { type: 'INDEXED_ITEM', collection, index },
        binding: track,
      });
    } else {
      // A paint whose animatable channels are exposed as component props.
      for (const propId of Object.keys(track.properties)) {
        const binding = track.properties[propId];
        if (!binding) continue;
        out.push({
          key: collection + ':' + index + ':' + propId,
          label: (collection === 'fills' ? 'Fill' : 'Stroke') + ' ' + (index + 1) + ' · ' + propId,
          field: { type: 'INDEXED_ITEM', collection, index, propertyId: propId },
          binding,
        });
      }
    }
  }
}

function collectEffects(
  coll: Partial<Record<number, EffectManualKeyframeTracks>> | undefined,
  out: TrackDescriptor[]
): void {
  if (!coll) return;
  for (const idxStr of Object.keys(coll)) {
    const index = Number(idxStr);
    const effect = coll[index];
    if (!effect) continue;
    for (const fieldName of Object.keys(effect)) {
      if (fieldName === 'properties') {
        const props = effect.properties;
        if (!props) continue;
        for (const propId of Object.keys(props)) {
          const binding = props[propId];
          if (!binding) continue;
          out.push({
            key: 'effects:' + index + ':prop:' + propId,
            label: 'Effect ' + (index + 1) + ' · ' + propId,
            field: { type: 'INDEXED_ITEM', collection: 'effects', index, propertyId: propId },
            binding,
          });
        }
        continue;
      }
      const binding = (effect as Record<string, ManualKeyframeBinding | undefined>)[fieldName];
      if (!binding || !binding.keyframes) continue;
      out.push({
        key: 'effects:' + index + ':' + fieldName,
        label: 'Effect ' + (index + 1) + ' ' + effectFieldLabel(fieldName as EffectKeyframeFieldName),
        field: {
          type: 'INDEXED_ITEM',
          collection: 'effects',
          index,
          field: fieldName as EffectKeyframeFieldName,
        },
        binding,
      });
    }
  }
}

// Every animatable track on the node — no property is filtered out.
function collectDescriptors(tracks: ManualKeyframeTracks): TrackDescriptor[] {
  const out: TrackDescriptor[] = [];

  const asRecord = tracks as Record<string, ManualKeyframeBinding | undefined>;
  for (const name of Object.keys(tracks)) {
    if (name === 'fills' || name === 'strokes' || name === 'effects') continue;
    const binding = asRecord[name];
    if (!binding || !binding.keyframes) continue;
    out.push({
      key: 'PROPERTY:' + name,
      label: propertyLabel(name as KeyframePropertyFieldName),
      field: { type: 'PROPERTY', name: name as KeyframePropertyFieldName },
      binding,
    });
  }

  collectPaint(tracks.fills, 'fills', out);
  collectPaint(tracks.strokes, 'strokes', out);
  collectEffects(tracks.effects, out);

  return out;
}

// ---------------------------------------------------------------------------
// Node processing
// ---------------------------------------------------------------------------

interface NodeResult {
  nodeTouched: boolean;
  insertedTotal: number;
  tracksTouched: number;
}

function applySteppingToNode(node: SceneNode, opts: ApplyOptions): NodeResult {
  const out: NodeResult = { nodeTouched: false, insertedTotal: 0, tracksTouched: 0 };
  if (!isMotionCapable(node)) return out;

  const descriptors = collectDescriptors(node.manualKeyframeTracks);
  const stepFraction = opts.stepPercent / 100;
  const wanted = opts.keys === 'ALL' ? null : new Set(opts.keys);

  for (const d of descriptors) {
    if (wanted && !wanted.has(d.key)) continue;

    const result = stepKeyframes(d.binding.keyframes, stepFraction);
    if (!result) continue;

    node.applyManualKeyframeTrack(d.field, {
      id: d.binding.id,
      baseValue: d.binding.baseValue,
      keyframes: result.keyframes.map(toInput),
    });

    out.nodeTouched = true;
    out.tracksTouched += 1;
    out.insertedTotal += result.inserted;
  }

  return out;
}

// ---------------------------------------------------------------------------
// Selection info — report the available tracks (for the checklist) and the
// animation duration (so the UI can show ms/step).
// ---------------------------------------------------------------------------

function gatherSelectionInfo(): { duration: number; tracks: TrackInfo[] } {
  let duration = 0;
  const seen = new Map<string, string>(); // key -> label, insertion-ordered
  for (const node of figma.currentPage.selection) {
    if (!isMotionCapable(node)) continue;
    for (const d of collectDescriptors(node.manualKeyframeTracks)) {
      if (d.binding.keyframes.length < 2) continue;
      if (!seen.has(d.key)) seen.set(d.key, d.label);
      const times = d.binding.keyframes.map((k) => k.timelinePosition);
      const span = Math.max.apply(null, times) - Math.min.apply(null, times);
      if (span > duration) duration = span;
    }
  }
  const tracks: TrackInfo[] = [];
  seen.forEach((label, key) => tracks.push({ key, label }));
  return { duration, tracks };
}

function postSelectionInfo(): void {
  const info = gatherSelectionInfo();
  figma.ui.postMessage({
    type: 'selectionInfo',
    durationSeconds: info.duration,
    tracks: info.tracks,
  });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

function runApply(opts: ApplyOptions): string {
  const selection = figma.currentPage.selection;
  if (selection.length === 0) return 'Select one or more animated nodes first.';
  if (!(opts.stepPercent > 0)) return 'Step density must be greater than 0%.';
  if (opts.keys !== 'ALL' && opts.keys.length === 0) {
    return 'Select at least one property to step.';
  }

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

figma.showUI(__html__, { width: 320, height: 440, themeColors: true });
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
