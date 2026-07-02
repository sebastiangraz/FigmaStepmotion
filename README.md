# Motion Step Applier

A Figma plugin for **Figma Motion** that gives keyframe animation a stepped /
low-frame-rate look — the animation equivalent of CSS `steps(x)` instead of
`linear`. It samples an existing smooth animation at a fixed interval and inserts
`HOLD` keyframes so the value snaps from step to step instead of gliding.

## How it works

For each selected node → each matching track (across its whole keyframe range):

1. Read the track's existing keyframes and their easing.
2. Compute a step interval as `stepPercent% × trackDuration`.
3. At each step time, **sample the eased trajectory** — the value follows the
   track's real easing curve (linear, ease-in/out, cubic-bezier, back). Springs
   fall back to linear sampling.
4. Insert a `HOLD` keyframe at each sampled value, then set every keyframe after
   the first to `HOLD` so the whole range is fully discrete. The first
   keyframe's easing (the interpolation *into* the animation) is preserved.
5. Write the track back via `node.applyManualKeyframeTrack`, preserving the
   track id and existing keyframe ids; duplicate step times are skipped.

Because sampling is eased, a `LINEAR` track yields equal value jumps per step,
while an `EASE_OUT` track keeps the steps equally spaced in **time** but makes
the value jump a lot early and little late (and vice-versa for `EASE_IN`).
Tracks with no motion are skipped.

## UI controls

| Control | Description |
| --- | --- |
| **Step density** | Step interval as a percentage of each track's duration. A live label shows the resulting ms-per-step for the current selection. |
| **Properties to step** | A live checklist of the animatable tracks actually present on the selection (translate, rotation, opacity, scale, corner radius, width, fill/stroke color, effect fields, …). Tick individual properties to step only those; leave **Select all** ticked to step the whole node. |

### Per-property granularity

Figma's Motion API does **not** expose which keyframes are selected in the
timeline — a plugin only sees the selected scene nodes, not a keyframe
selection. So granularity is driven from the panel: the plugin reads each
selected node's `manualKeyframeTracks`, lists every track it finds, and steps
only the ticked ones. Selecting the whole node in the timeline maps to leaving
every property ticked.

No property is filtered out. `FLOAT`, `VECTOR`, `COLOR` (fills/strokes/effect
colors) and the compound geometric values are sampled and stepped; other value
kinds (text, bool) are made discrete by flattening their easing to `HOLD`.
Tracks with no motion are skipped.

## Build

```bash
npm install
npm run build      # compiles code.ts -> code.js
npm run watch      # rebuild on change while developing
```

## Install in Figma

1. Run `npm run build`.
2. In the Figma desktop app: **Plugins → Development → Import plugin from
   manifest…** and choose `manifest.json` in this folder.
3. Select nodes that already have Motion keyframe animation, run the plugin,
   set your options, and click **Apply stepping**.

## Files

- `manifest.json` — plugin manifest (main = `code.js`, ui = `ui.html`).
- `code.ts` — plugin logic (compiled to `code.js`).
- `ui.html` — plugin UI.
- `tsconfig.json` — TypeScript config for the Figma plugin sandbox.
