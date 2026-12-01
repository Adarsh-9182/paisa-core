import { answerQuestion } from "./finance.js";

const workflows = {
  close: {
    title: "Month-end close",
    steps: [
      "Agree the cut-off date, preparer and reviewer for each ledger.",
      "Reconcile bank and clearing accounts. Record each unresolved difference with an owner.",
      "Tie receivables and payables to the general ledger and review overdue items.",
      "Prepare accruals, prepayments and depreciation for review.",
      "Review the trial balance and investigate material movements before sign-off.",
      "Collect supporting schedules and approval, then lock the period in the ERP.",
    ],
  },
  approval: {
    title: "Purchase approval workflow",
    steps: [
      "Requester records the supplier, purpose, estimated cost and budget owner.",
      "Budget owner checks the request against the agreed budget.",
      "Route exceptions to an independent reviewer before issuing the purchase order.",
      "Match the invoice to the approved order and evidence of receipt.",
      "Record approval history and route payment to a separate authorised releaser.",
    ],
  },
  reconciliation: {
    title: "Bank reconciliation",
    steps: [
      "Choose the bank account, ledger account and statement period.",
      "Match receipts and payments using references, amounts and dates.",
      "Separate timing differences from fees, errors and duplicate postings.",
      "Draft adjustments with evidence for a reviewer.",
      "Tie the adjusted balances and retain the outstanding-item list.",
    ],
  },
  forecast: {
    title: "Cash-flow forecast",
    steps: [
      "Choose a weekly or monthly horizon and confirm the opening cash balance.",
      "Schedule expected collections by payment date and confidence.",
      "Schedule payroll, supplier payments, debt service and other outflows.",
      "Roll each closing balance into the next period and identify low points.",
      "Compare a base case with slower collections and document the assumptions.",
    ],
  },
  migration: {
    title: "ERP migration plan",
    steps: [
      "List the source systems, target modules and owners of each dataset.",
      "Map source fields, identifiers, currencies and posting dates to the new ERP.",
      "Define duplicate checks and required-field validation before importing.",
      "Run a trial import in a test company and reconcile counts and control totals.",
      "Rehearse sign-off, cutover and rollback with the finance team.",
    ],
  },
};

const terms = {
  "chart of accounts":
    "The chart of accounts is the organised list of account codes a business uses to classify postings. Each account belongs to a group such as assets, liabilities, equity, income or expenses. The general ledger holds the entries posted to those accounts.",
  "general ledger":
    "The general ledger collects journal postings by account. Finance teams use its account balances to prepare a trial balance and build financial statements.",
  "trial balance":
    "A trial balance lists the closing debit or credit balance of each ledger account at a point in time. The debit and credit totals should agree. A balanced total can still contain entries posted to the wrong accounts.",
  "balance sheet":
    "A balance sheet shows assets, liabilities and equity at a particular date. The relationship is assets = liabilities + equity.",
  "working capital":
    "Working capital is current assets minus current liabilities. It describes the short-term resources tied up in operations, including receivables and inventory as well as cash.",
  "accounts payable":
    "Accounts payable tracks amounts owed to suppliers for goods or services already received on credit. An approved supplier bill increases the payable and its payment clears it.",
  "accounts receivable":
    "Accounts receivable tracks amounts customers owe for credit sales. An invoice creates the receivable and the customer's payment clears it.",
  "double entry":
    "Double-entry accounting records each transaction with equal total debits and credits. For a cash payment of ordinary rent, the entry typically debits rent expense and credits cash.",
  erp: "An ERP system connects business processes through shared records. For example, an approved purchase can flow from an order to a receipt, a supplier invoice and a payment, with each stage linked for review.",
};

