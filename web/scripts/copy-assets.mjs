// Copies the shared tour player (from the PC version) and OpenCV.js into
// public/, so the app and the tours it publishes use exactly the same player.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const web = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const statik = path.join(web, "..", "easytour", "static");
const out = path.join(web, "public");
const files = ["player.js", "player.css", "player.html", "vendor/et-vendor.js", "vendor/et-vendor.css", "vendor/LICENSES.txt"];
for (const f of files) {
  const dst = path.join(out, "player", f);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(path.join(statik, f), dst);
}
const cv = path.join(web, "node_modules", "@techstark", "opencv-js", "dist", "opencv.js");
fs.mkdirSync(path.join(out, "vendor"), { recursive: true });
fs.copyFileSync(cv, path.join(out, "vendor", "opencv.js"));
fs.writeFileSync(path.join(out, "vendor", "OPENCV-LICENSE.txt"),
  "opencv.js from @techstark/opencv-js (OpenCV, Apache License 2.0). https://github.com/opencv/opencv/blob/4.x/LICENSE\n");
console.log("Copied the tour player and OpenCV.js into public/");
