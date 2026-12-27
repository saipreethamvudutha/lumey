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

## Storyboard and script

| Time | On screen | Say |
|---|---|---|
| 0:00 | Sign-in page | Lumey is an AI engineering team that lives on your computer. |
| 0:04 | Your team | Meet the Lumeys. What they do on screen is what they are really doing. Right now nobody has work, so they rest. |
| 0:10 | Models | Lumey looks at your hardware and suggests local models that fit. No account and no paid API. |
| 0:18 | Connections: add the house-rules server | Connect any MCP server. Agents cannot use it until you allow them, and every call asks first. |
| 0:30 | New team | Pick who works together. |
| 0:38 | Goal, new project, Start | Give them a real goal. |
| 0:48 | The mission, played faster | Bloop plans. Byte writes the code in a separate copy of the project. Dotty writes tests. Lumey runs them itself, and Glitch fixes what fails. |
| 1:20 | Result, tests, review | A reviewer who wrote none of it checks the code against examples made from the goal alone. |
| 1:32 | Accept | Nothing reaches your main branch until you accept it. |
| 1:38 | Observability | Speed, tokens and failures are measured. |
| 1:45 | An agent's settings | Every agent has its own tools and limits. Code enforces them. |
| 1:50 | Closing caption | Open source. Local first. Your team, on your computer. |

The times move with the speed of your model. The captions in the video carry the story
without a voice.
