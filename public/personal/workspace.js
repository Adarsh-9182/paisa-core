import { parseStatementCsv } from "./bank-import.js";
import { amount, calculate, money, summarize } from "./finance.js";

import { categoryProposals, localIntent, runFinanceTool } from "./agent.js";
import { languageModel } from "./language-model.js";

const byId = (id) => document.getElementById(id);
const storageKey = "askpaisa:personal:v1";
const spendingCategories = ["Uncategorized", "Housing", "Food", "Transport", "Utilities", "Health", "Shopping", "Entertainment", "Debt", "Transfers", "Other"];
const incomeCategories = ["Uncategorized", "Salary", "Other income", "Transfers"];
const calculators = {
  savings: [["amount", "Savings target (₹)"], ["saved", "Already saved (₹)"], ["months", "Months"]],
  emi: [["amount", "Loan principal (₹)"], ["rate", "Annual rate (%)"], ["months", "Months"]],
  growth: [["amount", "Starting balance (₹)"], ["deposit", "Monthly deposit (₹)"], ["rate", "Annual rate (%)"], ["months", "Months"]],
  budget: [["amount", "Monthly income (₹)"], ["expenses", "Monthly expenses (₹)"]],
};

const entryForm = byId("entry");
const profileForm = byId("profile-form");
const monthInput = byId("report-month");
const calculatorKind = byId("calculator-kind");
const statementInput = byId("statement");
const goalForm = byId("goal-form");
let state = { entries: [], profile: null, goals: [] };
let pendingImport = [];
let editingGoal = null;

// The installed app keeps its workspace across launches. The web workspace
// remains scoped to its tab. Both storage APIs may throw in private modes.
const workspaceStorage = () => document.documentElement.hasAttribute("data-mobile-app")
  ? localStorage : sessionStorage;

try {
  const saved = JSON.parse(workspaceStorage().getItem(storageKey));
  if (saved && Array.isArray(saved.entries)) state = { ...state, ...saved };
} catch {
  // The workspace still runs in memory when browser storage is unavailable.
}

function save(next) {
  state = next;
  try {
    workspaceStorage().setItem(storageKey, JSON.stringify(state));
    return "";
  } catch {
    return " Browser storage is unavailable or full. Changes are kept until you reload.";
  }
}

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function setStatus(id, message, error = false) {
  const element = byId(id);
  element.textContent = message;
  element.toggleAttribute("data-error", error);
}

function categoryOptions(isIncome) {
  return (isIncome ? incomeCategories : spendingCategories).map((category) => new Option(category, category));
}

function makeRow(values) {
  const row = node("tr");
  for (const value of values) row.append(node("td", value));
  return row;
}

const visibleEntries = () => state.entries.filter((entry) => entry.date.slice(0, 7) === monthInput.value);

function renderActivity() {
  const entries = visibleEntries().sort((a, b) => b.date.localeCompare(a.date));
  const { inflow, outflow, categories } = summarize(entries);
  byId("inflow").textContent = entries.length ? money(inflow) : "—";
  byId("outflow").textContent = entries.length ? money(outflow) : "—";
  byId("balance").textContent = entries.length ? money(inflow - outflow) : "—";
  byId("balance").classList.toggle("negative", inflow < outflow);
  byId("empty-entries").hidden = entries.length > 0;
  byId("transaction-table").hidden = entries.length === 0;

  byId("entries").replaceChildren(...entries.map((entry, position) => {
    const row = makeRow([entry.date, entry.description]);
    const value = BigInt(entry.paise);
    const category = node("select");
    category.setAttribute("aria-label", `Category for ${entry.description}`);
    category.replaceChildren(...categoryOptions(value > 0n));
    category.value = entry.category;
    category.addEventListener("change", () => {
      const entries = state.entries.map((item) => item.id === entry.id ? { ...item, category: category.value } : item);
      const warning = save({ ...state, entries });
      renderActivity();
      setStatus("entry-status", `Category updated.${warning}`);
      byId("entries").querySelectorAll("select")[position]?.focus();
    });
    const categoryCell = node("td");
    categoryCell.append(category);
    const remove = node("button", "Remove", "secondary");
    remove.type = "button";
    remove.setAttribute("aria-label", `Remove ${entry.description}`);
    remove.addEventListener("click", () => {
      const warning = save({ ...state, entries: state.entries.filter((item) => item.id !== entry.id) });
      renderActivity();
      setStatus("entry-status", `Transaction removed.${warning}`);
      monthInput.focus();
    });
    const removeCell = node("td");
    removeCell.append(remove);
    row.append(categoryCell, node("td", money(value), "amount"), removeCell);
    return row;
  }));

  const orderedCategories = Object.entries(categories).sort((a, b) => a[1] === b[1] ? a[0].localeCompare(b[0]) : a[1] > b[1] ? -1 : 1);
  byId("empty-categories").hidden = orderedCategories.length > 0;
  byId("categories").replaceChildren(...orderedCategories.map(([category, value]) => {
    const row = node("li");
    const meter = node("meter");
    meter.max = 100;
    meter.value = Number(value * 100n / outflow);
    meter.setAttribute("aria-label", `${category} share of money out`);
    row.append(node("span", category), node("strong", money(value)), meter);
    return row;
  }));
}

