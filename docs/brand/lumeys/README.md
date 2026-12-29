# The Lumeys: artwork

![All ten Lumeys in every state](sheet.png)

Created by Sai Preetham Vudutha. Covered by the same [license](../../../LICENSE) as Lumey.

| Files | What they are |
|---|---|
| `svg/<character>/<state>.svg` | 100 drawings, one for each character and state. They move when opened in a browser and stand still if the viewer asked for less motion. |
| `png/<character>.png` | Each character standing ready, 1420 × 1320, see-through background. |
| `sheet.png` | All of them side by side. |

## Adding an animation

Every moving part is its own group with a class, so a new movement needs no new drawing:
`lm-body`, `lm-eyes`, `lm-mouth`, `lm-arm-l`, `lm-arm-r`, `lm-tail`, `lm-light`, `lm-tool`,
`lm-shadow`, and a few that belong to one character, such as `lm-steam` (Miso) and
`lm-electron` (Quark).

Change the source, not these files: the shapes are in
[`Lumey.tsx`](../../../frontend/src/components/crew/Lumey.tsx) and the movements in
[`lumeys.css`](../../../frontend/src/components/crew/lumeys.css). Then save the files again:

```bash
node docs/scripts/export-lumeys.mjs
```

In the app, a state always comes from what the agent is really doing. Keep it that way.
