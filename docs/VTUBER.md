# Studio mode: face tracking and OBS

Your webcam drives the layered character like a Live2D model: head turn, nod and
tilt, blinks, mouth, smile, brows and eye direction. The app runs in the browser
or as a desktop app (Electron), and sends the character to OBS with a transparent
or chroma-key background. This is its **Studio** mode; the **Stage** tab puts her
in the scene instead, where your face keeps driving her and OBS keeps receiving
the Studio's bust shot.

## Run it

Desktop app (recommended for streaming):

```bash
npm install
npm run app
```

Browser only, with hot reload:

```bash
npm run dev
```

then open http://127.0.0.1:5173/ (add `?mode=studio` to land on the Studio tab).

Desktop app against the dev server (hot reload inside the app): run `npm run dev`
in one terminal and `npm run app:dev` in another.

`?character=<id>` picks a character from `public/characters/`.

## In the Studio tab

1. **Start camera.** Everything runs on your machine; no video leaves it.
2. **Calibration is automatic.** She learns your resting face within a couple of
   seconds of seeing you: the typical pose over the last half minute of steady
   frames, so glances, nods, talking and blinks are outvoted, and if you shift in
   your chair she follows. To set it at once, look at the camera with a relaxed
   face and press Calibrate (or `C`); untick *Auto* to keep it fixed. The learned
   face and every setting are saved.
3. **Expressions** on keys `1`–`9` (in every mode). Your face still drives the
   head, each eye (winks too), brows and mouth on top of the expression. The
   mouth follows its shape, not only how far it opens: width and pucker, smile
   and frown at the corners, and a sideways shift.
4. **Talk** (or `T`, in every mode) toggles talking: her mouth moves through
   vowel shapes (A I U E O) in syllables and phrases,
   also in OBS, for streaming without a camera or with your mouth out of view.
   While the camera sees your face, your own mouth wins. The toggle shows only
   for characters whose rig can talk, and it starts off each session.
5. **Background:** green, blue, magenta, any custom colour, transparent, or the scene.
6. **Framing:** zoom and height of the bust shot that OBS receives.
7. **Tuning:** smoothing, how far you turn or nod for a full turn, tilt strength,
   the blink point (lower it if her eyes close too easily), mouth strength, eye look.

## Getting it into OBS

**Browser Source (best: real transparency).** Copy the address from the Studio tab's
OBS section (the desktop app's is `http://127.0.0.1:7420/index.html?view=output&bg=transparent`)
into a new Browser Source. Set its size to match your canvas (for example
1080 × 1080 or 1920 × 1080). The source follows the app live (face,
expression, talking, background and framing) over a local WebSocket (`/live`),
in either mode; keep the app open while streaming. Replace
`bg=transparent` with `bg=green` (or `scene`, or a hex colour such as `bg=00b140`)
if you prefer, or remove `bg` to follow the Studio tab's choice.

**Window Capture + Chroma Key.** In the desktop app, choose a chroma background and
press *Open output window*. It is frameless (drag it anywhere, `Esc` closes it).
Capture it in OBS and add a Chroma Key filter. Picking *Transparent* first makes a
transparent window, but OBS window capture on macOS does not reliably keep alpha,
so prefer the Browser Source for transparency.

**Zoom, Meet, Discord:** turn on OBS's *Start Virtual Camera* and pick
"OBS Virtual Camera" in the call app.

The relay only accepts pages from this machine (localhost) and clients without an
Origin (OBS), so other websites cannot read the face stream. The app's server
listens on 127.0.0.1 only. Set `ANIMIFY_PORT` to use another port than 7420.

OBS places a new 1080 × 1080 source at the top left of a 1920 × 1080 canvas: drag
it into place or use *Transform → Fit to screen*. The first time you open OBS from
Finder, macOS asks you to confirm opening an app downloaded from the internet.

**Checking the OBS setup.** `npm run verify:obs` builds the app, starts it and a
real OBS, adds a Browser Source on the output address, plays a face over the relay
and checks what OBS captures: the character is drawn, the transparent background
stays transparent, she follows the face, and `bg=green` is exact chroma green.
OBS must be closed and ports 7420, 4455 and 9333 free. It sets your OBS
configuration aside for the run and puts it back afterwards. Results and
screenshots go to `qa_output/obs/`.

## How it fits together

```
webcam ─► FaceTracker (MediaPipe Face Landmarker: 478 points, 52 blendshapes, head matrix)
       ─► FaceSolver (calibration, ranges, mirroring, One Euro smoothing) ─► FaceDrive
       ─► Live2DStage.setFaceDrive ─► CharacterRig (head yaw/pitch/roll, blink, gaze, brows, mouth)
       └► LiveLink ─► BroadcastChannel (same-app windows) + WebSocket /live (OBS Browser Sources)
```

- `src/tracking/` webcam, MediaPipe and the solver.
- `src/rig/faceDrive.ts` how a FaceDrive moves the rig. The mouth goes through the
  rig template's `mouth`, the same mouth talking drives. The face is also published
  as signals (`face.yaw`, `face.mouthOpen`, `face.smile`, ...) that rig templates
  can use for anything else.
- `src/live/link.ts` and `electron/liveHub.mjs` the live relay.
- `src/app/` the app page (`index.html`): the mode registry and keys (`main.ts`),
  the Studio panel (`studio.ts`), the Stage panel (`stagePanel.ts`), saved settings,
  and the output view (`?view=output`).
- `electron/` the desktop app: windows, camera permission and the local server.

How she moves, borrowing from Live2D and VTube Studio rigs:

- One smoothing stage per channel. The solver's One Euro filters hold a still
  face steady and open up as soon as it moves (about one camera frame of lag on
  a brisk turn); the stage then follows each sample through a critically damped
  spring, which keeps its speed between 30 Hz samples, so motion does not
  stutter at 60-144 fps. Every tracked frame goes to OBS.
- Turns, nods and tilts ease into the ends of their range instead of stopping.
- The head tilts about the chin, and the neck's top rides with it.
- The upper body leans and turns after the head at about a third of its range,
  with a slow idle sway; hair, ears, the bow and the scarf swing with head moves.
- Parts hanging off the head turn as one piece, and the open mouth grows by
  shape rather than fading in over the closed one.

MediaPipe's model (`public/models/face_landmarker.task`, Apache 2.0) is committed;
its WebAssembly is copied from `node_modules` into `public/mediapipe/` on each
`vite` start or build.

## Roadmap

1. **Face tracking drives the puppet** (done): MediaPipe in the page, calibration,
   smoothing, mirroring, tuning sliders, saved settings, chroma/transparent backgrounds,
   bust framing, self-calibration.
2. **Desktop app and OBS output** (done): Electron studio, OBS Browser Source over a
   local relay with true transparency, frameless output window for Window Capture.
3. **More expressive face:** separate left and right eyes (winks), vowel mouth
   shapes (A I U E O) from the mouth blendshapes, microphone lip sync as a fallback
   when the mouth is hidden, body lean from head position (leaning sideways
   without tilting), multi-segment hair chains, eyes that follow the camera when
   you look at it.
4. **Performance controls:** expression hotkeys that work while OBS has focus
   (global shortcuts), toggles such as blush or tears, auto-idle when you leave,
   per-character tuning presets, a character picker that lists everything the
   layered-art importer produced.
5. **Packaging:** a signed macOS app (electron-builder) with its own camera
   permission text, auto-start of the relay, and an app icon.
6. **Optional:** a native virtual camera is a large job on macOS (a CoreMediaIO
   system extension); OBS's Virtual Camera already covers video calls, so this
   stays last.