function makeDraft(kind, question) {
  const template = workflows[kind];
  const steps = template.steps.map((text) => ({
    text,
    done: false,
    owner: "",
  }));
  if (kind === "close" && /retail|inventory|shop|stock count/i.test(question)) {
    steps.splice(3, 0, {
      text: "Tie inventory valuation to the ledger and investigate stock-count differences.",
      done: false,
      owner: "",
    });
  }
  if (kind === "close" && /agency|services|consulting/i.test(question)) {
    steps.splice(3, 0, {
      text: "Review unbilled client work and deferred revenue against contract milestones.",
      done: false,
      owner: "",
    });
  }
  if (kind === "approval") {
    const rule = question.match(
      /\b(above|over|at least|up to|below)\s*(₹\s*[\d,]+(?:\.\d{1,2})?|(?:INR|Rs\.?)\s*[\d,]+(?:\.\d{1,2})?)(?:\s*(lakh|crore|thousand|k)\b)?/i,
    );
    if (rule)
      steps[2].text =
        "Require independent review for requests " +
        rule[0] +
        " before issuing the purchase order.";
  }
  return { kind, title: template.title, steps };
}

export function draftMarkdown(draft) {
  return (
    "# " +
    draft.title +
    "\n\n" +
    draft.steps
      .map(
        (s) =>
          "- [" +
          (s.done ? "x" : " ") +
          "] " +
          s.text +
          (s.owner ? " — " + s.owner : ""),
      )
      .join("\n") +
    "\n"
  );
}

export function readDraft(text) {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const items = lines
    .filter((line) => /^(?:[-*•]|\d+[.)])\s/.test(line))
    .slice(0, 10)
    .map((line) => ({
      text: line.replace(/^(?:[-*•]|\d+[.)])\s+/, "").replaceAll("**", ""),
      done: false,
      owner: "",
    }));
  if (items.length < 2) return null;
  const title = lines[0].replace(/^[#\s*]+|[:*]+$/g, "").slice(0, 100);
  return {
    kind: "custom",
    title: /^(?:[-•]|\d+[.)])\s/.test(title) ? "Working checklist" : title,
    steps: items,
  };
}

