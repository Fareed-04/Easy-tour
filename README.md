# Easy Tour

Turn your rooms into a 360° virtual tour that anyone can open in a browser. Easy Tour has four ways to make a room, from "I only have two photos" to a full 3D scan.

## Start it (Windows)

1. Double-click **Start Easy Tour.bat**.
2. The first time, it sets itself up. This takes a few minutes and needs internet. If Python is missing, it opens the Python download page: install Python, tick **Add python.exe to PATH**, then double-click the file again.
3. Your browser opens at http://127.0.0.1:5173. Keep the black window open while you work, and close it to stop.
4. The first time you use **Guided capture**, Windows asks whether Python may use the network. Allow it on **private networks** so your phone can reach the PC.

Tours are saved in the `data` folder next to this file.

## Four ways to make a room

| Way | What you need | What you get |
|---|---|---|
| **Photos** | 2 or more photos from one spot | A 360° room. Parts no photo saw are continued from the real walls, softly, and marked as not real. |
| **Guided capture** | Your phone, on the same Wi-Fi as the PC | The phone shows where to point for each shot and uploads as you go. The phone's motion sensors place each photo, so the room joins cleanly and level. |
| **AI** | Photos, plus an AI engine (see below) | Either **fill the gaps only** (your photos stay pixel-for-pixel real, and only the empty parts are drawn) or **redraw the whole room** from your photos. Rooms with AI are labelled in the tour. |
| **3D scan** | A `.zip` export from the 3D Model Anything iPhone app (LiDAR) | Measured floor plan, dollhouse view and 360° points placed where you stood, linked to each other automatically. |

You can also add a finished 360° photo from a 360 camera.

## Make a tour

1. **Start a new tour** and name it.
2. **Add a room** using one of the four ways.
3. **Link a room**: click a doorway in the room and pick where it leads. Easy Tour adds the way back for you.
4. **Info point** adds a note in the room. **Blur** hides a face, a screen or a number plate. **Set opening view** picks where visitors look first.
5. **Look** tab: automatic colour, brightness, warmth, a colour style (LUT), face blur and a logo over the tripod spot. **Match all rooms** gives every room the same look.
6. **Design** picks the tour's colours, font and corners. **Floor plan** puts each room on your plan.
7. **Share**: publish to Vercel, Cloudflare R2 or a folder, or download a zip. The zip's `index.html` also works offline.

### Publishing to Vercel

The editor runs on your PC. Only finished tours go online. In Settings → Publishing, choose **Vercel** and paste a token from vercel.com/account/tokens. Each tour becomes its own site, `tour-<name>.vercel.app`, and publishing again updates the same link. Don't connect this GitHub repo to Vercel: the editor can't run there.

## Taking photos that join well

- Stand on one spot and turn the phone around itself, not around your body.
- Each photo should share about a third with the one before.
- 6 to 8 upright photos with the 0.5× lens make a full circle. Add one pointing up and one pointing down for the ceiling and floor.
- Photos that share nothing (for example one to the front and one to the back) still work. They're placed around you and kept level, and the walls between them are continued softly.

## AI engine (optional)

Easy Tour finds your graphics card by itself. Settings → AI names the card, says what it can run, and shows what's ready. With no suitable card, everything falls back to the processor.

- **Small offline AI (LaMa)**: one click downloads it. It runs on any PC, on the processor, and only fills gaps.
- **ComfyUI** on this PC (`http://127.0.0.1:8188`): needed for "redraw the whole room" and for better gap filling. Settings → AI offers workflow files to load into ComfyUI. FLUX.2 [klein] 4B is recommended: it's free for commercial use and needs a graphics card with about 9 GB or more.

## How it works

- `easytour/align.py` matches details between photos (RootSIFT), checks every match photometrically so look-alike ceiling tiles can't fool it, solves the rotations and the lens together (robust least squares), and levels the room using its vertical lines. Photos that share nothing are placed by shooting order and still levelled one by one.
- `easytour/stitcher.py` projects the photos onto the 360° sphere, evens the light, cuts seams around objects and blends across them. It records in `coverage.png` exactly which parts are real photo.
- `easytour/capture.py` plans the guided shots for the phone's lens and checks each upload. The phone's sensor rotations seed the solver.
- `easytour/scan.py` reads 3D Model Anything exports: RoomPlan walls, doors and objects, the LiDAR mesh, and photos with their ARKit positions.
- `easytour/ai.py` runs LaMa or ComfyUI. In gap mode, the real photo is pasted back over the AI result, so no real pixel is ever changed.
- `easytour/post.py` and `grade.py` handle colour, face blur, the floor logo and the cube-map tiles that let big rooms open fast on phones.
- The tour player (`static/player.js`) uses Photo Sphere Viewer (MIT, bundled in `static/vendor`).

## Project layout

```
Start Easy Tour.bat     Windows launcher
requirements.txt        Python packages
easytour/
  app.py                local web app, API, export and publishing
  align.py stitcher.py  photos -> level 360 panorama
  capture.py            guided phone capture
  scan.py               3D Model Anything import
  ai.py                 AI gap fill / full redraw
  post.py grade.py skin.py publish.py
  static/               editor, phone capture page, tour player
tests/                  synthetic rooms and a smoke test
data/                   your tours (created on first run)
```

Run the smoke test with `.venv\Scripts\python -m tests.test_stitch`.

## Phone web app (web/)

`web/` is a second version of Easy Tour that runs entirely in the phone's browser, with no server. Stitching (OpenCV.js in a worker), guided capture with the gyro, 360 photos, 3D scan zips, door links and tour export all happen on the phone, and tours are saved in the browser's own storage.

- Build: `cd web && npm ci && npm run build` makes plain files in `web/dist`.
- Vercel: `vercel.json` at the repo root builds `web/` and serves `web/dist`, so the free plan is enough.
- Install on iPhone: open the site in Safari, then Share › Add to Home Screen. It works offline after the first visit.
- Share a tour: Share downloads a zip (index.html + player + photos) that any static host, including Vercel, can serve.
