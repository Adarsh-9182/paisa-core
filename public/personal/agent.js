import { amount, answerQuestion, calculate, money, summarize } from "./finance.js";

export function priorMonth(month) {
  const date = new Date(month + "-01T12:00:00Z");
  date.setUTCMonth(date.getUTCMonth() - 1);
  return date.toISOString().slice(0, 7);
}

const categories = ["Housing", "Food", "Transport", "Utilities", "Health", "Shopping", "Entertainment", "Debt", "Uncategorized", "Other"];
const categoryNames = {
  Housing: /\brent\b|किराया/u, Food: /food|grocer|dining|खान[ाे]|राशन/u,
  Transport: /commut|transport|यातायात/u, Health: /health|medical|स्वास्थ्य/u,
};
const unsupported = /\b(stock|crypto|bitcoin|tax|buy shares|transfer money|credit score|pay someone|net worth|bank balance|stock price|account number)\b|शेयर|टैक्स/u;
const historyPeriod = /last month|previous month|पिछले महीने|पिछला महीना/u;
export function localIntent(text, previous) {
  if (unsupported.test(text)) return "outside";
  if (/categoris|categoriz|classify|unlabel|uncategori|श्रेणी सुझा|वर्गीकरण/u.test(text)) return "categorize";
  if (/compar|change|increase|decrease|higher|lower|दो महीन|तुलना|बढ़|घट/u.test(text)) return "compare";
  if (/\b(emi|loan)\b|ईएमआई|कर्ज|लोन/u.test(text)) return "emi";
  if (/saved goals|my goals|on track|goal progress|afford my goal|मेरे लक्ष्य/u.test(text)) return "goals";
  if (/\bbudget\b|बजट/u.test(text)) return "budget";
  if (/\b(sav(e|ing)s?|goal)\b|बचा|बचत|लक्ष्य/u.test(text)) return "savings";
  if (/spend|spent|pay at|paid at|where.*(?:salary|money)|खर्च/u.test(text)) return "spending";
  if (/cash.?flow|money in|money out|inflows?|outflows?|\b(income|received|earned)\b|आवक|जावक|आमदनी/u.test(text)) return "cashflow";
  if (previous && /^(what about|and |पिछले|last month|show (me )?(the )?(rows|transactions))/u.test(text)) return previous;
  return null;
}

// Match only a prior user-assigned label on the same normalized narration
// and direction. Conflicting labels leave the row open for review.
export function categoryProposals(entries, month) {
  const byNarration = new Map();
  const keyFor = row => (BigInt(row.paise) < 0n ? "out:" : "in:") + row.description.trim().toLowerCase().replace(/\s+/g, " ");
  for (const entry of entries) {
    if (entry.category === "Uncategorized") continue;
    const key = keyFor(entry);
    const prior = byNarration.get(key);
    if (prior === undefined) byNarration.set(key, entry);
    else if (prior && prior.category !== entry.category) byNarration.set(key, null);
  }
  const proposed = [];
  for (const row of entries) {
    if (!row.date.startsWith(month + "-") || row.category !== "Uncategorized") continue;
    const source = byNarration.get(keyFor(row));
    if (source) proposed.push({ id: row.id, category: source.category, row, source });
  }
  return proposed;
}

