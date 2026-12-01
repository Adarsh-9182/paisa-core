// Only the question goes to the local worker. Records and model-generated
// text never cross the tool boundary.
export function languageModel(button, status) {
  let worker = null;
  let ready = false;
  let waiting = null;
  let timer;
  function stop(message) {
    clearTimeout(timer);
    worker?.terminate();
    worker = null;
    ready = false;
    waiting?.(null);
    waiting = null;
    button.textContent = "Enable on-device AI";
    status.textContent = message;
    try { localStorage.removeItem("paisa:use-local-model"); } catch {}
  }
  function start() {
    try {
      const url = document.documentElement.hasAttribute("data-mobile-app")
        ? new URL("./model-worker.js", import.meta.url)
        : new URL("/mobile/model-worker.js", location.origin);
      worker = new Worker(url, { type: "module" });
      button.textContent = "Cancel AI loading";
      status.textContent = "Loading the language model. Finance tools are available now.";
      timer = setTimeout(() => stop("The download timed out. Finance tools are available."), 240000);
      worker.onerror = () => stop("The model could not load on this device. Finance tools are available.");
      worker.onmessage = ({ data }) => {
        clearTimeout(timer);
        if (data.type === "ready") {
          ready = true;
          status.textContent = "Multilingual MiniLM is ready on this device.";
          button.textContent = "Turn off on-device AI";
          try { localStorage.setItem("paisa:use-local-model","yes"); } catch {}
        } else if (data.type === "intent") {
          waiting?.(data.intent);
          waiting = null;
        } else {
          stop("The model is unavailable. Finance tools are available.");
        }
      };
      worker.postMessage({ type: "load" });
    } catch {
      stop("This browser could not start the on-device model. Finance tools are available.");
    }
  }
  button.addEventListener("click", () => worker ? stop("On-device AI is off.") : start());
  try { if (localStorage.getItem("paisa:use-local-model") === "yes") start(); } catch {}
  return (question) => {
    if (!ready || waiting) return Promise.resolve(null);
    return new Promise(resolve => {
      waiting = resolve;
      timer = setTimeout(() => stop("The model timed out. Using finance tools."), 12000);
      worker.postMessage({ type: "classify", question });
    });
  };
}