function refreshCategories() {
  byId("entry-category").replaceChildren(...categoryOptions(entryForm.elements.direction.value === "in"));
}

const dateParts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
const indiaDate = Object.fromEntries(dateParts.map(({ type, value }) => [type, value]));
const today = `${indiaDate.year}-${indiaDate.month}-${indiaDate.day}`;
monthInput.value = today.slice(0, 7);
entryForm.elements.date.value = today;
monthInput.addEventListener("change", renderActivity);
entryForm.elements.direction.addEventListener("change", refreshCategories);
entryForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(entryForm));
  try {
    const value = amount(fields.amount);
    const description = fields.description.trim();
    if (value === 0n || !description) throw new Error("Enter a description and an amount greater than zero.");
    const entry = {
      id: crypto.randomUUID(), date: fields.date, description, category: fields.category,
      paise: String(fields.direction === "in" ? value : -value),
    };
    const warning = save({ ...state, entries: [...state.entries, entry] });
    monthInput.value = fields.date.slice(0, 7);
    entryForm.reset();
    entryForm.elements.date.value = fields.date;
    refreshCategories();
    renderActivity();
    setStatus("entry-status", `Transaction added.${warning}`);
  } catch (error) {
    setStatus("entry-status", error.message, true);
  }
});

statementInput.addEventListener("change", async () => {
  const file = statementInput.files[0];
  const preview = byId("import-preview");
  const confirm = byId("confirm-import");
  pendingImport = [];
  preview.hidden = true;
  setStatus("import-status", "");
  if (!file) return;
  try {
    if (!file.name.toLowerCase().endsWith(".csv") || file.size > 1_000_000) throw new Error("Choose a CSV file under 1 MB.");
    const text = await file.text();
    if (file !== statementInput.files[0]) return;
    const result = parseStatementCsv(text);
    if (result.lines.length > 2000) throw new Error("Import up to 2,000 transactions per file.");
    const existing = new Set(state.entries.map((entry) => entry.importKey));
    const occurrences = new Map();
    let duplicates = 0;
    for (const row of result.lines) {
      if (row.amount === 0n) continue;
      const key = JSON.stringify([row.date, row.description, String(row.amount), row.reference]);
      const occurrence = (occurrences.get(key) ?? 0) + 1;
      occurrences.set(key, occurrence);
      const importKey = JSON.stringify([key, occurrence]);
      if (existing.has(importKey)) {
        duplicates += 1;
        continue;
      }
      pendingImport.push({ id: crypto.randomUUID(), date: row.date, description: row.description, paise: String(row.amount), category: "Uncategorized", importKey });
    }
    byId("import-rows").replaceChildren(...pendingImport.map((entry) => makeRow([entry.date, entry.description, money(BigInt(entry.paise))])));
    byId("rejected-rows").replaceChildren(...result.rejected.map((row) => node("li", `Row ${row.line}: ${row.reason}`)));
    confirm.disabled = pendingImport.length === 0;
    const dateNotice = result.dateConventionProven ? "" : " Date order was inferred. Check the dates before importing.";
    setStatus("import-status", `${pendingImport.length} ready, ${duplicates} already imported, ${result.rejected.length} rejected. Date order: ${result.dateConvention}.${dateNotice}`);
    preview.hidden = false;
  } catch (error) {
    if (file === statementInput.files[0]) setStatus("import-status", error.message, true);
  }
});

