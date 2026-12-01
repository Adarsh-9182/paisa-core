const screens = new Map([
  ["ask", "Ask Paisa"], ["activity", "Activity"], ["planning", "Plan"], ["profile", "Profile"],
]);
const nav = document.querySelector("#mobile-nav");
function showScreen() {
  let screen = location.hash.slice(1);
  if (!screens.has(screen)) screen = "ask";
  document.documentElement.dataset.screen = screen;
  for (const link of nav.querySelectorAll("a")) {
    if (link.hash === "#" + screen) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  document.title = screens.get(screen) + " · AskPaisaAI";
  window.scrollTo(0, 0);
}

window.addEventListener("hashchange", showScreen);
showScreen();

if (!window.Capacitor?.isNativePlatform() && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {
    document.getElementById("offline-status").textContent = "Offline access could not be enabled in this browser.";
  });
}
