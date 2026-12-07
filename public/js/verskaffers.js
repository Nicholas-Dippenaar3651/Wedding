/* =================================================
   VERSKAFFERS: the suppliers and the items each one brings, how many, whether we have
   received them and whether the supplier has collected them again.
   Everyone can see the page and tick items as received or collected; signing in is
   needed to add, change or remove suppliers and items.
   ================================================= */
const supplierListEl = document.getElementById("supplierList");
let focusSupplierAdd = null; // supplier id whose "new item" box gets the focus after the next render
const byName = (a, b) => a.name.localeCompare(b.name, "af", { sensitivity: "base", numeric: true });

function renderSuppliers() {
  const list = [...suppliers].sort(byName);
  supplierListEl.replaceChildren(...(list.length ? list.map(supplierCard) : [el("div", { className: "empty", textContent: canEdit() ? "Nog geen verskaffers nie. Kies Nuwe verskaffer om te begin." : "Nog geen verskaffers nie." })]));
  renderSupplierOverview(list);
  if (focusSupplierAdd) {
    supplierListEl.querySelector(`.supplier[data-id="${focusSupplierAdd}"] .sitem-add input`)?.focus();
    focusSupplierAdd = null;
  }
}

function supplierCard(v) {
  const n = v.items.length;
  const got = v.items.filter((i) => i.received).length;
  const back = v.items.filter((i) => i.collected).length;
  const card = el("article", { className: "supplier" + (n && back === n ? " done" : "") });
  card.dataset.id = v.id;

  const head = el(
    "div",
    { className: "supplier-top" },
    el("h3", { textContent: v.name }),
    el(
      "span",
      { className: "actions" },
      iconBtn("pencil", "Wysig verskaffer", () => editSupplier(v)),
      iconBtn("x", "Verwyder verskaffer", async () => (await ask(`Verwyder "${v.name}" en al sy items?`)) && removeSupplier(v.id), "del"),
    ),
  );
  const summary = n ? el("p", { className: "supplier-sum", textContent: `${got} van ${n} ontvang · ${back} van ${n} afgehaal` }) : null;

  const tick = (i, field, label) => {
    const cb = el("input", { type: "checkbox", className: "tick", checked: i[field], "aria-label": `${i.name}: ${label}` });
    cb.addEventListener("change", () => setSupplierTick(v.id, i.id, field, cb.checked));
    return el("td", { className: "c-tick" }, cb);
  };
  const table = n
    ? el(
        "table",
        { className: "sitems" },
        el(
          "thead",
          {},
          el("tr", {}, el("th", { textContent: "Item" }), el("th", { className: "c-qty", textContent: "Hoeveel" }), el("th", { className: "c-tick", textContent: "Ontvang" }), el("th", { className: "c-tick", textContent: "Afgehaal" }), el("th", { className: "c-act edit-only" })),
        ),
        el(
          "tbody",
          {},
          v.items.map((i) =>
            el(
              "tr",
              { className: i.collected ? "done" : "" },
              el("td", { className: "c-name", textContent: i.name }),
              el("td", { className: "c-qty", textContent: i.qty }),
              tick(i, "received", "ontvang"),
              tick(i, "collected", "afgehaal"),
              el("td", { className: "c-act edit-only" }, el("span", { className: "actions" }, iconBtn("pencil", `Wysig ${i.name}`, () => editSupplierItem(v, i)), iconBtn("x", `Verwyder ${i.name}`, async () => (await ask(`Verwyder "${i.name}"?`)) && removeSupplierItem(v, i.id), "del"))),
            ),
          ),
        ),
      )
    : el("p", { className: "supplier-empty", textContent: "Nog geen items nie." });

  // add an item: name and how many, straight on the card (signed in only)
  const name = el("input", { className: "edit", placeholder: "Nuwe item, bv. Stoele", "aria-label": `Nuwe item vir ${v.name}`, required: true });
  const qty = el("input", { className: "edit", type: "number", min: 0, step: 1, value: 1, inputMode: "numeric", "aria-label": "Hoeveel" });
  const add = el(
    "form",
    {
      className: "sitem-add edit-only",
      onsubmit: (e) => {
        e.preventDefault();
        if (!name.value.trim()) return name.focus();
        focusSupplierAdd = v.id;
        saveSupplier({ ...v, items: [...v.items, { id: uid(), name: name.value.trim(), qty: qtyOf(qty.value), received: false, collected: false }] });
      },
    },
    name,
    qty,
    el("button", { type: "submit", className: "btn small primary" }, icon("plus"), el("span", { textContent: "Voeg by" })),
  );

  card.append(...[head, summary, table, add].filter(Boolean));
  return card;
}