byId("confirm-import").addEventListener("click", () => {
  if (pendingImport.length === 0) return;
  const count = pendingImport.length;
  const latest = pendingImport.reduce((date, entry) => entry.date > date ? entry.date : date, "");
  const warning = save({ ...state, entries: [...state.entries, ...pendingImport] });
  monthInput.value = latest.slice(0, 7);
  pendingImport = [];
  statementInput.value = "";
  byId("import-preview").hidden = true;
  renderActivity();
  setStatus("import-status", `Imported ${count} ${count === 1 ? "transaction" : "transactions"}.${warning}`);
});

function setCalculatorFields() {
  byId("calculation").replaceChildren();
  byId("calculator-fields").replaceChildren(...calculators[calculatorKind.value].map(([name, caption]) => {
    const label = node("label", caption);
    const field = node("input");
    field.name = name;
    field.value = calculatorKind.value === "budget" ? state.profile?.[name] ?? "" : "";
    field.inputMode = name === "months" ? "numeric" : "decimal";
    field.maxLength = 24;
    field.required = true;
    label.append(field);
    return label;
  }));
}

calculatorKind.addEventListener("change", setCalculatorFields);
byId("calculator").addEventListener("submit", (event) => {
  event.preventDefault();
  const output = byId("calculation");
  try {
    const fields = Object.fromEntries(new FormData(event.currentTarget));
    const result = calculate(calculatorKind.value, fields);
    output.replaceChildren(node("strong", result.label), node("output", money(result.value)), node("p", result.note));
  } catch (error) {
    output.replaceChildren(node("p", error.message, "negative"));
  }
});

profileForm.addEventListener("submit", (event) => {
  event.preventDefault();
  try {
    const fields = Object.fromEntries(new FormData(profileForm));
    const profile = { amount: money(amount(fields.amount)), expenses: money(amount(fields.expenses)) };
    const warning = save({ ...state, profile });
    if (calculatorKind.value === "budget") setCalculatorFields();
    setStatus("profile-status", `Profile saved.${warning}`);
  } catch (error) {
    setStatus("profile-status", error.message, true);
  }
});
byId("clear-profile").addEventListener("click", () => {
  const warning = save({ ...state, profile: null });
  profileForm.reset();
  if (calculatorKind.value === "budget") setCalculatorFields();
  setStatus("profile-status", `Profile cleared.${warning}`);
});

function resetGoalForm() {
  editingGoal = null;
  goalForm.reset();
  byId("save-goal").textContent = "Save goal";
  byId("cancel-goal").hidden = true;
}

function renderGoals() {
  byId("goal-list").replaceChildren(...state.goals.map((goal) => {
    const item = node("li");
    const result = calculate("savings", goal);
    const saved = amount(goal.saved);
    const target = amount(goal.amount);
    const progress = node("meter");
    progress.max = 100;
    progress.value = saved >= target ? 100 : Number(saved * 100n / target);
    progress.setAttribute("aria-label", `Progress for ${goal.name}`);
    const actions = node("div", undefined, "actions");
    const edit = node("button", "Edit", "secondary");
    edit.type = "button";
    edit.setAttribute("aria-label", `Edit ${goal.name}`);
    edit.addEventListener("click", () => {
      editingGoal = goal.id;
      for (const field of ["name", "amount", "saved", "months"]) goalForm.elements[field].value = goal[field];
      byId("save-goal").textContent = "Update goal";
      byId("cancel-goal").hidden = false;
      goalForm.elements.name.focus();
    });
    const remove = node("button", "Remove", "secondary");
    remove.type = "button";
    remove.setAttribute("aria-label", `Remove ${goal.name}`);
    remove.addEventListener("click", () => {
      const warning = save({ ...state, goals: state.goals.filter((item) => item.id !== goal.id) });
      if (editingGoal === goal.id) resetGoalForm();
      renderGoals();
      setStatus("goal-status", `Goal removed.${warning}`);
      goalForm.elements.name.focus();
    });
    actions.append(edit, remove);
    const progressLabel = `${money(saved)} saved of ${money(target)}`;
    const monthly = saved >= target ? "Goal reached" : `${money(result.value)} per month for ${goal.months} ${goal.months === "1" ? "month" : "months"} at zero assumed return`;
    item.append(node("strong", goal.name), node("p", progressLabel), progress, node("p", monthly), actions);
    return item;
  }));
}