export function runFinanceTool(intent, question, state, selectedMonth, lastCategory) {
  const text = question.toLowerCase();
  const hi = /[\u0900-\u097F]/u.test(text);
  const say = (en, hindi) => hi ? hindi : en;
  const result = (answer, rows = [], category = null) => ({ answer, rows, category, intent });
  if (intent === "budget") {
    if (!state.profile) return result(say("Set your planned monthly income and expenses in Profile to check your budget.", "बजट देखने के लिए प्रोफ़ाइल में मासिक आय और खर्च भरें।"));
    const balance = money(calculate("budget", state.profile).value);
    return result(say(`Your saved budget has monthly income of ${money(amount(state.profile.amount))} and expenses of ${money(amount(state.profile.expenses))}, leaving a planned balance of ${balance}.`,
      `आपके बजट की मासिक आय ${money(amount(state.profile.amount))}, खर्च ${money(amount(state.profile.expenses))} और नियोजित शेष ${balance} है।`));
  }
  if (intent === "emi" || intent === "savings") return result(answerQuestion(intent + " " + question, [], null));
  const explicitMonths = [...new Set(text.match(/\b\d{4}-(?:0[1-9]|1[0-2])\b/g) ?? [])];
  if (!explicitMonths.length && !/^\d{4}-(?:0[1-9]|1[0-2])$/.test(selectedMonth)) {
    return result(say("Choose a reporting month under Activity.", "Activity में रिपोर्टिंग महीना चुनें।"));
  }
  if (explicitMonths.length > 1 || /\byesterday|last week|this week|quarter|last year|this year|last \d+ months|पिछले साल/u.test(text)) {
    return result(say("Select one reporting month or enter it as YYYY-MM. I can compare it with the month immediately before it.", "एक रिपोर्टिंग महीना चुनें या YYYY-MM लिखें। मैं उसकी तुलना ठीक पिछले महीने से कर सकता हूँ।"));
  }
  const month = explicitMonths[0] ?? (intent !== "compare" && historyPeriod.test(text) ? priorMonth(selectedMonth) : selectedMonth);
  if (!explicitMonths.length && /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b|जनवरी|फ़रवरी|फरवरी|मार्च|अप्रैल|मई|जून|जुलाई|अगस्त|सितंबर|अक्टूबर|नवंबर|दिसंबर/u.test(text)) {
    return result(say("Enter the reporting month as YYYY-MM so I use the correct year.", "सही वर्ष चुनने के लिए रिपोर्टिंग महीना YYYY-MM के रूप में लिखें।"));
  }
  const before = priorMonth(month);
  const inMonth = m => state.entries.filter(entry => entry.date.slice(0, 7) === m);
  const rows = inMonth(month);
  const category = categories.find(c => new RegExp("\\b" + c + "\\b", "i").test(text) || categoryNames[c]?.test(text))
    ?? (/^(what about|and |last month|पिछले)/u.test(text) ? lastCategory : null);
  const merchant = /(?:spent|spend|paid|pay|spending).*?\b(?:at|with)\s+(?!(?:the )?(?:last|previous|prior|this) month\b|\d{4}-\d{2}\b)(.+?)(?:\s+(?:in \d{4}|this month|last month|with (?:the )?(?:last|previous|prior) month)|[?!.]|$)/u.exec(text)?.[1]?.trim();
  const expenses = list => list.filter(row => BigInt(row.paise) < 0n && row.category !== "Transfers" && (!category || row.category === category) && (!merchant || row.description.toLowerCase().includes(merchant)));
  const missing = m => say(`There are no recorded transactions for ${m}. Add a transaction or import that month's bank CSV under Activity.`,
    `${m} के लिए कोई लेनदेन दर्ज नहीं है। Activity में लेनदेन जोड़ें या उस महीने की बैंक CSV आयात करें।`);
  if (intent === "categorize") {
    if (!rows.length) return result(missing(month));
    const proposals = categoryProposals(state.entries, month);
    if (!proposals.length) return result(say("No prior labels match an uncategorized row this month. Choose a category for a transaction under Activity, then ask again when the same description appears.",
      "इस महीने किसी बिना श्रेणी वाले लेनदेन के लिए पुराना लेबल नहीं मिला। Activity में श्रेणी चुनें और वही विवरण दोबारा आने पर फिर पूछें।"));
    return { ...result(say("I found matching descriptions and directions in transactions you previously labelled. Review each suggested change below.", "पहले दिए गए लेबल के आधार पर ये सुझाव मिले। लागू करने से पहले जाँचें।")), proposals, month };
  }
  if (intent === "cashflow") {
    if (!rows.length) return result(missing(month));
    const { inflow, outflow } = summarize(rows);
    return result(say(`${month} · Money in ${money(inflow)}, money out ${money(outflow)}, net movement ${money(inflow - outflow)} across ${rows.length} recorded transactions. Transfers are included.`,
      `${month} · ${rows.length} दर्ज लेनदेन में आवक ${money(inflow)}, जावक ${money(outflow)}, शुद्ध अंतर ${money(inflow - outflow)} है। ट्रांसफ़र शामिल हैं।`), rows);
  }
  if (intent === "spending" || intent === "compare") {
    if (!rows.length) return result(missing(month));
    const currentRows = expenses(rows);
    const current = summarize(currentRows);
    const label = merchant ?? category ?? say("Spending", "खर्च");
    if (intent === "compare") {
      const earlier = inMonth(before);
      if (!earlier.length) return result(missing(before));
      const earlierRows = expenses(earlier);
      const previous = summarize(earlierRows);
      const difference = current.outflow - previous.outflow;
      const names = new Set([...Object.keys(current.categories), ...Object.keys(previous.categories)]);
      const changes = [...names].map(name => [name, (current.categories[name] ?? 0n) - (previous.categories[name] ?? 0n)]);
      const magnitude = delta => delta < 0n ? -delta : delta;
      changes.sort((a,b) => magnitude(a[1]) > magnitude(b[1]) ? -1 : magnitude(a[1]) < magnitude(b[1]) ? 1 : 0);
      const largest = changes[0];
      const driver = largest?.[1] && !category && !merchant
        ? say(" Largest category change: ", " सबसे बड़ा श्रेणी बदलाव: ") + largest[0] + " (" + money(largest[1]) + ")." : "";
      return result(say(`${label} was ${money(current.outflow)} in ${month} and ${money(previous.outflow)} in ${before}. The change was ${money(difference)}. Based on entered or imported rows, excluding marked transfers.`,
        `${label}: ${month} में ${money(current.outflow)} और ${before} में ${money(previous.outflow)}। अंतर ${money(difference)} है। चिह्नित ट्रांसफ़र शामिल नहीं हैं।`) + driver, [...currentRows, ...earlierRows], category);
    }
    const breakdown = Object.entries(current.categories).sort((a,b) => a[1] > b[1] ? -1 : a[1] < b[1] ? 1 : 0)
      .slice(0,3).map(([name, value]) => name + " " + money(value)).join(", ");
    return result(say(`${month} · ${label} totaled ${money(current.outflow)} across ${currentRows.length} recorded outflows, excluding marked transfers.`,
      `${month} · ${currentRows.length} दर्ज खर्चों का योग ${money(current.outflow)} है। चिह्नित ट्रांसफ़र शामिल नहीं हैं।`) + (breakdown && !category ? " " + breakdown + "." : ""), currentRows, category);
  }
  if (intent === "goals") {
    if (!state.goals.length) return result(say("Save a goal with its target, amount already saved, and months remaining under Plan.", "Plan में लक्ष्य, मौजूदा बचत और बचे महीनों को दर्ज करें।"));
    const plans = state.goals.map(g => ({ name: g.name, monthly: calculate("savings", g).value }));
    const total = plans.reduce((n,g) => n + g.monthly, 0n);
    let answer = plans.map(g => g.name + " · " + money(g.monthly) + say("/month", "/माह")).join("\n");
    answer += say(`\nYour saved goals require ${money(total)} per month assuming zero returns.`, `\nशून्य रिटर्न मानकर लक्ष्यों के लिए हर महीने ${money(total)} चाहिए।`);
    if (!state.profile) return result(answer + say(" Add your monthly budget under Profile to check affordability.", " क्षमता जाँचने के लिए Profile में मासिक बजट जोड़ें।"));
    const available = amount(state.profile.amount) - amount(state.profile.expenses);
    return result(answer + say(` Your planned monthly income minus expenses is ${money(available)}. After these goals, the planned balance is ${money(available - total)}.`,
      ` आपके बजट में खर्चों के बाद ${money(available)} और लक्ष्यों के बाद ${money(available - total)} बचते हैं।`));
  }
  return result(say("I can review recorded spending, compare two adjacent months, check a saved goal against your budget, or calculate a savings target or loan EMI. Which would you like?",
    "मैं दर्ज खर्च, दो महीनों की तुलना, बचत लक्ष्य, बजट या लोन की ईएमआई देख सकता हूँ। आप क्या जाँचना चाहते हैं?"));
}
