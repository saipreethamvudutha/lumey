# The demo video

A tour, under four minutes long, of the running app, with a narrator, music and subtitles. The
agents, the model, the tests and the numbers on screen are real. The whole
screen always stays in view, and now and then one panel comes closer. Waiting plays faster, and
the film says on screen by how much.

## Film the app

Start Lumey with a model connected, in a workspace without private data. The takeover scene
shows the folder of the project, so set `LUMEY_DATA_DIR` to one without your name first. You
need a team called *Checkout*, and an earlier mission and a limit or two, so the pages have
something to show. Then:

```bash
LUMEY_EMAIL=you@example.com LUMEY_PASSWORD=... node docs/scripts/record-demo.mjs takes
```

The `board` and `done` takes need a project called *Storefront* with a few cards. One of them,
in Ready and given to Byte, is named *Show the currency next to each price* (or set
`LUMEY_CARD`). Its text must tell Byte to ask which currency to use, write a file, and run tests
that exist in the project's repository. Byte should be overseen by the person who is signed in.
Before you film the board again, put a fresh card there. The narrator says the tests pass, so
look at the run and film again if they did not.

It needs `npm ci` to have run, and Edge or Chrome (`LUMEY_BROWSER=chrome`). `LUMEY_WEB` sets the
address, `LUMEY_GOAL` the goal, and `LUMEY_MODEL` a downloaded model to choose on screen.

Each take becomes a folder with its pictures and a `take.json`. If the agents do not get there,
the script says why and stops. Name the takes to film again:
`node docs/scripts/record-demo.mjs takes gateway away`. The takes from `goal` to `accept` follow
one mission, so repeat those from `goal`. Delete `takes/session.json` afterwards: it is a live
session.

## Make the film

The story is in [`film.json`](film.json): what is said, which take is shown between which marks,
and which panel comes closer.

1. **Voice.** In any folder outside the repository, run `npm i kokoro-js` and download
   [Kokoro-82M](https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX) (Apache-2.0) into
   `model/`: the three JSON files and `onnx/model.onnx` (325 MB). Then, in that folder:

   ```bash
   node <repo>/docs/scripts/demo-voice.mjs voice
   ```

   The speech is made on your computer. `LUMEY_VOICE` picks another voice.

2. **Film.**

   ```bash
   node docs/scripts/make-demo-film.mjs takes <folder>/voice lumey-demo.mp4
   ```

   This also saves `lumey-demo-small.mp4`, under 10 MB, which is what GitHub accepts in a
   README on a free account. It takes some minutes, and longer on battery.

   Add scene names, such as `talk,proof`, to make only those while you are still changing them.

The music is computed by the script, so there is no recording to license. The numbers on the
"Does it work?" card come from [local model performance](../architecture/local-model-performance.md):
change them if you measure again.
