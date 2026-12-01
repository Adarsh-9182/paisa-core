import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, copyFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const output = new URL("public/mobile/", root);
const asset = (path) => readFile(new URL(path, root));
await mkdir(output, { recursive: true });

const basePage = await readFile(new URL("public/personal/index.html", root), "utf8");
const navigation = `<nav id="mobile-nav" aria-label="App screens"><a href="./index.html">Agent</a><a href="#ask">Ask books</a><a href="#activity">Activity</a><a href="#planning">Plan</a><a href="#profile">Profile</a></nav>`;
const page = basePage
  .replace('<html lang="en-IN">', '<html lang="en-IN" data-mobile-app data-screen="ask">')
  .replace('width=device-width, initial-scale=1', 'width=device-width, initial-scale=1, viewport-fit=cover')
  .replaceAll('"/logo.png"', '"./icon-192.png"')
  .replaceAll('href="/personal"', 'href="#ask"')
  .replace('<a href="/mobile/index.html">Open mobile app</a>', '')
  .replace('<a href="/login?next=/app">Business sign-in</a>', '<a href="https://www.askpaisaai.com/login?next=/app" target="_blank" rel="noopener">Business sign-in</a>')
  .replace("This web workspace keeps records for this browser tab.", "Your workspace saves records on this device.")
  .replaceAll('"/personal/', '"./')
  .replace('  <link rel="apple-touch-icon" href="/apple-touch-icon.png">', "")
  .replace('href="/favicon.ico"', 'href="./icon-192.png"')
  .replace("Workspace data is saved for this browser tab.", "Your transactions, savings goals and profile are saved on this device.")
  .replace("</head>", `<meta name="theme-color" content="#153c2d">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <link rel="apple-touch-icon" href="./icon-192.png">
  <link rel="manifest" href="./manifest.webmanifest">
  <link rel="stylesheet" href="./mobile.css">
  <script type="module" src="./mobile.js"></script></head>`)
  .replace("</main>", '<p role="status" id="offline-status"></p></main>' + navigation);

const files = new Map([["index.html", await asset("public/personal/mobile-shell/desk.html")], ["books.html", page]]);
const personal = "public/personal/";
for (const name of ["finance.js", "agent.js", "language-model.js", "model-worker.js", "intent-vectors.json", "intent-match.js", "workspace.css", "workspace.js"]) files.set(name, await asset(personal + name));
for (const name of ["mobile.css", "mobile.js", "icon-192.png", "icon-512.png", "desk.css", "desk.js", "desk-tools.js", "desk-worker.js", "InstrumentSerif-Regular.ttf", "InstrumentSerif-Italic.ttf", "OFL.txt"]) files.set(name, await asset(personal + "mobile-shell/" + name));
for (const name of ["money.js", "bank-import.js"]) files.set(name, await asset("dist/src/" + name));
files.set("manifest.webmanifest", JSON.stringify({
  id: "./index.html", start_url: "./index.html", scope: "./", display: "standalone",
  name: "AskPaisaAI · Finance & ERP", short_name: "AskPaisaAI", lang: "en-IN",
  background_color: "#f8f4e9", theme_color: "#f8f4e9",
  icons: [192, 512].map(size => ({ src: `./icon-${size}.png`, sizes: `${size}x${size}`, type: "image/png", purpose: "any" }))
}, null, 2));
const digest = createHash("sha256");
for (const [name, contents] of files) digest.update(name).update(contents);
const worker = (await asset(personal + "mobile-shell/sw.template.js")).toString();
digest.update(worker);
files.set("sw.js", worker.replace("__REVISION__", digest.digest("hex").slice(0, 16))
  .replace("__ASSET_NAMES__", JSON.stringify([...files.keys()])));
await Promise.all([...files].map(([name, contents]) => writeFile(new URL(name, output), contents)));

// Keep the inference runtime outside the install-time offline cache. Only the
// optional model loads it. Native apps bundle these same assets with the APK.
await mkdir(new URL("ml/", output), { recursive: true });
for (const name of ["transformers.min.js", "ort-wasm-simd-threaded.jsep.mjs", "ort-wasm-simd-threaded.jsep.wasm"]) {
  await copyFile(new URL("node_modules/@huggingface/transformers/dist/" + name, root), new URL("ml/" + name, output));
}
