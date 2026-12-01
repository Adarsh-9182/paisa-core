import { env, pipeline } from "./ml/transformers.min.js";
env.allowLocalModels = false;
env.backends.onnx.wasm.wasmPaths = new URL("./ml/", import.meta.url).href;
env.backends.onnx.wasm.numThreads = 1;
let generate;
self.onmessage = async ({ data }) => {
  try {
    if (data.type === "load") {
      generate = await pipeline(
        "text-generation",
        "onnx-community/Qwen2.5-0.5B-Instruct",
        {
          revision: "22942cb7d7ba4cc81bb4673549ca4d4614469b5e",
          dtype: "q8",
          device: "wasm",
          progress_callback: (p) => {
            if (p.status === "progress" && p.file?.endsWith(".onnx") && p.total)
              self.postMessage({
                type: "progress",
                percent: Math.floor((p.loaded / p.total) * 100),
              });
          },
        },
      );
      self.postMessage({ type: "ready" });
      return;
    }
    const system =
      "You are AskPaisa, a finance and ERP working assistant. Answer the user's actual task briefly in their language. Explain business processes and draft plans. You have no access to accounts, balances, documents or ERP actions. Never claim you inspected records or executed anything. Use only user-supplied facts. Label examples as hypothetical. For an ambiguous task ask a specific question. Never invent current tax rules or give a trading recommendation.";
    const format = data.draftRequested
      ? " Return a draft checklist as plain text. First line: a short title. Then 3 to 5 lines starting with '- ', each with one concrete action. Do not add an introduction or closing remarks."
      : "";
    const messages = [
      { role: "system", content: system + format },
      ...data.messages,
    ];
    const response = await generate(messages, {
      max_new_tokens: 190,
      do_sample: false,
      return_full_text: false,
    });
    const answer = response[0]?.generated_text?.at(-1)?.content?.trim();
    self.postMessage({
      type: "answer",
      answer,
      draftRequested: data.draftRequested,
    });
  } catch {
    self.postMessage({ type: "error" });
  }
};
