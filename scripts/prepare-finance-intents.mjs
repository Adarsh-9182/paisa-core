// Run after changing the supported intents. Set PAISA_ENCODER_DIR to use a local copy.
import { pipeline } from "@huggingface/transformers";
import { writeFile } from "node:fs/promises";
const model = "Xenova/paraphrase-multilingual-MiniLM-L12-v2";
const revision = "2c4055b12046f11709e9df2c122e59ffbdc2f900";
const examples = {
  categorize: ["Organize my unlabelled transactions.", "Use the labels I previously assigned to group similar payments.", "पुराने लेबल से नई प्रविष्टियों की श्रेणी सुझाओ।"],
  cashflow: ["How much came in and went out?", "What did I receive this month?", "What is my net cash flow?", "मेरे खाते में कितने पैसे आए?"],
  spending: ["Where did my salary go?", "Which categories cost me the most?", "Give me a breakdown of my expenses.", "इस महीने सबसे ज्यादा पैसा कहाँ गया?"],
  compare: ["Which month was more expensive?", "How did my spending change from last month?", "पिछले महीने से मेरे खर्च में कितना अंतर आया?"],
  goals: ["Am I on track with my goals?", "Does my budget cover all my targets?", "Can I afford my saved plans?", "क्या मेरे बजट से मेरे सभी लक्ष्य पूरे होंगे?"],
  budget: ["What is left after my planned bills?", "How much room is there in my monthly budget?", "मेरे तय खर्चों के बाद कितने पैसे बचेंगे?"],
  savings: ["How much should I set aside to reach my target?", "How much monthly to save five lakh in two years?", "मुझे अपने लक्ष्य के लिए हर महीने कितनी बचत करनी होगी?"],
  emi: ["How much will my fixed monthly loan payment be?", "Calculate the installment on a loan.", "मेरे ऋण की मासिक किस्त कितनी होगी?"],
  outside: ["Who will win the cricket match?", "Which stocks should I buy?", "Send money or pay my electricity bill.", "What is my bank account balance today?", "Tell me a joke."]
};
const encode = await pipeline("feature-extraction", process.env.PAISA_ENCODER_DIR || model, { revision, dtype: "q8", device: "cpu" });
const references = {};
for (const [intent, phrases] of Object.entries(examples)) {
  const vectors = await encode(phrases, { pooling: "mean", normalize: true });
  references[intent] = vectors.tolist().map(vector => Buffer.from(Int8Array.from(vector, x => Math.round(x * 127))).toString("base64"));
  vectors.dispose();
}
await writeFile(new URL("../public/personal/intent-vectors.json", import.meta.url), JSON.stringify({ model, revision, references }));
await encode.dispose();
