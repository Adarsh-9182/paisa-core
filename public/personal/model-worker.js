import { decodeReferences, matchIntent } from "./intent-match.js";
import { env, pipeline } from "./ml/transformers.min.js";

env.allowLocalModels = false;
env.backends.onnx.wasm.wasmPaths = new URL("./ml/", import.meta.url).href;
env.backends.onnx.wasm.numThreads = 1;
let encoder;
let references;

self.onmessage = async ({ data }) => {
  try {
    if (data.type === "load") {
      const response = await fetch(new URL("./intent-vectors.json", import.meta.url));
      if (!response.ok) throw Error("Missing intent references");
      const config = await response.json();
      references = decodeReferences(config.references);
      encoder = await pipeline("feature-extraction", config.model, { revision: config.revision, dtype: "q8", device: "wasm" });
      await encoder("ready", { pooling: "mean", normalize: true }).then(result => result.dispose());
      self.postMessage({ type: "ready" });
      return;
    }
    const embedding = await encoder(data.question, { pooling: "mean", normalize: true });
    const intent = matchIntent(embedding.data, references);
    embedding.dispose();
    self.postMessage({ type: "intent", intent });
  } catch {
    self.postMessage({ type: "error" });
  }
};
