# The demo video

`docs/scripts/record-demo.mjs` films the running app and writes a 90 to 120 second video.
The agents, the model, the tests and the numbers on screen are real. The only edit is
that waiting is played faster, and the caption on screen says by how much.

## Record it

Start Lumey with a model connected. Then:

```bash
LUMEY_EMAIL=you@example.com LUMEY_PASSWORD=... node docs/scripts/record-demo.mjs lumey-demo.webm
```

It needs `npm ci` to have run, and Edge or Chrome (`LUMEY_BROWSER=chrome`). It creates one
MCP connection, one team and one project, and leaves them there. Use a workspace without
private data: the mission page shows the folder of the project, so set `LUMEY_DATA_DIR` to one
without your name before you start Lumey. If the mission does not reach your review, the script says so and writes no
video: run it again or use a larger model.

`LUMEY_WEB` sets the address, `LUMEY_GOAL` the goal, and `LUMEY_MODEL` a downloaded model to
choose on screen.

## Turn the recording into the film

The film adds title cards, a narrator, music and subtitles to the recording. The story is in
[`film.json`](film.json): what is said, and which seconds of the recording are shown. Those
seconds belong to one recording, so set them again after you film a new one. A scene that
plays faster than life says so on screen.

1. **Voice.** In any folder outside the repository, run `npm i kokoro-js` and download
   [Kokoro-82M](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX) (Apache-2.0) into
   `model/`: the three JSON files and `onnx/model.onnx` (325 MB). Then, in that folder:

   ```bash
   node <repo>/docs/scripts/demo-voice.mjs voice
   ```

   The speech is made on your computer. `LUMEY_VOICE` picks another voice.

2. **Film.**

   ```bash
   node docs/scripts/make-demo-film.mjs lumey-demo.webm <folder>/voice lumey-demo.mp4
   ```

The music is computed by the script, so there is no recording to license. The numbers on the
"Does it work?" card come from [local model performance](../architecture/local-model-performance.md):
change them if you measure again.
