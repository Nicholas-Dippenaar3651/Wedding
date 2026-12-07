/* =================================================
   BEGROTING (budget): one card per item (e.g. the photographer) with five fields:
   Begroting, Koste, Reeds betaal, Uitstaande bedrag and Betaal teen, all filled in by hand.
   Outstanding > 0: the card is under Herinneringe (with the days left to pay it); otherwise
   under Betalingsgeskiedenis. Never in both. The wedding's cost is the Koste of all the items.
   Betaal: clears Reeds betaal and Uitstaande bedrag (Koste stays), so the card moves to the history.
   Signed-in editors only: the server never sends `budget` to anyone else.
   ================================================= */
const dueCards = document.getElementById("dueCards");
const paidCards = document.getElementById("paidCards");

const randFmt = new Intl.NumberFormat("af-ZA", { style: "currency", currency: "ZAR", minimumFractionDigits: 0, maximumFractionDigits: 2 });
const R = (n) => randFmt.format(n || 0);
const cents = (n) => Math.round(n * 100) / 100;
const isOpen = (b) => b.amount > 0; // still something to pay: a reminder
const byTitle = (a, b) => a.title.localeCompare(b.title, "af", { sensitivity: "base", numeric: true });

// whole days from today to an ISO date (negative: in the past)
function daysUntil(iso) {
  const [y, m, d] = iso.split("-").map(Number);
  const now = new Date();
  return Math.round((new Date(y, m - 1, d) - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 864e5);
}

function renderBudget() {
  const overview = document.getElementById("budgetOverview");
  if (!budget) {
    dueCards.replaceChildren();
    paidCards.replaceChildren();
    overview.replaceChildren();
    return;
  }
  // no search here (the search bar is hidden on this tab), so a search left over from another tab is ignored
  const items = budget.items;
  // both lists alphabetical
  const due = items.filter(isOpen).sort(byTitle);
  const paid = items.filter((b) => !isOpen(b)).sort(byTitle);
  const empty = (text) => el("div", { className: "empty", textContent: text });
  dueCards.replaceChildren(...(due.length ? due.map(budgetCard) : [empty("Alles is betaal 🎉")]));
  paidCards.replaceChildren(...(paid.length ? paid.map(budgetCard) : [empty("Nog niks ten volle betaal nie.")]));
  renderBudgetOverview(overview);
}

function renderBudgetOverview(box) {
  const sum = (field) => cents(budget.items.reduce((s, b) => s + (b[field] || 0), 0));
  const cost = sum("cost"); // the wedding's cost: Koste of all the items
  const due = sum("amount");
  const planned = sum("budget");
  const total = budget.total;
  const left = cents(total - cost);
  const stat = (value, label, cls = "") => el("div", { className: "stat " + cls }, el("b", { textContent: value }), el("span", { textContent: label }));
  // the bar: the wedding's cost as part of the total budget (or of itself, if it is more)
  const base = Math.max(total, cost) || 1;
  const bar = el("div", { className: "bbar", role: "img", "aria-label": `Koste is ${Math.round((cost / base) * 100)}% van die begroting` }, el("span", { className: "paid" }));
  bar.children[0].style.width = (cost / base) * 100 + "%";
  const totalBtn = el("button", { type: "button", className: "stat stat-btn", title: "Wysig die totale begroting", onclick: editTotal }, el("b", { textContent: R(total) }), el("span", {}, "totale begroting ", icon("pencil")));
  // filter(Boolean): replaceChildren() would print "null" for the note when it isn't needed
  const parts = [
    el("div", { className: "stat-for", textContent: "Begroting" }),
    totalBtn,
    stat(R(cost), "koste van die troue", "k-paid"),
    stat(R(due), "nog uitstaande", "k-due"),
    stat(R(Math.abs(left)), left < 0 ? "oor die begroting" : "nog beskikbaar", left < 0 ? "warn" : "good"),
    bar,
    planned > total && total > 0 ? el("p", { className: "bnote", textContent: `Die items is saam vir ${R(planned)} begroot: ${R(cents(planned - total))} meer as die totale begroting.` }) : null,
  ];
  box.replaceChildren(...parts.filter(Boolean));
}

function budgetCard(b) {
  const open = isOpen(b);
  const card = el("article", { className: "bcard " + (open ? "due" : "paid") });
  card.dataset.id = b.id;

  // over/under: the item's budget against its cost
  let diff = null;
  if (b.budget > 0 && b.cost > 0) {
    const d = cents(b.budget - b.cost);
    diff = el("span", { className: "bdiff " + (d < 0 ? "over" : d > 0 ? "under" : "even"), textContent: d < 0 ? `${R(-d)} oor begroting` : d > 0 ? `${R(d)} onder begroting` : "Op begroting" });
    diff.title = `Begroot ${R(b.budget)}, koste ${R(b.cost)}`;
  }

  const figure = (label, value, cls = "") => el("div", { className: "bfig " + cls }, el("span", { textContent: label }), el("b", { textContent: value }));
  const figures = el("div", { className: "bfigs" }, figure("Begroting", R(b.budget)), figure("Koste", R(b.cost)), figure("Reeds betaal", R(b.paid), "k-paid"), figure("Uitstaande bedrag", R(b.amount), "k-due"));

  // Betaal teen: the date, and on a reminder how many days are left
  let when;
  if (b.due) {
    const date = new Date(b.due + "T00:00").toLocaleDateString("af-ZA", { weekday: "short", day: "numeric", month: "long", year: "numeric" });
    if (open) {
      const n = daysUntil(b.due);
      const left = n < 0 ? `${-n} ${-n === 1 ? "dag" : "dae"} agterstallig` : n === 0 ? "vandag betaalbaar" : n === 1 ? "nog 1 dag" : `nog ${n} dae`;
      when = el("div", { className: "bdue" + (n < 0 ? " late" : n <= 14 ? " soon" : "") }, el("span", { className: "bdays", textContent: left }), el("span", {}, "Betaal teen ", el("b", { textContent: date })));
    } else when = el("div", { className: "bdue" }, el("span", {}, "Betaal teen ", el("b", { textContent: date })));
  } else when = el("div", { className: "bdue none", textContent: "Betaal teen: geen datum nie" });

  // only the parts that have something to show (append() would print "null" for the rest)
  const parts = [
    el(
      "div",
      { className: "bcard-top" },
      el("h3", { textContent: b.title }),
      el(
        "span",
        { className: "actions" },
        iconBtn("pencil", "Wysig", () => editBudgetItem(b)),
        iconBtn("x", "Verwyder", async () => (await ask(`Verwyder "${b.title}"?`)) && removeBudgetItem(b.id), "del"),
      ),
    ),
    figures,
    diff ? el("div", { className: "bcard-diff" }, diff) : null,
    when,
    open ? el("button", { type: "button", className: "btn small primary bpay", onclick: () => payItem(b) }, icon("check"), el("span", { textContent: "Betaal" })) : null,
  ];
  card.append(...parts.filter(Boolean));
  return card;
}

/* ---------------- saving ---------------- */
function saveBudget(item) {
  const i = budget.items.findIndex((x) => x.id === item.id);
  i < 0 ? budget.items.push(item) : (budget.items[i] = item);
  send({ op: "upsert", kind: "budget", item });
  renderBudget();
}
function removeBudgetItem(id) {
  budget.items = budget.items.filter((b) => b.id !== id);
  send({ op: "delete", kind: "budget", id });
  renderBudget();
}

/* ---------------- dialogs ---------------- */
// a small form in a modal; resolves with { name: value } or null when cancelled
// onInput(inputs, event): runs on every change, before the note, e.g. to fill in one field from others
function formDialog({ title, fields, submitLabel = "Stoor", note, onInput }) {
  return new Promise((resolve) => {
    const inputs = {};
    const values = () => Object.fromEntries(Object.entries(inputs).map(([k, i]) => [k, i.type === "number" ? (i.value === "" ? 0 : cents(Number(i.value))) : i.value.trim()]));
    const close = (v) => {
      ov.remove();
      resolve(v);
    };
    const rows = fields.map((f) => {
      const input = el("input", { type: f.type === "money" ? "number" : f.type || "text", value: f.value ?? "", required: !!f.required, name: f.name, id: "f-" + f.name });
      if (f.type === "money") Object.assign(input, { min: 0, step: "0.01", inputMode: "decimal", placeholder: "0" });
      inputs[f.name] = input;
      return el("label", { className: "field" }, el("span", { className: "field-label", textContent: f.label }), f.type === "money" ? el("span", { className: "money" }, el("i", { textContent: "R" }), input) : input, f.hint ? el("small", { textContent: f.hint }) : null);
    });
    const live = el("p", { className: "form-note", "aria-live": "polite" });
    const form = el(
      "form",
      {
        className: "modal-box form-dialog",
        role: "dialog",
        "aria-modal": "true",
        "aria-label": title,
        onsubmit: (e) => {
          e.preventDefault();
          close(values());
        },
      },
      el("h2", { textContent: title }),
      rows,
      note ? live : null,
      el("div", { className: "form-actions" }, el("button", { type: "button", className: "btn", textContent: "Kanselleer", onclick: () => close(null) }), el("button", { type: "submit", className: "btn primary", textContent: submitLabel })),
    );
    if (onInput) form.addEventListener("input", (e) => onInput(inputs, e));
    if (note) {
      const update = () => (live.textContent = note(values()) || "");
      form.addEventListener("input", update);
      update();
    }
    // braces matter: an onclick property that returns false cancels the click
    const ov = el(
      "div",
      {
        className: "modal",
        onclick: (e) => {
          if (e.target === ov) close(null);
        },
      },
      form,
    );
    ov.addEventListener("keydown", (e) => e.key === "Escape" && close(null));
    document.body.append(ov);
    form.querySelector("input")?.focus();
  });
}

const itemFields = (b = {}) => [
  { name: "title", label: "Item", value: b.title, required: true, hint: "Bv. Fotograaf" },
  { name: "budget", label: "Begroting", type: "money", value: b.budget ?? "" },
  { name: "cost", label: "Koste", type: "money", value: b.cost ?? "" },
  { name: "paid", label: "Reeds betaal", type: "money", value: b.paid ?? "" },
  { name: "amount", label: "Uitstaande bedrag", type: "money", value: b.amount ?? "" },
  { name: "due", label: "Betaal teen", type: "date", value: b.due || "" },
];
// where the card will show
const itemNote = ({ amount }) => (amount > 0 ? "Uitstaande bedrag meer as R0: wys onder Herinneringe." : "Geen uitstaande bedrag nie: wys in die Betalingsgeskiedenis (Reeds betaal en Uitstaande bedrag word R0).");
// Koste or Reeds betaal changed: Uitstaande bedrag is worked out (Koste - Reeds betaal); it can still be changed by hand
const fillOutstanding = (inputs, e) => {
  if (e.target !== inputs.cost && e.target !== inputs.paid) return;
  const n = (i) => (i.value === "" ? 0 : Number(i.value) || 0);
  inputs.amount.value = cents(Math.max(0, n(inputs.cost) - n(inputs.paid)));
};
// in the history (nothing outstanding) Reeds betaal and Uitstaande bedrag are always R0
const fromForm = (v) => ({ title: v.title, budget: v.budget, cost: v.cost, paid: v.amount > 0 ? v.paid : 0, amount: v.amount, due: v.due || null });

async function newBudgetItem() {
  const v = await formDialog({ title: "Nuwe item", fields: itemFields(), submitLabel: "Voeg by", note: itemNote, onInput: fillOutstanding });
  if (!v) return;
  saveBudget({ id: uid(), ...fromForm(v), seq: Date.now() });
}

async function editBudgetItem(b) {
  const v = await formDialog({ title: "Wysig item", fields: itemFields(b), note: itemNote, onInput: fillOutstanding });
  if (!v) return;
  saveBudget({ ...b, ...fromForm(v) });
}

// Betaal: only Reeds betaal and Uitstaande bedrag are cleared; Koste (and the rest) stays,
// and with nothing outstanding the card moves to the history
async function payItem(b) {
  if (!(await ask(`Merk "${b.title}" as betaal? Reeds betaal en Uitstaande bedrag word skoongemaak; Koste (${R(b.cost)}) bly.`, "Betaal"))) return;
  saveBudget({ ...b, paid: 0, amount: 0 });
  toast(`${b.title} is betaal en na die geskiedenis geskuif.`);
}

async function editTotal() {
  const v = await formDialog({ title: "Totale begroting", fields: [{ name: "total", label: "Hoeveel mag die troue altesaam kos?", type: "money", value: budget.total, required: true }] });
  if (!v) return;
  budget.total = v.total;
  send({ op: "set", kind: "budgetTotal", value: v.total });
  renderBudget();
}

document.getElementById("addDueBtn").addEventListener("click", newBudgetItem);