const qtyOf = (v) => Math.max(0, Math.round(Number(v) || 0));

// top of the page: how many suppliers, and how many items received and collected
function renderSupplierOverview(list) {
  const items = list.flatMap((v) => v.items);
  const got = items.filter((i) => i.received).length;
  const back = items.filter((i) => i.collected).length;
  const stat = (value, label) => el("div", { className: "stat" }, el("b", { textContent: value }), el("span", { textContent: label }));
  document
    .getElementById("supplierOverview")
    .replaceChildren(
      el("div", { className: "ov-main" }, ring(got, items.length), el("div", {}, el("div", { className: "ov-big", textContent: `${got} van ${items.length}` }), el("div", { className: "ov-sub", textContent: "items ontvang" }))),
      stat(`${back} van ${items.length}`, "afgehaal"),
      stat(list.length, list.length === 1 ? "verskaffer" : "verskaffers"),
    );
}

/* ---------------- saving ---------------- */
function saveSupplier(v) {
  suppliers = upsert(suppliers, v);
  send({ op: "upsert", kind: "suppliers", item: v });
  renderSuppliers();
  flushPending();
}
function removeSupplier(id) {
  suppliers = suppliers.filter((v) => v.id !== id);
  send({ op: "delete", kind: "suppliers", id });
  renderSuppliers();
}
// ticking an item as received or collected: allowed without signing in, so it sends only the tick
function setSupplierTick(id, itemId, field, value) {
  suppliers = suppliers.map((v) => (v.id === id ? { ...v, items: v.items.map((i) => (i.id === itemId ? { ...i, [field]: value } : i)) } : v));
  send({ op: "tick", kind: "suppliers", id, item: itemId, field, value });
  renderSuppliers();
}
function removeSupplierItem(v, itemId) {
  saveSupplier({ ...v, items: v.items.filter((i) => i.id !== itemId) });
}

/* ---------------- dialogs (formDialog: js/begroting.js) ---------------- */
async function newSupplier() {
  const f = await formDialog({ title: "Nuwe verskaffer", fields: [{ name: "name", label: "Verskaffer", required: true, hint: "Bv. Huur-en-Hou" }], submitLabel: "Voeg by" });
  if (!f) return;
  const id = uid();
  focusSupplierAdd = id;
  saveSupplier({ id, name: f.name, items: [], seq: Date.now() });
}
async function editSupplier(v) {
  const f = await formDialog({ title: "Wysig verskaffer", fields: [{ name: "name", label: "Verskaffer", value: v.name, required: true }] });
  if (f) saveSupplier({ ...v, name: f.name });
}
async function editSupplierItem(v, i) {
  const f = await formDialog({
    title: "Wysig item",
    fields: [
      { name: "name", label: "Item", value: i.name, required: true },
      { name: "qty", label: "Hoeveel", type: "number", value: i.qty },
    ],
  });
  if (f) saveSupplier({ ...v, items: v.items.map((x) => (x.id === i.id ? { ...x, name: f.name, qty: qtyOf(f.qty) } : x)) });
}

document.getElementById("addSupplierBtn").addEventListener("click", newSupplier);