export function workOn(question, current) {
  const text = question.trim();
  if (!text)
    return { answer: "What finance or ERP task would you like to work on?" };
  if (current) {
    const edit =
      /^(?:please\s+)?(?:mark|check|complete|assign|reopen)\s+(?:step|item)?\s*(\d+)\b(.*)$/i.exec(
        text,
      );
    if (edit) {
      const position = Number(edit[1]) - 1;
      if (!current.steps[position])
        return {
          answer: "Choose a step from 1 to " + current.steps.length + ".",
        };
      const step = { ...current.steps[position] };
      if (/assign/i.test(edit[0])) {
        const owner = /^\s+to\s+(.+?)\s*[.!]?$/i.exec(edit[2])?.[1];
        if (!owner) return { answer: "Who should own step " + edit[1] + "?" };
        step.owner = owner.slice(0, 100);
      } else step.done = !/reopen|undone|incomplete|not done/i.test(edit[0]);
      const steps = current.steps.map((s, i) => (i === position ? step : s));
      return {
        answer: "Updated step " + edit[1] + " in your draft.",
        draft: { ...current, steps },
      };
    }
    const extra =
      /^(?:please\s+)?add (?:a |another )?(?:step|task)(?:\s+to|\s+for)?[\s:–-]+(.+)/i.exec(
        text,
      );
    if (extra)
      return {
        answer: "Added a step to your draft.",
        draft: {
          ...current,
          steps: [...current.steps, { text: extra[1], done: false, owner: "" }],
        },
      };
    if (
      /^(what.{0,6}next|next step|where (do|should) (we|i) start|what.{0,10}first)\b/i.test(
        text,
      )
    ) {
      const next = current.steps.find((s) => !s.done);
      return {
        answer: next
          ? "Next in your draft: " +
            next.text +
            (next.owner ? " Owner: " + next.owner + "." : "")
          : "Every step in the draft is checked off.",
      };
    }
    if (
      /^(export|download|copy|turn (it|this|that) into a checklist)/i.test(text)
    )
      return {
        answer:
          "Use Download draft below the checklist to save your steps, owners and progress as Markdown.",
      };
  }
  if (
    /\b(my|our)\b.{0,30}\b(balance|transactions|revenue|cash on hand|profit|spend(ing)?)\b|how much (did|have) (i|we) (spend|earn)/i.test(
      text,
    ) &&
    !/explain|how (do|can|should)|difference|plan|forecast|calculat(e|ion)\s+(using|from)/i.test(
      text,
    )
  ) {
    return {
      answer:
        "I can work from figures you type here. To look up an actual balance, I need the relevant records. You can open your own records separately.",
      records: true,
    };
  }
  if (
    /\b(post|book|pay|send|transfer|approve|lock)\b.{0,30}\b(our|my|this|the|₹)\b/i.test(
      text,
    ) &&
    !/how|draft|plan|workflow/i.test(text)
  )
    return {
      answer:
        "I can prepare the proposed action and its review steps here. Executing it requires a connected ERP and an authorised user.",
    };
  if (
    /\b(emi|loan)\b|ईएमआई/i.test(text) &&
    /₹|\bcalculate|\bestimate|%|\bEMI\b/i.test(text)
  )
    return { answer: answerQuestion("emi " + text, [], null) };
  if (
    /\b(save|saving[s]?|set aside)\b|बचत/i.test(text) &&
    /₹|\brupees|\blakh|\bcrore/i.test(text)
  )
    return { answer: answerQuestion("savings " + text, [], null) };
  if (/cash\s?flow/i.test(text) && /profit|accrual/i.test(text))
    return {
      answer:
        "Profit measures revenue earned minus expenses incurred over a period. Cash flow tracks money actually received and paid.\n\nFor example, completing work and invoicing a customer on credit can increase profit before the customer pays. When payment arrives, cash increases and the outstanding receivable falls. The collection itself does not create a second sale.",
    };
  if (
    /^(?:please )?(?:explain|define|what (?:is|are)|what.s|difference between|compare)\b/i.test(
      text,
    )
  ) {
    const words = text.toLowerCase().replaceAll("-", " ");
    const matched = Object.keys(terms).filter((term) => words.includes(term));
    if (
      matched.length &&
      !/workflow|implement|draft|my |our |for (me|my|our)/i.test(text)
    ) {
      return { answer: matched.map((term) => terms[term]).join("\n\n") };
    }
  }
  if (/three.way match/i.test(text) && /explain|what|why/i.test(text))
    return {
      answer:
        "Three-way matching checks the purchase order, receipt and supplier invoice before payment. The reviewer compares what was authorised, what arrived and what was billed. Differences in price or quantity go to an exception queue.",
    };
  if (/reconcil/i.test(text) && /what is|what.s|explain|why do/i.test(text))
    return {
      answer:
        "Bank reconciliation compares the bank statement with the cash ledger for the same period. Match the items that appear in both, then explain the rest. A payment recorded in the ledger before it clears the bank is one common timing difference.",
    };
  let kind;
  if (
    /month.?end|quarter.?end|clos(e|ing) (the )?(books|period)|financial clos(e|ing)/i.test(
      text,
    )
  )
    kind = "close";
  else if (/approvals?|procure.to.pay|purchase order workflow/i.test(text))
    kind = "approval";
  else if (/reconcil/i.test(text)) kind = "reconciliation";
  else if (/forecast|cash runway plan/i.test(text)) kind = "forecast";
  else if (/migrat|erp (implement|rollout)|implement.{0,15}erp/i.test(text))
    kind = "migration";
  if (kind) {
    const draft = makeDraft(kind, text);
    if (current?.kind === kind) {
      if (
        kind === "approval" &&
        draft.steps[2].text === workflows.approval.steps[2]
      )
        draft.steps[2] = current.steps[2];
      const revised = draft.steps.map(
        (step) =>
          current.steps.find((previous) => previous.text === step.text) ?? step,
      );
      const original = makeDraft(kind, "").steps;
      for (const step of current.steps) {
        if (
          !original.some((item) => item.text === step.text) &&
          !revised.some((item) => item.text === step.text) &&
          !(
            kind === "approval" &&
            step.text.startsWith("Require independent review")
          )
        )
          revised.push(step);
      }
      draft.steps = revised;
    }
    return {
      answer:
        "I drafted a " +
        draft.title.toLowerCase() +
        " checklist. You can assign an owner, add a step, or ask what comes next.",
      draft,
    };
  }
  return { needsModel: true };
}
