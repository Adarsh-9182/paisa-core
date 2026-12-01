import { formatINR, mulRatio, parseINR } from "./money.js";

export const money = (value) => formatINR(value).replace(/\.00$/, "");

export function amount(input) {
  const text = String(input).trim();
  if (text.length > 24 || !/^₹?\s*(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d{1,2})?$/.test(text)) {
    throw new Error("Enter an amount in rupees with up to two decimal places.");
  }
  const value = parseINR(text);
  if (value > 100_000_000_000n) throw new Error("Enter an amount up to ₹1,00,00,00,000.");
  return value;
}

function months(input) {
  const result = Number(input);
  if (!Number.isSafeInteger(result) || result < 1 || result > 600) {
    throw new Error("Enter a duration of 1 to 600 whole months.");
  }
  return BigInt(result);
}

function rate(input) {
  const basisPoints = amount(input);
  if (basisPoints > 10_000n) throw new Error("Enter an annual rate from 0% to 100%.");
  return basisPoints;
}

export function calculate(kind, fields) {
  const principal = amount(fields.amount);
  if (kind === "budget") {
    return { value: principal - amount(fields.expenses), label: "Monthly balance", note: "Income minus expenses." };
  }
  const duration = months(fields.months);
  if (kind === "savings") {
    const saved = amount(fields.saved);
    const remaining = principal > saved ? principal - saved : 0n;
    return { value: (remaining + duration - 1n) / duration, label: "Save each month", note: `Includes ${money(saved)} already saved and assumes zero investment returns.` };
  }
  const interest = rate(fields.rate);
  const base = 120_000n;
  const growth = (base + interest) ** duration;
  const scale = base ** duration;
  if (kind === "emi") {
    const payment = interest === 0n ? mulRatio(principal, 1n, duration) : mulRatio(principal, interest * growth, base * (growth - scale));
    const total = interest === 0n ? principal : mulRatio(principal, duration * interest * growth, base * (growth - scale));
    return { value: payment, label: "Estimated monthly EMI", note: `${money(total)} total repayment including ${money(total - principal)} interest. Fixed rate, monthly payments and no fees.` };
  }
  if (kind === "growth") {
    const deposit = amount(fields.deposit);
    const value = interest === 0n ? principal + deposit * duration : mulRatio(principal * growth * interest + deposit * base * (growth - scale), 1n, scale * interest);
    return { value, label: "Projected balance", note: `Assumes a constant annual rate compounded monthly and deposits at the end of each month. Contributions total ${money(principal + deposit * duration)}.` };
  }
  throw new Error("Choose a supported calculator.");
}

export function summarize(entries) {
  return entries.reduce((summary, entry) => {
    const value = BigInt(entry.paise);
    if (value > 0n) summary.inflow += value;
    else {
      summary.outflow -= value;
      summary.categories[entry.category] = (summary.categories[entry.category] ?? 0n) - value;
    }
    return summary;
  }, { inflow: 0n, outflow: 0n, categories: Object.create(null) });
}

function questionAmount(text) {
  const matches = [...text.matchAll(/(?:₹\s*([\d,.]+)\s*(lakh|lac|crore|हज़ार|हजार|लाख|करोड़|thousand|k)?|([\d,.]+)\s*(lakh|lac|crore|हज़ार|हजार|लाख|करोड़|thousand|k|rupees?|रुपये|रुपए)(?![a-z]))/giu)];
  if (matches.length !== 1) return null;
  const [match] = matches;
  const unit = match[2] ?? match[4];
  const factor = { lakh: 100_000n, lac: 100_000n, लाख: 100_000n, crore: 10_000_000n, करोड़: 10_000_000n, thousand: 1_000n, k: 1_000n, हजार: 1_000n, हज़ार: 1_000n }[unit] ?? 1n;
  return money(amount((match[1] ?? match[3]).replace(/[.,]$/, "")) * factor);
}