goalForm.addEventListener("submit", (event) => {
  event.preventDefault();
  try {
    const fields = Object.fromEntries(new FormData(goalForm));
    const name = fields.name.trim();
    if (!name || amount(fields.amount) === 0n) throw new Error("Enter a goal name and a target greater than zero.");
    calculate("savings", fields);
    const goal = { ...fields, name, id: editingGoal ?? crypto.randomUUID() };
    const goals = editingGoal ? state.goals.map((item) => item.id === editingGoal ? goal : item) : [...state.goals, goal];
    const warning = save({ ...state, goals });
    resetGoalForm();
    renderGoals();
    setStatus("goal-status", `Goal saved.${warning}`);
  } catch (error) {
    setStatus("goal-status", error.message, true);
  }
});
byId("cancel-goal").addEventListener("click", () => {
  resetGoalForm();
  setStatus("goal-status", "");
  goalForm.elements.name.focus();
});

const classify = languageModel(byId("enable-model"), byId("model-status"));
let previous = null;
let answering = false;

async function ask(question) {
  if (!question || answering) return;
  answering = true;
  const controls = document.querySelectorAll("#ask button, [data-prompt]");
  controls.forEach(button => { button.disabled = true; });
  const thread = byId("thread");
  thread.append(node("p", question, "message"));
  const block = node("div", undefined, "answer");
  thread.append(block);
  const selected = monthInput.value;
  try {
    const known = localIntent(question.toLowerCase(), previous?.intent);
    const intent = known ?? await classify(question) ?? "outside";
    const result = runFinanceTool(intent, question, state, selected, previous?.category);
    previous = { intent: result.intent, category: result.category };
    block.append(node("p", result.answer, "reply"));
    if (result.proposals?.length) {
      const choices = new Map();
      const review = node("div", undefined, "category-review");
      for (const item of result.proposals) {
        const label = node("label");
        const choice = node("input");
        choice.type = "checkbox";
        choice.checked = true;
        label.append(choice, document.createTextNode(item.row.date + " · " + item.row.description + " · " + money(BigInt(item.row.paise)) + " → " + item.category + " (matches " + item.source.date + ")"));
        review.append(label);
        choices.set(item.id, { choice, category: item.category });
      }
      const apply = node("button", "Apply selected labels", "secondary");
      apply.type = "button";
      apply.addEventListener("click", () => {
        const accepted = new Map();
        for (const fresh of categoryProposals(state.entries, result.month)) {
          const option = choices.get(fresh.id);
          if (option?.choice.checked && option.category === fresh.category) accepted.set(fresh.id, fresh.category);
        }
        const entries = state.entries.map(row => accepted.has(row.id) ? { ...row, category: accepted.get(row.id) } : row);
        const warning = save({ ...state, entries });
        renderActivity();
        review.replaceChildren(node("p", "Updated " + accepted.size + " transaction labels." + warning, "reply"));
      }, { once: true });
      review.append(apply);
      block.append(review);
    }
    if (result.rows.length) {
      const details = node("details");
      details.append(node("summary", "View " + result.rows.length + " source transactions"));
      const list = node("ul");
      // Users can inspect the full set without creating thousands of elements on each chat turn.
      details.addEventListener("toggle", () => {
        if (details.open && !list.childElementCount) {
          for (const row of result.rows) list.append(node("li", row.date + " · " + row.description + " · " + money(BigInt(row.paise))));
        }
      });
      details.append(list);
      block.append(details);
    }
  } catch (error) {
    block.append(node("p", error.message, "reply"));
  } finally {
    thread.scrollTop = thread.scrollHeight;
    controls.forEach(button => { button.disabled = false; });
    answering = false;
  }
}

byId("ask").addEventListener("submit", (event) => {
  event.preventDefault();
  const question = byId("question");
  ask(question.value.trim());
  question.value = "";
});
document.querySelectorAll("[data-prompt]").forEach((button) => {
  button.addEventListener("click", () => ask(button.dataset.prompt));
});

if (state.profile) {
  profileForm.elements.amount.value = state.profile.amount;
  profileForm.elements.expenses.value = state.profile.expenses;
}
refreshCategories();
setCalculatorFields();
renderActivity();
renderGoals();
