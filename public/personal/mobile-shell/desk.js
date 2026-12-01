import { draftMarkdown, readDraft, workOn } from "./desk-tools.js";

const id = (name) => document.getElementById(name);
const question = id("question");
const thread = id("messages");
const history = [];
let draft = null;
let worker = null;
let ready = false;
let busy = false;
let pending = false;
let timeout;
const booksHash = ["#activity", "#planning", "#profile"];
if (booksHash.includes(location.hash))
  location.replace("./books.html" + location.hash);
if (window.Capacitor?.isNativePlatform())
  id("business").href = "https://www.askpaisaai.com/login?next=%2Fapp";

function node(tag, value) {
  const el = document.createElement(tag);
  if (value !== undefined) el.textContent = value;
  return el;
}
function write(role, content) {
  const turn = node("div");
  turn.className = "turn " + role;
  turn.append(node("p", content));
  thread.append(turn);
  history.push({ role, content });
  return turn;
}
function linkDraft(turn) {
  const link = node("a", "Open checklist ↓");
  link.href = "#work";
  turn.append(link);
}
function renderDraft() {
  id("work").hidden = !draft;
  if (!draft) return;
  id("work-title").textContent = draft.title;
  id("progress").textContent =
    draft.steps.filter((s) => s.done).length +
    " / " +
    draft.steps.length +
    " done";
  id("steps").replaceChildren(
    ...draft.steps.map((step, i) => {
      const li = node("li");
      const label = node("label");
      const check = node("input");
      check.type = "checkbox";
      check.checked = step.done;
      const caption = node("span", i + 1 + ". " + step.text);
      if (step.owner) caption.append(node("small", "Owner · " + step.owner));
      check.addEventListener("change", () => {
        step.done = check.checked;
        id("progress").textContent =
          draft.steps.filter((s) => s.done).length +
          " / " +
          draft.steps.length +
          " done";
      });
      label.append(check, caption);
      li.append(label);
      return li;
    }),
  );
}
function status(text) {
  id("notice").textContent = text;
}
function setBusy(value) {
  busy = value;
  id("prompt").querySelector("button").disabled = value;
  thread.setAttribute("aria-busy", String(value));
}
function stopModel(message) {
  clearTimeout(timeout);
  worker?.terminate();
  worker = null;
  ready = false;
  pending = false;
  setBusy(false);
  id("model-control").textContent = "Enable local chat model";
  id("model-status").textContent = message;
  status(message);
}
function generate() {
  pending = false;
  setBusy(true);
  status("Writing on this device…");
  const messages = history
    .slice(-5)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 1400) }));
  while (messages.length && messages[0].role !== "user") messages.shift();
  if (draft)
    messages[messages.length - 1].content +=
      "\nCurrent working draft:\n" + draftMarkdown(draft).slice(0, 1800);
  timeout = setTimeout(
    () => stopModel("Generation timed out. Your draft is still here."),
    180000,
  );
  const draftRequested =
    /\b(draft|build|create|design|checklist|plan|workflow|revise|customi[sz]e)\b/i.test(
      history.at(-1).content,
    );
  worker.postMessage({ type: "generate", messages, draftRequested });
}
function loadModel(answerPending = false) {
  if (worker) return;
  pending = answerPending;
  if (pending) setBusy(true);
  try {
    worker = new Worker(new URL("./desk-worker.js", import.meta.url), {
      type: "module",
    });
    let lastPercent = -1;
    id("model-control").textContent = "Cancel model download";
    id("model-status").textContent = "Loading local chat model…";
    status("Loading local chat model…");
    timeout = setTimeout(
      () => stopModel("The model download timed out. You can retry in Tools."),
      420000,
    );
    worker.onerror = () =>
      stopModel(
        "The local model could not start on this device. The built-in finance tools are available.",
      );
    worker.onmessage = ({ data }) => {
      if (data.type === "progress") {
        if (data.percent === lastPercent) return;
        lastPercent = data.percent;
        const line = "Downloading local chat model · " + data.percent + "%";
        id("model-status").textContent = line;
        status(line);
      } else if (data.type === "ready") {
        clearTimeout(timeout);
        ready = true;
        id("model-control").textContent = "Turn off local chat model";
        id("model-status").textContent = "Qwen is ready on this device.";
        status("Local chat model ready.");
        if (pending) generate();
      } else if (data.type === "answer" && data.answer) {
        clearTimeout(timeout);
        setBusy(false);
        const generatedDraft = data.draftRequested && readDraft(data.answer);
        if (generatedDraft) {
          draft = generatedDraft;
          renderDraft();
          linkDraft(
            write(
              "assistant",
              "I drafted “" +
                draft.title +
                "”. Review the steps below and adjust them for your organisation.",
            ),
          );
        } else write("assistant", data.answer);
        status("Drafted with Qwen on this device. Review before using.");
        focusAnswer();
      } else
        stopModel(
          "The local model could not complete the request. You can retry in Tools.",
        );
    };
    worker.postMessage({ type: "load" });
  } catch {
    stopModel(
      "This browser could not start the local model. The built-in tools are available.",
    );
  }
}
function focusAnswer() {
  thread.lastElementChild?.scrollIntoView({ block: "nearest" });
}
function ask(text) {
  if (busy || !text.trim()) return;
  text = text.trim();
  thread
    .querySelectorAll(".enable-inline")
    .forEach((button) => button.remove());
  id("welcome").hidden = true;
  id("starters").hidden = true;
  document.querySelector(".thread-bar").hidden = false;
  status("");
  write("user", text);
  let result;
  try {
    result = workOn(text, draft);
  } catch (error) {
    result = { answer: error.message };
  }
  if (result.needsModel && ready) {
    generate();
    return;
  }
  if (result.needsModel) {
    const turn = node("div");
    turn.className = "turn assistant";
    turn.append(
      node(
        "p",
        "For an open-ended answer, enable the local chat model. It downloads about 545 MB once and uses the words you type here.",
      ),
    );
    const button = node("button", "Enable model and answer");
    button.type = "button";
    button.className = "enable-inline";
    button.addEventListener("click", () => {
      if (ready) {
        generate();
        button.remove();
        return;
      }
      if (worker) {
        pending = true;
        setBusy(true);
      } else loadModel(true);
      button.remove();
    });
    turn.append(button);
    thread.append(turn);
  } else {
    const turn = write("assistant", result.answer);
    if (result.records) {
      const link = node("a", "Open my records");
      link.href = "./books.html#activity";
      turn.append(link);
    }
    if (result.draft) {
      draft = result.draft;
      renderDraft();
      linkDraft(turn);
    }
  }
  focusAnswer();
}
id("prompt").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!busy) {
    const text = question.value;
    question.value = "";
    ask(text);
  }
});
question.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    id("prompt").requestSubmit();
  }
});
id("starters").addEventListener("click", (e) => {
  const button = e.target.closest("[data-question]");
  if (button) ask(button.dataset.question);
});
id("model-control").addEventListener("click", () =>
  worker ? stopModel("Local chat model is off.") : loadModel(),
);
id("new-task").addEventListener("click", () => {
  if (busy || pending) stopModel("Local chat model stopped.");
  thread.replaceChildren();
  history.length = 0;
  draft = null;
  renderDraft();
  status("");
  id("welcome").hidden = false;
  id("starters").hidden = false;
  document.querySelector(".thread-bar").hidden = true;
  question.value = "";
  question.focus();
});
id("export").addEventListener("click", async () => {
  if (!draft) return;
  const text = draftMarkdown(draft);
  const blob = new Blob([text], { type: "text/markdown" });
  const file = new File([blob], "askpaisa-working-draft.md", {
    type: blob.type,
  });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file] });
      return;
    } catch (error) {
      if (error.name === "AbortError") return;
    }
  }
  const url = URL.createObjectURL(blob);
  const link = node("a");
  link.href = url;
  link.download = file.name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
});
if (!window.Capacitor?.isNativePlatform() && "serviceWorker" in navigator)
  navigator.serviceWorker
    .register(new URL("./sw.js", import.meta.url))
    .catch(() => {});