export function answerQuestion(question, entries, profile) {
  const hindi = /[\u0900-\u097F]/u.test(question);
  const text = question.toLowerCase().replace(/[०-९]/g, (digit) => String(digit.charCodeAt(0) - 0x0966));
  const reply = (english, translated) => hindi ? translated : english;
  const durations = [...text.matchAll(/\b(\d+)\s*(months?\b|years?\b|महीन[ाेों]*|साल|वर्ष)/gu)];
  const duration = durations.length === 1 ? durations[0] : null;
  const annual = duration && /^(year|साल|वर्ष)/u.test(duration[2]);
  const term = duration && String(Number(duration[1]) * (annual ? 12 : 1));

  if (/\b(emi|loan)\b|ईएमआई|लोन|कर्ज़|कर्ज/u.test(text)) {
    const principal = questionAmount(text);
    const rates = [...text.matchAll(/(\d+(?:\.\d+)?)\s*%/g)];
    const monthlyRate = /%\s*(per month|monthly|प्रति माह)|\bmonthly (interest|rate)\b|मासिक ब्याज/u.test(text);
    const interest = rates.length === 1 && !monthlyRate ? rates[0][1] : null;
    if (principal && term && interest) {
      const result = calculate("emi", { amount: principal, months: term, rate: interest });
      return reply(`Estimated monthly EMI: ${money(result.value)}. ${result.note}`, `अनुमानित मासिक ईएमआई ${money(result.value)} है। ब्याज दर पूरी अवधि में स्थिर मानी गई है और शुल्क शामिल नहीं हैं।`);
    }
    return reply("Share the loan amount, annual rate and term, for example ‘EMI on ₹5 lakh at 9% for 3 years’.", "ऋण राशि, सालाना ब्याज दर और अवधि बताएं। उदाहरण: ₹5 लाख पर 9% की दर से 3 साल की ईएमआई।");
  }

  if (/\b(spend\w*|spent|statement|cash ?flow|summary|report)\b|खर्च|लेनदेन|रिपोर्ट/u.test(text)) {
    if (!entries.length) return reply("Add transactions or import a CSV to see the report for the selected month.", "चुने हुए महीने की रिपोर्ट देखने के लिए लेनदेन जोड़ें या CSV आयात करें।");
    const { inflow, outflow, categories } = summarize(entries);
    const biggest = Object.entries(categories).sort((a, b) => a[1] === b[1] ? 0 : a[1] > b[1] ? -1 : 1)[0];
    const totals = reply(`For the selected month, recorded inflows were ${money(inflow)} and outflows were ${money(outflow)}, for a net of ${money(inflow - outflow)}.`, `चुने हुए महीने में दर्ज कुल आवक ${money(inflow)} और जावक ${money(outflow)} रही। दोनों का अंतर ${money(inflow - outflow)} है।`);
    return biggest ? `${totals} ${reply(`Largest outflow category: ${biggest[0]} (${money(biggest[1])}).`, `सबसे बड़ी खर्च श्रेणी ${biggest[0]} (${money(biggest[1])}) रही।`)}` : totals;
  }

  if (/\b(save|saving\w*|goal)\b|बचा|बचत|लक्ष्य/u.test(text)) {
    const target = questionAmount(text);
    if (target && term) {
      const result = calculate("savings", { amount: target, months: term, saved: "0" });
      return reply(`To reach ${target} in ${term} months, set aside ${money(result.value)} each month. This assumes nothing saved so far and zero investment returns.`, `${term} महीनों में ${target} के लक्ष्य के लिए हर महीने ${money(result.value)} बचाएं। यह अनुमान शून्य शुरुआती बचत और शून्य निवेश रिटर्न पर आधारित है।`);
    }
    return reply("Share your target amount and timeframe, for example ‘Save ₹5 lakh in 24 months’.", "बचत का लक्ष्य और अवधि बताएं। उदाहरण: 24 महीनों में ₹5 लाख बचाने हैं।");
  }

  if (/\bbudget\b|बजट/u.test(text)) {
    if (!profile) return reply("Set your monthly income and expenses in Profile to check your budget.", "बजट देखने के लिए प्रोफ़ाइल में मासिक आय और खर्च भरें।");
    const result = calculate("budget", profile);
    return reply(`Your profile shows a planned monthly balance of ${money(result.value)} after expenses.`, `आपकी प्रोफ़ाइल के अनुसार खर्चों के बाद नियोजित मासिक शेष ${money(result.value)} है।`);
  }

  return reply("I can calculate a savings target or loan EMI, summarize recorded cash flow, or review the budget in your profile.", "मैं बचत का लक्ष्य और ईएमआई की गणना कर सकता हूँ, दर्ज आवक-जावक का सार बता सकता हूँ और आपका बजट देख सकता हूँ।");
}
