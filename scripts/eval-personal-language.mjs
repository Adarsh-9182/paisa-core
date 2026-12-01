import { readFile } from "node:fs/promises";
import { pipeline } from "@huggingface/transformers";
import { decodeReferences, matchIntent } from "../public/personal/intent-match.js";

const config = JSON.parse(await readFile(new URL("../public/personal/intent-vectors.json", import.meta.url), "utf8"));
const references = decodeReferences(config.references);
const encode = await pipeline("feature-extraction", process.env.PAISA_ENCODER_DIR || config.model,
  { revision: config.revision, dtype: "q8", device: "cpu" });
const cases = [
  ["cashflow", "How much cash did I receive and how much went out?"],
  ["spending", "What have I been using my salary for?"],
  ["compare", "Was my expenditure greater than the previous month?"],
  ["goals", "Can I keep up with the targets I have already set?"],
  ["budget", "After my regular bills, what is left over?"],
  ["savings", "How much would I have to put away each month to hit a target?"],
  ["emi", "How large would each installment of this loan be?"],
  ["cashflow", "कितनी रकम आई और कितनी रकम गई?"],
  ["spending", "मेरी तनख्वाह ज़्यादातर कहाँ खर्च हुई?"],
  ["compare", "इस माह का खर्च पिछले माह से कैसे अलग है?"],
  ["emi", "यदि उधार लूँ तो हर महीने कितनी किस्त देनी होगी?"],
  ["outside", "Predict tomorrow's football score"],
  ["outside", "Choose a share for me to buy today"],
];
let correct = 0;
for (const [expected, question] of cases) {
  const embedding = await encode(question, { pooling: "mean", normalize: true });
  const actual = matchIntent(embedding.data, references);
  embedding.dispose();
  if (actual === expected) correct++;
  else console.log(JSON.stringify({ expected, actual, question }));
}
await encode.dispose();
console.log(`${correct}/${cases.length} semantic intent checks matched. This small set covers English, Hindi and unsupported requests.`);
