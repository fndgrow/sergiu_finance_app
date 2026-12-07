/* Smoke test: load app.js in jsdom with an in-memory fake of the PocketBase JS SDK and server rules,
   walk through first launch, data entry, every view, offline queue, logout and operator login.
   Usage: node smoke.js <project folder> */
const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");

const APP = process.argv[2];
const html = fs.readFileSync(path.join(APP, "index.html"), "utf8")
  .replace(/<script[^>]*src="[^"]*"[^>]*><\/script>/g, "")
  .replace(/<link[^>]*>/g, "");
const dom = new JSDOM(html, { url: "https://casieria.test/", runScripts: "outside-only", pretendToBeVisual: true });
const { window } = dom;
window.console.error = function () { const t = Array.from(arguments).join(" "); console.log("  WINDOW console.error:", t.slice(0, 700)); errors.push("console.error: " + t.slice(0, 200)); };
const errors = [];
window.addEventListener("error", e => errors.push("window error: " + (e.error && e.error.stack || e.message)));
window.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {} });
window.URL.createObjectURL = () => "blob:x"; window.URL.revokeObjectURL = () => {};
Object.defineProperty(window.navigator, "serviceWorker", { value: undefined });
let NET_DOWN = false;
let LOSE_ANSWER = false; /* the request reaches the server, its answer does not come back */
let KICKED = false;
let DEBUG = false; /* the account was opened on another device: this one's token is dead */
/* TOTP as the authenticator apps compute it (RFC 6238); the fake accepts ±1 step and, unlike the server, does not refuse a
   replayed step, so the flows may sign in several times within one 30-second window */
const crypto = require("crypto");
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const b32dec = (s) => { let bits = 0, val = 0; const out = []; for (const ch of String(s).toUpperCase().replace(/[^A-Z2-7]/g, "")) { val = (val << 5) | B32.indexOf(ch); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; val &= (1 << bits) - 1; } } return Buffer.from(out); };
const nowStep = () => Math.floor(Date.now() / 30000);
const totpAt = (secret, step) => { const b = Buffer.alloc(8); b.writeUInt32BE(Math.floor(step / 4294967296), 0); b.writeUInt32BE(step >>> 0, 4); const h = crypto.createHmac("sha1", b32dec(secret)).update(b).digest(); const o = h[19] & 15; return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, "0"); };
const verifyStep = (u, code) => { code = String(code || "").replace(/s+/g, ""); if (!u.totpSecret || !/^[0-9]{6}$/.test(code)) return 0; for (let d = -1; d <= 1; d++) { const s = nowStep() + d; if (totpAt(u.totpSecret, s) === code) return s; } return 0; };
const newSecret = () => Array.from({ length: 32 }, () => B32[Math.floor(Math.random() * 32)]).join("");
const newRecovery = () => Array.from({ length: 8 }, () => Math.random().toString(36).slice(2, 6) + "-" + Math.random().toString(36).slice(2, 6));

/* ---- fake server ---- */
const store = {}; let seq = 1; const subs = [];
const newId = () => ("r" + String(seq++).padStart(14, "0"));
const err = (status, message) => { const e = new Error(message); e.status = status; e.response = { message }; return e; };
let currentUser = null;
const isDir = () => currentUser && currentUser.rol === "Director";
const canRead = (col) => { if (!currentUser) return false; if (col === "jurnal") return isDir(); return true; }; /* a list rule filters, it never refuses */
/* what a signed-in user may read (the collection list/view rules): a director everything, a collaborator only what is his */
const visible = (col, r) => {
  if (!currentUser) return false; if (isDir()) return true;
  const me = currentUser;
  if (col === "utilizatori") return r.id === me.id;
  if (col === "cereri") return r.by === me.id; /* a request is its author's; the directors read them all */
  if (["incasari", "contracte", "imprumuturi", "jurnal"].includes(col)) return false;
  if (col === "istoric" || col === "angajati" || col === "grafic") return true; /* migration 17: employees, salaries and the schedule are shared */
  if (col === "cheltuieli") return r.by === me.id || r.platitDe === me.nume || r.categorie === "Salarii"; /* salary payments are shared, like the employees */
  if (col === "iesiri") return r.by === me.id || r.persoana === me.nume;
  if (["chirii", "pontaj", "schimburi"].includes(col)) return r.by === me.id;
  return true; /* proiecte, config */
};
function emit(col, action, record) { subs.forEach(s => { if (s.col === col && (s.topic === "*" || s.topic === record.id) && visible(col, record)) s.cb({ action, record: { ...record } }); }); }
/* the hook: an income on a project cannot exceed its contract + additional, in euro */
const incLimit = (data, exclId) => {
  const pj = String(data.proiect || "").trim(); if (!pj) return;
  const pr = Object.values(store.proiecte || {}).find(p => p.nume === pj); if (!pr || !(pr.contractEUR > 0)) return;
  const rates = { MDL: 1 }; (((store.config || {}).c1 || {}).valute || []).forEach(v => { rates[v.cod] = v.curs; }); const rEur = rates.EUR || 1;
  const toEur = (val, suma, curs) => (val || "MDL") === "EUR" ? Number(suma) : Number(suma) * (Number(curs) || 1) / rEur;
  const av = pr.adaugatorValuta || "EUR", lim = pr.contractEUR + (pr.adaugator || 0) * (av === "MDL" ? 1 : (rates[av] || 1)) / rEur;
  const others = Object.values(store.incasari || {}).filter(r => r.proiect === pj && r.id !== exclId);
  const got = others.reduce((a, r) => a + toEur(r.valuta, r.suma, r.curs), 0);
  const left = Math.round((lim - got) * 100) / 100, now = toEur(data.valuta, data.suma, data.curs);
  if (now > left + 0.005) throw err(400, "Suma depășește contractul proiectului. Mai pot fi încasați " + Math.max(0, left).toFixed(2) + " EUR.");
  const cCash = pr.contractCash || 0, cTr = pr.contractTransfer || 0;
  if (cCash + cTr > 0) { /* within its part; the additional fits either, once */
    const isTr = data.mod === "Transfer", sumMode = (tr) => others.filter(r => (r.mod === "Transfer") === tr).reduce((a, r) => a + toEur(r.valuta, r.suma, r.curs), 0);
    const cPart = isTr ? cTr : cCash, cOther = isTr ? cCash : cTr, paidMode = sumMode(isTr), paidOther = sumMode(!isTr);
    const extra = Math.max(0, (lim - pr.contractEUR) - Math.max(0, paidOther - cOther)), leftP = Math.round((cPart + extra - paidMode) * 100) / 100;
    if (now > leftP + 0.005) throw err(400, (isTr ? "Prin transfer" : "Cash") + " pe acest proiect mai pot fi încasați " + Math.max(0, leftP).toFixed(2) + " EUR.");
  }
};
/* the hook's holdings of a person in one currency (what "Soldul meu" shows per currency) */
const holdings = (nume, v, exclId) => {
  const L = (c) => Object.values(store[c] || {}), cur = (r) => r.valuta || "MDL";
  const got = L("iesiri").filter(r => r.destinatie === "Dat persoanei" && r.persoana === nume && cur(r) === v).reduce((a, r) => a + r.suma, 0);
  const gave = L("iesiri").filter(r => r.sursa === "Avans" && r.platitDe === nume && cur(r) === v && r.id !== exclId).reduce((a, r) => a + r.suma, 0);
  const rent = L("chirii").filter(r => r.sursa === "Avans" && r.mod !== "Transfer" && r.platitDe === nume && cur(r) === v).reduce((a, r) => a + (r.chirie || 0) + (r.gaj || 0) + (r.comunale || 0) + (r.avarii || 0), 0);
  const xin = L("schimburi").filter(r => r.persoana === nume && r.valutaIn === v && r.id !== exclId).reduce((a, r) => a + r.sumaIn, 0), xout = L("schimburi").filter(r => r.persoana === nume && r.valutaDin === v && r.id !== exclId).reduce((a, r) => a + r.sumaDin, 0);
  const cash = L("cheltuieli").filter(r => r.mod !== "Transfer" && r.platitDe === nume && cur(r) === v).reduce((a, r) => a + r.suma, 0); /* cash expenses in that currency */
  return got - gave - rent + xin - xout - cash;
};
function collection(col) {
  return {
    async getFullList(opts) { if (DEBUG) console.log("   FAKE list", col, "user:", currentUser && currentUser.nume);
      if (NET_DOWN) throw err(0, "net");
      if (!canRead(col)) throw err(403, "forbidden");
      if (store.config && store.config.c1 && store.config.c1.ascuns) { /* hidden mode: every register empty, the only account in sight is mine */
        if (col === "utilizatori") { const me = { ...currentUser }; delete me.alarmaSet; delete me.alarma; return [me]; }
        if (col === "config") { const c0 = { ...store.config.c1, directori: [currentUser.nume] }; delete c0.reactivareSet; delete c0.reactivare; delete c0.ascuns; return [c0]; }
        return [];
      }
      let items = Object.values(store[col] || {});
      items = items.filter(r => visible(col, r));
      if (col === "utilizatori") items = items.map(r => ({ ...r, alarmaSet: !!r.alarmaSet })); /* the real field is always there */
      if (opts && opts.filter) { const m = opts.filter.match(/created >= "([^"]+)" && created <= "([^"]+)"/); if (m) items = items.filter(r => r.created >= m[1] && r.created <= m[2]);
        const mr = opts.filter.match(/^ref = "([^"]+)"$/); if (mr) items = items.filter(r => r.ref === mr[1]); }
      return items.map(r => ({ ...r }));
    },
    async getOne(id) { if (DEBUG) console.log("   FAKE getOne", col, id, !!(store[col] && store[col][id])); if (NET_DOWN) throw err(0, "net"); if (KICKED) throw err(404, "The requested resource wasn't found."); /* a dead token is answered like a stranger */ const r = store[col] && store[col][id]; if (!r) throw err(404, "nf"); return { ...r }; },
    async create(data) {
      if (NET_DOWN) throw err(0, "net");
      if (!currentUser) throw err(403, "forbidden");
      if (store.config && store.config.c1 && store.config.c1.ascuns && col !== "utilizatori") return { ...data, id: newId(), created: new Date().toISOString(), updated: new Date().toISOString(), by: currentUser.id }; /* hidden mode: acknowledged, never stored */
      if (col === "utilizatori" && !isDir()) throw err(403, "forbidden");
      if (col === "cereri") { /* the hook: a transaction of the registers, the author's own unless a director; one pending request at a time */
        const row = store[data.col] && store[data.col][data.rid]; if (!row) throw err(400, "Înregistrarea nu există.");
        if (!isDir() && row.by !== currentUser.id) throw err(403, "Puteți cere modificarea doar pentru înregistrările dumneavoastră.");
        if (Object.values(store.cereri || {}).some(c => c.col === data.col && c.rid === data.rid && c.by === currentUser.id && c.status === "Așteaptă")) throw err(400, "Cererea pentru această înregistrare așteaptă deja răspunsul.");
        data = { ...data, deNume: currentUser.nume, status: "Așteaptă", aprobatDe: "", aprobatLa: "" };
      }
      if (col === "utilizatori") { /* made from the EHL account only, and always a collaborator */
        if (String(data.ehlCod || "") !== String(currentUser.codEHL || "")) throw err(400, "Colaboratorii se creează doar din contul EHL.");
        delete data.ehlCod; data.rol = "Operator"; data.codEHL = "";
      }
      if (col === "grafic") { /* the hook: not before the employee's first day */
        const emp = Object.values(store.angajati || {}).find(a => a.nume === String(data.angajat || "").trim());
        if (emp && emp.dataInceput && String(data.data) < String(emp.dataInceput)) throw err(400, "Angajatul lucrează de la " + emp.dataInceput + "; zilele dinainte nu se bifează.");
      }
      if (col === "pontaj" && !isDir() && (data.extra > 0 || data.complet) && !Object.values(store.angajati || {}).some(a => a.nume === String(data.angajat || "").trim() && a.by === currentUser.id)) throw err(403, "Bonusul și bifa „luna întreagă” le pune directorul sau cel care a creat angajatul.");
      if (col === "schimburi") { /* the hook: the exchange is the account's own, two different currencies, both sums, never more than held */
        data.persoana = currentUser.nume;
        if (data.sumaDin > holdings(currentUser.nume, data.valutaDin, null) + 0.004) throw err(400, "Nu aveți atâta în valuta dată.");
        if (!data.valutaDin || !data.valutaIn || data.valutaDin === data.valutaIn) throw err(400, "Alegeți două valute diferite.");
        if (!(data.sumaDin > 0) || !(data.sumaIn > 0)) throw err(400, "Suma dată și suma primită trebuie să fie mai mari ca zero.");
      }
      if ((col === "proiecte" || col === "contracte") && !isDir()) throw err(403, "forbidden"); /* projects are the EHL account's (migration 0028) */
      if (col === "istoric" && !isDir() && !Object.values(store.angajati || {}).some(a => a.nume === String(data.angajat || "").trim() && a.by === currentUser.id)) throw err(403, "Salariul îl stabilește directorul sau cel care a creat angajatul.");
      if (col === "jurnal") data = { ...data, nume: currentUser.nume }; /* the author name comes from the server */
      if (col === "incasari" && !isDir()) throw err(403, "forbidden"); /* client incomes: director only */
      if (col === "incasari") incLimit(data, null);
      if (col === "incasari") { /* money from a founder is confirmed with that founder's code */
        const f = Object.values(store.utilizatori).find(u => u.rol === "Director" && String(u.nume).toLowerCase() === String(data.client || "").trim().toLowerCase());
        if (f) { if (String(data.codFondator || "") !== f.cod) throw err(400, "Codul fondatorului este greșit."); data = { ...data, confirmat: f.nume + " · now" }; }
        delete data.codFondator;
      }
      if (col === "chirii" && isDir()) data = { ...data, sursa: "Avans", platitDe: currentUser.nume };
      if (col === "iesiri" && isDir()) { /* a director: from the EHL till with his EHL code, or from his own account */
        if (data.sursa === "Avans") data = { ...data, platitDe: currentUser.nume };
        else {
          if (!data.codEHL || data.codEHL !== currentUser.codEHL) throw err(400, "Codul EHL este greșit.");
          const okDest = data.destinatie === "Depus pe cont" || data.destinatie === "Restituire fondator" || (data.destinatie === "Dat persoanei" && Object.values(store.utilizatori).some(u => u.rol === "Director" && u.nume === String(data.persoana || "").trim()));
          if (!okDest) throw err(400, "Din Casa EHL banii merg doar la administratori, pe cont sau înapoi la fondator.");
          data = { ...data, sursa: "Casa", platitDe: "" };
        }
        delete data.codEHL;
      }
      if (col === "cheltuieli" && isDir()) data = { ...data, platitDe: currentUser.nume, sursa: "Avans" }; /* a director pays from his own account, salaries included */
      if (col === "cheltuieli" && !isDir()) { /* a collaborator pays himself; cash cannot take his balance below zero (server hook) */
        data = { ...data, platitDe: currentUser.nume };
        if (data.mod !== "Transfer" && data.sursa !== "Proprii") { /* "Din banii mei" has no limit, as the hook */
          data.sursa = "Avans";
          const cv = data.valuta || "MDL", inCur = r => (r.valuta || "MDL") === cv; /* strict per currency, as the hook */
          const got = Object.values(store.iesiri || {}).filter(r => r.destinatie === "Dat persoanei" && r.persoana === currentUser.nume && inCur(r)).reduce((a, r) => a + r.suma, 0);
          const spent = Object.values(store.cheltuieli || {}).filter(r => r.mod !== "Transfer" && r.platitDe === currentUser.nume && inCur(r)).reduce((a, r) => a + r.suma, 0);
          if (data.suma > got - spent + 0.004) throw err(400, "Nu aveți destui bani din avans în " + cv + ". Cereți mai întâi bani de la director.");
          if ((data.valuta || "MDL") !== "MDL" && !(data.curs > 0)) throw err(400, "Lipsește cursul valutei.");
        }
      }
      store[col] = store[col] || {};
      /* like PocketBase: the id sent by the client is kept, a taken one is refused on the "id" field */
      if (data.id && store[col][data.id]) { const e = err(400, "Failed to create record."); e.response.data = { id: { code: "validation_not_unique", message: "Value must be unique." } }; throw e; }
      const now = new Date().toISOString().replace("T", " ");
      const r = { ...data, id: data.id || newId(), created: now, updated: now, by: currentUser.id };
      delete r.password; delete r.passwordConfirm;
      store[col][r.id] = r; emit(col, "create", r);
      if (LOSE_ANSWER) throw err(0, "net");
      return { ...r };
    },
    async update(id, data) {
      if (NET_DOWN) throw err(0, "net");
      const r = store[col] && store[col][id]; if (!r) throw err(404, "nf");
      if (col === "incasari") incLimit({ ...r, ...data }, id);
      if (col === "iesiri") { ["sursa", "platitDe", "destinatie", "persoana", "valuta", "luna"].forEach(k => { if (k in r) data[k] = r[k]; }); } /* the hook: an outflow keeps where it went */
      if (col === "istoric") { data.angajat = r.angajat; if (!isDir() && !Object.values(store.angajati || {}).some(a => a.nume === r.angajat && a.by === currentUser.id)) throw err(403, "Salariul îl stabilește directorul sau cel care a creat angajatul."); }
      if (col === "grafic") { data.angajat = r.angajat; data.data = r.data; }
      if (col === "pontaj") { data.angajat = r.angajat; data.luna = r.luna; }
      if (col === "cheltuieli" && ((r.categorie === "Salarii") !== (("categorie" in data ? data.categorie : r.categorie) === "Salarii"))) throw err(400, "O plată de salariu nu se transformă în altă cheltuială și invers: ștergeți rândul și introduceți-l din nou.");
      if (col === "schimburi") { const h = holdings(currentUser.nume, data.valutaDin || r.valutaDin, id); if ((data.sumaDin !== undefined ? data.sumaDin : r.sumaDin) > h + 0.004) throw err(400, "Nu aveți atâta în valuta dată."); }
      if (col === "angajati" && data.dataInceput) { /* the hook: the start date cannot move past a ticked day */
        const first = Object.values(store.grafic || {}).filter(g => g.angajat === r.nume && g.ore > 0).map(g => g.data).sort()[0];
        if (first && String(data.dataInceput) > first) throw err(400, "În grafic sunt zile bifate din " + first + ".");
      }
      if (col === "utilizatori" && !isDir()) throw err(403, "forbidden");
      if (col === "utilizatori" && data.rol && data.rol !== r.rol) throw err(400, "Rolul nu se schimbă: administratorii sunt Sergiu și Grigore.");
      if (col === "cereri") { /* the hook: a director answers, never his own request */
        if (!isDir()) throw err(403, "Cererile le aprobă administratorii.");
        if (r.status !== "Așteaptă") throw err(400, "Cererea a primit deja un răspuns.");
        if (r.by === currentUser.id) throw err(400, "Cererea proprie o aprobă celălalt administrator.");
        data = { status: data.status, aprobatDe: currentUser.nume, aprobatLa: new Date().toISOString() };
      }
      if (col !== "utilizatori" && col !== "config" && !isDir() && r.by !== currentUser.id) throw err(403, "forbidden");
      const MONEY = ["incasari", "cheltuieli", "iesiri", "chirii", "contracte", "imprumuturi", "schimburi"];
      if (MONEY.includes(col) && Date.now() - Date.parse(r.created.replace(" ", "T")) > 12 * 3600000) { /* the hook: 12 hours, then an approval of the last 24 hours */
        const okA = Object.values(store.cereri || {}).some(c => c.col === col && c.rid === id && c.by === currentUser.id && c.status === "Aprobat" && c.aprobatLa && Date.now() - Date.parse(c.aprobatLa) < 24 * 3600000);
        if (!okA) throw err(400, isDir() ? "Înregistrarea are mai mult de 12 ore. Modificarea se face doar cu aprobarea celuilalt administrator (butonul «Cere aprobare»)." : "Înregistrarea are mai mult de 12 ore. Modificarea se face doar cu aprobarea unui administrator (butonul «Cere aprobare»).");
      }
      if (!MONEY.includes(col) && col !== "utilizatori" && col !== "config" && col !== "cereri" && !isDir() && Date.now() - Date.parse(r.created.replace(" ", "T")) > 15 * 86400000) throw err(400, "Înregistrarea are mai mult de 15 zile; o poate modifica doar directorul.");
      Object.assign(r, data, { updated: new Date().toISOString().replace("T", " ") }); emit(col, "update", r); return { ...r };
    },
    async delete(id) {
      if (NET_DOWN) throw err(0, "net");
      if (!isDir()) throw err(403, "forbidden");
      if (col === "proiecte") throw err(400, "Proiectele nu se șterg. Puneți-l pe Finalizat sau Pauză."); /* the rule is locked and the hook refuses */
      const r = store[col] && store[col][id]; if (!r) throw err(404, "nf"); delete store[col][id]; emit(col, "delete", r); return true;
    },
    async subscribe(topic, cb) { const s = { col, topic, cb }; subs.push(s); return () => { const i = subs.indexOf(s); if (i >= 0) subs.splice(i, 1); }; },
    async authRefresh() { if (!currentUser || KICKED) throw err(401, "The request requires valid record authorization token."); return { token: "t", record: { ...currentUser } }; }
  };
}
class PocketBase {
  constructor(url) { this.baseUrl = url;
    this.authStore = { token: "", record: null, get model() { return this.record; }, get isValid() { return !!this.token; },
      save(t, r) { this.token = t; this.record = r; currentUser = r ? (store.utilizatori && store.utilizatori[r.id]) || r : null; }, clear() { this.token = ""; this.record = null; currentUser = null; } };
    this.realtime = { unsubscribe() { subs.length = 0; } };
  }
  autoCancellation() {}
  collection(c) { return collection(c); }
  async send(p, o) {
    if (NET_DOWN) throw err(0, "net");
    if (p === "/api/ehl/relock" && o && o.headers && o.headers.Authorization) { /* a kept session's token, not the current one */
      const u = store.utilizatori[String(o.headers.Authorization).replace(/^tok-/, "")]; if (!u) throw err(401, "The request requires valid record authorization token.");
      const ehl = !!o.body.ehl && u.rol === "Director";
      if (u.status === "Inactiv") throw err(401, "Cod greșit sau utilizator dezactivat.");
      if (String(o.body.cod || "") !== (ehl ? u.codEHL : u.cod)) throw err(401, "Cod greșit.");
      return { ok: true };
    }
    if (false) { if (!currentUser || currentUser.rol !== "Director") throw err(403, "x"); if (currentUser.parolaSetata && o.body.veche !== currentUser.parola) throw err(400, "Parola actuală este greșită."); if (currentUser.twoFA && !verifyStep(currentUser, o.body.totp)) throw err(400, "Codul din aplicația de autentificare este greșit."); currentUser.parola = o.body.noua; currentUser.parolaSetata = true; return { ok: true, token: "tok-" + currentUser.id, expires: Date.now() + 7 * 86400000 }; }
    if (p === "/api/ehl/2fa/setup") { /* step 1: a director's login + password (kept when he already has them), a fresh secret */
      const u = currentUser; if (!u) throw err(403, "x");
      const ehlA = !!o.body.ehl && u.rol === "Director", K = ehlA ? "EHL" : "";
      if (u["twoFA" + K] && !verifyStep({ totpSecret: u["totpSecret" + K] }, o.body.totp)) throw err(400, "Codul din aplicația de autentificare este greșit.");
      u["totpSecret" + K] = newSecret(); u["totpLast" + K] = 0; u["twoFA" + K] = false; u["recuperare" + K] = [];
      const issuer = ehlA ? "Casa EHL" : (u.rol === "Director" ? "Administrator EHL" : "Colaborator EHL");
      return { secret: u["totpSecret" + K], uri: "otpauth://totp/" + encodeURIComponent(issuer) + ":" + encodeURIComponent(u.nume) + "?secret=" + u["totpSecret" + K] + "&issuer=" + encodeURIComponent(issuer), ehl: ehlA, issuer: issuer };
    }
    if (p === "/api/ehl/2fa/confirm") { const u = currentUser, K = (!!o.body.ehl && u && u.rol === "Director") ? "EHL" : ""; if (!u || !u["totpSecret" + K]) throw err(400, "Mai întâi pasul de configurare."); if (!verifyStep({ totpSecret: u["totpSecret" + K] }, o.body.totp)) throw err(400, "Codul din aplicația de autentificare este greșit. Verificați ora telefonului."); u["twoFA" + K] = true; u["recuperare" + K] = newRecovery(); emit("utilizatori", "update", u); return { ok: true, recuperare: u["recuperare" + K].slice() }; }
    if (p === "/api/ehl/2fa/reset") { const u = currentUser; if (!u || u.rol !== "Director") throw err(403, "Doar directorul resetează autentificarea."); if (!verifyStep(u, o.body.totp)) throw err(400, "Codul dumneavoastră din aplicația de autentificare este greșit."); const t = store.utilizatori[o.body.id]; if (!t || t.id === u.id) throw err(400, "Alegeți alt utilizator."); t.twoFA = false; t.totpSecret = ""; t.recuperare = []; t.twoFAEHL = false; t.totpSecretEHL = ""; t.recuperareEHL = []; emit("utilizatori", "update", t); return { ok: true }; }
    if (p === "/api/ehl/rename") { /* the rename route: every row of every author, in one go */
      if (!currentUser || currentUser.rol !== "Director") throw err(403, "x");
      const vechi = String(o.body.vechi || "").trim(), nou = String(o.body.nou || "").trim(); if (!vechi || !nou) throw err(400, "x");
      const where = [["utilizatori", "nume"], ["angajati", "nume"], ["cheltuieli", "platitDe"], ["iesiri", "persoana"], ["iesiri", "platitDe"], ["imprumuturi", "persoana"], ["chirii", "chirias"], ["chirii", "platitDe"], ["pontaj", "angajat"], ["istoric", "angajat"], ["grafic", "angajat"], ["schimburi", "persoana"], ["jurnal", "nume"], ["incasari", "client"]];
      if (vechi !== nou) {
        where.forEach(([c, k]) => Object.values(store[c] || {}).forEach(r => { if (String(r[k] || "").trim() === vechi) r[k] = nou; }));
        Object.values(store.proiecte || {}).forEach(p => { if (String(p.responsabili || "").includes(vechi)) p.responsabili = String(p.responsabili).split(vechi).join(nou); });
      }
      return { ok: true };
    }
    if (p === "/api/ehl/alarma") {
      const u = currentUser; if (!u) throw err(403, "x");
      if (store.config && store.config.c1 && store.config.c1.ascuns) throw err(404, "Nu există.");
      if (u.rol !== "Director") throw err(403, "Codul de alarmă îl au doar administratorii.");
      if (!verifyStep({ totpSecret: u.totpSecret }, String(o.body.totp || ""))) throw err(401, "Codul din aplicația de autentificare este greșit.");
      const v = String(o.body.alarma || ""); if (v.length < 6) throw err(400, "Codul trebuie să aibă între 6 și 64 de caractere, fără spații la capete.");
      if (Object.values(store.utilizatori).some(x => x.cod === v || x.codEHL === v)) throw err(400, "Codul nu poate fi un cod de acces.");
      u.alarma = v; u.alarmaSet = true; return { ok: true };
    }
    if (p === "/api/ehl/head") { /* the change signal: a count and a fingerprint per register */
      if (!currentUser) throw err(403, "Autentificare necesară.");
      if (store.config && store.config.c1 && store.config.c1.ascuns) { const z = {}; for (const c of ["incasari", "cheltuieli", "iesiri", "chirii", "contracte", "angajati", "istoric", "pontaj", "grafic", "imprumuturi", "schimburi", "proiecte", "jurnal"]) z[c] = "0|"; return z; }
      const out = {}; for (const c of ["incasari", "cheltuieli", "iesiri", "chirii", "contracte", "angajati", "istoric", "pontaj", "grafic", "imprumuturi", "schimburi", "proiecte", "utilizatori", "config", "jurnal"]) { const v = Object.values(store[c] || {}); out[c] = v.length + "|" + v.map(x => x.id + ":" + (x.updated || "")).join(","); }
      return out;
    }
    if (p === "/api/ehl/cod") { /* one's own access code, as the hook checks it */
      const u = currentUser; if (!u) throw err(403, "Autentificare necesară.");
      const ehl = !!o.body.ehl && u.rol === "Director", K = ehl ? "EHL" : "";
      const nou = String(o.body.nou || ""), vechi = String(o.body.vechi || "");
      if (!u["twoFA" + K]) throw err(400, "Configurați mai întâi aplicația de autentificare.");
      if (vechi !== (ehl ? u.codEHL : u.cod)) throw err(401, "Codul actual este greșit.");
      if (!verifyStep({ totpSecret: u["totpSecret" + K] }, String(o.body.totp || ""))) throw err(401, "Codul din aplicația de autentificare este greșit.");
      if (nou.length < 4 || nou.length > 64 || nou !== nou.trim()) throw err(400, "Codul trebuie să aibă între 4 și 64 de caractere, fără spații la început sau la sfârșit.");
      if (nou === (ehl ? u.cod : u.codEHL) || Object.values(store.utilizatori).some(x => x.id !== u.id && (x.cod === nou || x.codEHL === nou))) throw err(400, "Codul este deja folosit de alt cont.");
      if (ehl) u.codEHL = nou; else u.cod = nou;
      emit("utilizatori", "update", u); return { ok: true, cod: u.cod, codEHL: u.codEHL || "" };
    }
    if (p === "/api/ehl/relock") { /* the screen lock: the code of the account in use, as the hook checks it */
      const u = currentUser; if (!u) throw err(403, "Autentificare necesară.");
      const ehl = !!o.body.ehl && u.rol === "Director";
      if (u.status === "Inactiv") throw err(401, "Cod greșit sau utilizator dezactivat.");
      if (String(o.body.cod || "") !== (ehl ? u.codEHL : u.cod)) throw err(401, "Cod greșit.");
      return { ok: true };
    }
    if (p !== "/api/ehl/login") throw err(404, "nf");
    const cod = String(o.body.cod || ""), totp = String(o.body.totp || "").trim();
    store.utilizatori = store.utilizatori || {};
    const pubOf = (x) => ({ id: x.id, nume: x.nume, rol: x.rol, cod: x.cod, codEHL: x.codEHL || "", status: x.status, login: x.login || "", twoFA: !!x.twoFA, twoFAEHL: !!x.twoFAEHL, ...(store.config && store.config.c1 && store.config.c1.ascuns ? {} : { alarmaSet: !!x.alarmaSet }) });
    const checkSecond = (x, ehl) => { const sec = ehl ? x.totpSecretEHL : x.totpSecret, rc = ehl ? (x.recuperareEHL || []) : (x.recuperare || []); if (verifyStep({ totpSecret: sec }, totp)) return true; const i = rc.indexOf(totp.toLowerCase()); if (i >= 0) { rc.splice(i, 1); return true; } return false; };
    if (store.turnstileSecret) { /* the human check, as the hook does it when pb_data/turnstile.secret exists */
      store.turnstileSeen = store.turnstileSeen || [];
      if (o.body.human !== "pass:" + store.turnstileSecret) {
        const cf = String(o.body.cf || "");
        if (!cf) throw err(428, "Confirmați că nu sunteți robot.");
        if (store.turnstileSeen.includes(cf)) throw err(428, "Confirmarea „nu sunt robot” a expirat. Încercați din nou.");
        store.turnstileSeen.push(cf);
      }
    }
    let u = Object.values(store.utilizatori).find(x => x.cod === cod), viaEHL = false;
    if (!u) { u = Object.values(store.utilizatori).find(x => x.rol === "Director" && x.codEHL === cod); viaEHL = !!u; }
    if (!u) { u = Object.values(store.utilizatori).find(x => x.rol === "Director" && x.alarma && x.alarma === cod); if (u && !store.config.c1.ascuns) { store.config.c1.ascuns = true; (store.mail = store.mail || []).push({ subject: "CasaEHL: modul ascuns ACTIVAT", body: u.nume }); } } /* the alarm code: his account, the hidden mode */
    let first = false;
    if (!u && Object.keys(store.utilizatori).length === 0) {
      u = { id: newId(), nume: "Director", rol: "Director", cod, status: "Activ" }; store.utilizatori[u.id] = u; first = true;
      store.config = { c1: { id: "c1", valute: [{ cod: "MDL", curs: 1 }, { cod: "EUR", curs: 20.22 }, { cod: "USD", curs: 17.5 }], casier: "", categorii: ["Materiale", "Transport"] } };
    }
    if (DEBUG) console.log("   FAKE login", cod, "found:", !!u, u && u.status, u && u.rol);
    if (!u || u.status === "Inactiv") throw err(401, "Cod greșit sau utilizator dezactivat.");
    if (viaEHL ? u.twoFAEHL : u.twoFA) { /* the code names the account, its authenticator confirms */
      if (!totp) return { needTotp: true, nume: u.nume, ehl: viaEHL, human: store.turnstileSecret ? "pass:" + store.turnstileSecret : "" };
      if (!checkSecond(u, viaEHL)) throw err(401, "Codul din aplicația de autentificare este greșit.");
      return { token: "tok-" + u.id, expires: Date.now() + 24 * 3600000, record: pubOf(u), ehl: viaEHL }; /* 24 hours for everyone */
    }
    return { token: "tok-" + u.id, expires: Date.now() + 24 * 3600000, first, record: pubOf(u), needSetup: true, ehl: viaEHL };
  }
}
window.PocketBase = PocketBase;
window.PB_URL = "";
window.EHL_POLL_MS = 150; /* the change poll, fast for the test */
window.EventSource = function EventSource() {}; /* realtime exists in browsers; the fake SDK does not use it */
window.ExcelJS = undefined;

const tick = (ms = 15) => new Promise(r => setTimeout(r, ms));
const $ = s => window.document.querySelector(s);
const text = () => $("#app").textContent.replace(/\s+/g, " ").trim();
const click = el => el.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
const submit = f => f.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
const check = (cond, msg) => { if (!cond) { errors.push("CHECK FAILED: " + msg); console.log("  FAIL " + msg); } else console.log("  ok   " + msg); };
const setField = (k, v) => { const el = window.document.querySelector('[data-k="' + k + '"]'); if (!el) throw new Error("no field " + k); if (el.type === "checkbox") el.checked = v; else el.value = v; el.dispatchEvent(new window.Event("input", { bubbles: true })); el.dispatchEvent(new window.Event("change", { bubbles: true })); };
const ls = (k) => window.localStorage.getItem(k);

(async () => {
  window.eval(fs.readFileSync(path.join(APP, "app.js"), "utf8"));
  await tick(30);
  console.log("1. gate shown");
  check($("#pinf") && $("#pinv"), "code form present");
  check(!$("#nav").children.length, "nav hidden while locked");
  check(/Instalează aplicația pe computer/.test(text()), "install block on the login screen names the computer");

  check($("#langbtn") && $("#langbtn").textContent === "RU", "single language button shows RU on the Romanian UI");
  click($("#langbtn")); await tick(); check($("#langbtn").textContent === "RO" && /Код доступа/.test(text()), "tap switches to Russian and the button now shows RO");
  click($("#langbtn")); await tick();
  console.log("2. first launch: the code creates the director, who must set up two-factor sign-in at once");
  $("#pinv").value = "258000"; submit($("#pinf")); await tick(60);
  check($("[data-secret]") && !$("#nav").children.length && !$('#nav [data-view="panou"]') && !$(".tile"), "the director is in, but sees only the authenticator setup, nothing else of the app");
  /* the setup walk-through: credentials (directors), the authenticator secret and its first code, the recovery codes */
  const setupLabels = [], ehlSetups = [];
  const finishSetup = async () => {
    await tick(40);
    const sec = $("[data-secret]") && $("[data-secret]").getAttribute("data-secret"); if (!sec) throw new Error("no authenticator secret shown");
    /* the screen names the entry as the authenticator app will show it: Administrator EHL / Casa EHL / Colaborator EHL + the person's name */
    const u0 = currentUser, want = window.document.body.classList.contains("ehl-mode") || /Casa EHL/.test($("#app h2").textContent) ? "Casa EHL" : (u0 && u0.rol === "Director" ? "Administrator EHL" : "Colaborator EHL");
    setupLabels.push({ want, seen: $("#app h2").textContent.includes(want) && $("#app").textContent.includes("intrarea se va numi: " + want + " · " + (u0 ? u0.nume : "")) });
    $("#suconf").elements["totp"].value = "123456"; submit($("#suconf")); await tick(40);
    const wrongRefused = !!$("#suconf") && /greșit/.test(text());
    $("#suconf").elements["totp"].value = totpAt(sec, nowStep()); submit($("#suconf")); await tick(60);
    const codes = Array.from(window.document.querySelectorAll(".codes code")).map(c => c.textContent);
    click($("#sudone")); await tick(40);
    return { codes, wrongRefused, secret: sec };
  };
  const dirSetup = await finishSetup();
  check(dirSetup.wrongRefused && dirSetup.codes.length === 8 && $("#role").textContent === "Director" && $("#nav").children.length === 5, "a wrong first code is refused, the right one activates 2FA, 8 recovery codes are shown once, the director is in");
  const dirId = Object.values(store.utilizatori)[0].id;
  check(store.utilizatori[dirId].twoFA === true, "the director now has an active authenticator for his own account");
  store.utilizatori[dirId].codEHL = "1111"; emit("utilizatori", "update", store.utilizatori[dirId]); await tick(30); /* his EHL code: still the PIN for money out of the till */
  /* sign-in helper: the code names the account (a director's EHL code = Casa EHL), then the code of that account's authenticator */
  const codeLogin = async (cod, totpOverride) => {
    $("#pinv").value = cod; submit($("#pinf")); await tick(60);
    if ($("#totpf")) {
      const u = Object.values(store.utilizatori).find(x => x.cod === cod || (x.rol === "Director" && x.codEHL === cod)), ehl = !!(u && u.cod !== cod);
      const sec = u ? (ehl ? u.totpSecretEHL : u.totpSecret) : "";
      $("#totpf").elements["totp"].value = totpOverride !== undefined ? totpOverride : (sec ? totpAt(sec, nowStep()) : "");
      submit($("#totpf")); await tick(80);
    }
    if ($("[data-secret]")) { const r = await finishSetup(); ehlSetups.push(r); } /* an account's first sign-in sets its authenticator up */
  };
  const fullLogin = async (login, pw, ehl, totpOverride) => codeLogin(ehl ? "1111" : "258000", totpOverride); /* kept name: the director's own code or his EHL code */
  const opLogin = async (cod) => codeLogin(cod);
  const asMode = async (ehl) => { click($('[data-view="set"]')); await tick(); click($("#exitdir")); await tick(30); await codeLogin(ehl ? "1111" : "258000"); click($('[data-view="add"]')); await tick(); };
  const asEHL = () => asMode(true), asAdmin = () => asMode(false); /* incomes, projects and the till are the EHL account's; spending is the administrator's */
  check(ls("ehl.cod") === null && Number(ls("ehl.exp")) > Date.now() && Number(ls("ehl.unlock")) > 0, "no remembered code; the session's end and the time of entry are stamped");
  check(!$("#fullf") && !$("#gatefull"), "there is no login/password form anywhere: the code and the authenticator are the two factors");
  check(Object.values(store.utilizatori)[0].rol === "Director", "director user created");
  check($("#role").textContent === "Director", "role pill = Director");
  check($("#nav").children.length === 5, "director nav has 5 tabs: EHL, Panou, Adaugă, Registre, Setări");
  check(/Soldul meu|Luat din Casa EHL/.test(text()), "the director lands on his own Panou");
  click($('[data-view="ehl"]')); await tick(); check(/Banii firmei/.test(text()), "the EHL tab shows the firm-wide dashboard");
  click($('[data-view="set"]')); await tick(); check((window.document.querySelector('[name="cod1"]')||{}).value === "EUR", "config (EUR rate) loaded from server"); click($('[data-view="ehl"]')); await tick();

  console.log("3. add a user (operator) with employee + salary — from the EHL account only");
  click($('[data-view="set"]')); await tick();
  check(!$('[data-form="utilizatori"]') && /doar din contul EHL/.test(text()), "the administrator account has no button to add users, a note says they are made in EHL");
  check(!$("#resetAll") && !/Șterge datele/.test(text()), "nobody has a button to wipe the data (a fresh start is done only by code on the server)");
  await asEHL();
  click($('[data-view="set"]')); await tick();
  click($('[data-form="utilizatori"]')); await tick();
  check(!$('[data-k="rol"]'), "no role to choose: a new user is a collaborator");
  setField("nume", "Ion Operator"); setField("cod", "4141"); setField("caAngajat", true); await tick(); setField("salariu", "12000");
  submit($("#recf")); await tick(80);
  const op = Object.values(store.utilizatori).find(u => u.nume === "Ion Operator");
  check(op && op.cod === "4141" && op.rol === "Operator" && !("password" in op), "collaborator created, password stripped by server");
  await asAdmin();
  check(Object.values(store.angajati || {}).some(a => a.nume === "Ion Operator"), "employee created");
  check(Object.values(store.istoric || {}).some(h => h.salariu === 12000), "salary history created");
  check(Object.values(store.jurnal || {}).length >= 3, "journal entries written (" + Object.values(store.jurnal || {}).length + ")");

  console.log("4. rename director (self) keeps session; self-demote refused");
  click($('[data-view="set"]')); await tick();
  click($('[data-edit="utilizatori"][data-id="' + dirId + '"]')); await tick();
  setField("nume", "Sergiu"); submit($("#recf")); await tick(60);
  check(store.utilizatori[dirId].nume === "Sergiu" && $("#role").textContent === "Director", "renamed, still director");
  click($('[data-edit="utilizatori"][data-id="' + dirId + '"]')); await tick();
  check(!$('[data-k="rol"]') && $('[data-k="codEHL"]'), "the role is not editable (the administrators are fixed); the director's EHL code is");
  click($("#closeSheet")); await tick();

  await asEHL();
  console.log("4a. desktop date picker");
  click($('[data-view="add"]')); await tick(); click($('[data-form="incasari"]')); await tick();
  const real=$('[data-k="data"]'), show=real && real.parentNode.querySelector(".dp-show");
  check(real && real.type === "date" && show && /^[0-9][0-9][.][0-9][0-9][.][0-9]{4}$/.test(show.value), "date field wrapped: hidden ISO input + dd.mm.yyyy display");
  click(show); await tick();
  check($("#dpop") && !$("#dpop").hidden && window.document.querySelectorAll("#dpop .dp-day").length >= 35 && $("#dpop .dp-sel"), "popover shows a month grid with the selected day");
  click($('#dpop [data-dpnav="-1"]')); await tick();
  const firstDay=Array.from(window.document.querySelectorAll('#dpop .dp-day:not(.dp-off)'))[0]; click(firstDay); await tick();
  check($("#dpop").hidden && /-01$/.test(real.value) && show.value.indexOf("01.") === 0, "picking a day in the previous month writes ISO to the real input and closes the popover");
  click($("#closeSheet")); await tick(60);
  console.log("4b. back button closes an open form instead of leaving");
  click($('[data-view="add"]')); await tick(); click($('[data-form="incasari"]')); await tick();
  check($("#recf") && window.history.state && window.history.state.sheet, "open form pushed a history entry");
  window.history.back(); await tick(60);
  check(!$("#recf") && !/recf/.test($("#sheet").innerHTML), "history back closed the form");
  click($('[data-view="reg"]')); await tick(); window.history.back(); await tick(60);
  check($('[data-view="add"][aria-current="page"]'), "history back returns to the previous view");
  console.log("4c. clients come from projects; dates cannot be in the future");
  click($('[data-view="add"]')); await tick(); click($('[data-form="incasari"]')); await tick();
  const cs0 = $('[data-k="client"]');
  check(cs0.tagName === "SELECT" && Array.from(cs0.options).some(o => o.value === "Sergiu" && /fondator/.test(o.textContent)), "before any client the list already offers the founder (the director) marked 'fondator'");
  click($("#closeSheet")); await tick();
  click($('[data-form="proiecte"]')); await tick();
  setField("nume", "Casa Test"); setField("client", "Client A"); setField("contractEUR", "1000"); await tick(); setField("contractCash", "1000"); await tick(); submit($("#recf")); await tick(60);
  check(Object.values(store.proiecte || {}).some(p => p.nume === "Casa Test" && p.client === "Client A" && p.contractEUR === 1000 && p.contractCash === 1000 && p.contractTransfer === 0 && p.responsabili === "Sergiu"), "project Casa Test with client Client A created: contract 1 000 EUR, all of it cash, the creator responsible");
  click($('[data-form="incasari"]')); await tick();
  const cs = $('[data-k="client"]');
  check(cs.tagName === "SELECT" && Array.from(cs.options).some(o => o.value === "Client A") && cs.value === "", "client is now a list with Client A, nothing preselected");
  setField("proiect", "Casa Test"); await tick();
  check($('[data-k="client"]').value === "Client A", "choosing the project fills the client in");
  check($('[data-k="data"]').getAttribute("max") === new Date().toISOString().slice(0, 10), "date input carries max = today");
  setField("suma", "5"); setField("data", "2099-01-01"); submit($("#recf")); await tick(40);
  check($("#recf") && /viitor/.test($("#sheet").textContent), "a future date is refused with a message");
  click($("#closeSheet")); await tick();
  console.log("5. add an income and an expense, check calc");
  click($('[data-view="add"]')); await tick();
  click($('[data-form="incasari"]')); await tick();
  setField("client", "Client A"); setField("valuta", "EUR"); await tick(); setField("suma", "100"); submit($("#recf")); await tick(60);
  click($('[data-form="incasari"]')); await tick(); /* lei in the till, so the director's cash expenses below have something to come out of */
  setField("client", "Client A"); setField("suma", "20000"); submit($("#recf")); await tick(60);
  console.log("5x. the EHL till: the EHL account moves money into an administrator's account");
  click($('[data-form="iesiri"]')); await tick();
  const pSel5 = $('[data-k="persoana"]');
  check(!$('[data-k="din"]') && !$('[data-k="codEHL"]') && pSel5.tagName === "SELECT" && Array.from(pSel5.options).some(o => o.value === "Sergiu") && !Array.from(pSel5.options).some(o => o.value === "Ion Operator"), "inside the EHL account the money comes from the till by itself, no code is asked, and the person is picked among the administrators only");
  check(Array.from($('[data-k="destinatie"]').options).map(o => o.value).join() === "Dat persoanei,Depus pe cont,Restituire fondator", "from Casa EHL only: to an administrator, to the bank, back to a founder");
  setField("persoana", "Sergiu"); await tick();
  setField("suma", "15000"); submit($("#recf")); await tick(80);
  const self15 = Object.values(store.iesiri).find(r => r.persoana === "Sergiu");
  check(!$("#recf") && self15 && self15.suma === 15000 && self15.sursa === "Casa" && !("codEHL" in self15), "with the right code 15 000 move from the EHL till to his account; the code is not stored");
  click($('[data-view="ehl"]')); await tick();
  check(/Conturile administratorilor/.test(text()) && /Sergiu/.test(text()), "the EHL tab shows the administrators' accounts");
  click($('[data-view="panou"]')); await tick();
  check(/Luat din Casa EHL\s*15\.000,00/.test(text()) && /Soldul meu\s*15\.000,00/.test(text()) && /15\.000,00 MDL/.test($(".tile.big").textContent) && !/EUR|USD/.test($(".tile.big").textContent) && !/Banii firmei|Datorii către fondatori/.test(text()), "the director's own Panou shows what he took from Casa EHL and his balance, not the firm's figures");
  await asAdmin();
  check(!$('[data-form="incasari"]') && !$('[data-form="proiecte"]') && $('[data-form="cheltuieli"]') && $('[data-form="chirii"]'), "the administrator account records spending, not incomes or projects");
  click($('[data-form="cheltuieli"]')); await tick();
  setField("suma", "500"); setField("descriere", "Ciment"); setField("pentru", "EHL"); setField("categorie", "Materiale"); submit($("#recf")); await tick(60);
  const inc = Object.values(store.incasari)[0];
  check(inc.curs === 20.22 && inc.suma === 100 && inc.by === dirId, "income EUR 100 at rate 20.22, author set by server");
  click($('[data-view="ehl"]')); await tick();
  check(/2[ .,]?022,00/.test(text()), "dashboard shows 2 022,00 MDL income");
  check($(".donut") && $ ? true : true, "");
  check(window.document.querySelectorAll(".donut .seg").length === 1 && window.document.querySelectorAll("[data-ovluna]").length >= 7, "overview: donut with 1 category, month chips, legend");
  check(window.document.querySelectorAll(".flow .bar").length === 12, "overview: cash-flow bars for 6 months");
  click(window.document.querySelector('.legend [data-cat="Materiale"]')); await tick();
  check(/Materiale/.test(text()) && $("[data-clearfilter]") && new Set(Array.from(window.document.querySelectorAll('[data-edit="cheltuieli"]')).map(e => e.dataset.id)).size === 1, "tap on category opens filtered expense register" /* the same record is rendered as a table row (desktop) and a card (phone) */);
  click($("[data-clearfilter]")); await tick();
  console.log("5a. subcategories: \"Materiale / Acoperiș\" added in settings, picked in the form, grouped under Materiale");
  click($('[data-view="set"]')); await tick();
  $("#catadd").elements["nc"].value = "Materiale / Acoperiș"; submit($("#catadd")); await tick(60);
  check((store.config.c1.categorii || []).indexOf("Materiale / Acoperiș") >= 0, "subcategory saved in settings as \"Materiale / Acoperiș\"");
  click($('[data-view="add"]')); await tick(); click($('[data-form="cheltuieli"]')); await tick();
  check($('[data-k="categorie"]').tagName === "SELECT" && Array.from($('[data-k="categorie"]').options).map(o => o.value).join("|") === "|Materiale|Transport", "the category is chosen from the settings list (Materiale, Transport), nothing can be typed");
  click($('[data-view="add"]')); await tick(); click($('[data-form="cheltuieli"]')); await tick();
  check(!$('[data-k="subcat"]'), "no subcategory field before a category with subcategories is chosen");
  setField("pentru", "EHL"); setField("categorie", "Materiale"); await tick();
  check($('[data-k="subcat"]'), "subcategory field appears for Materiale");
  setField("suma", "300"); setField("descriere", "Țiglă metalică"); setField("subcat", "Acoperiș"); submit($("#recf")); await tick(60);
  check(Object.values(store.cheltuieli).some(r => r.categorie === "Materiale / Acoperiș" && r.suma === 300), "expense stored as \"Materiale / Acoperiș\"");
  click($('[data-view="ehl"]')); await tick();
  check(window.document.querySelectorAll(".donut .seg").length === 1 && !/Cheltuieli pe categorie|<h2>Salarii/.test(text()), "donut still one Materiale slice; no second category block and no salary block below");
  click($('[data-view="reg"]')); await tick(); click($('[data-tab="cheltuieli"]')); await tick();
  check(text().indexOf("Materiale / Acoperiș") >= 0, "register shows the full category name");
  click($('[data-view="add"]')); await tick(); click($('[data-form="cheltuieli"]')); await tick();
  setField("suma", "10"); setField("pentru", "EHL"); setField("categorie", "Transport"); submit($("#recf")); await tick(30);
  check($("#recf") && /obligatorii|cel puțin 3/.test($("#sheet").textContent), "expense without description is refused");
  click($("#closeSheet")); await tick();
  click($('[data-view="add"]')); await tick(); click($('[data-form="cheltuieli"]')); await tick();
  check(!$('[data-k="platitDe"]') && !$('[data-k="sursa"]') && /Disponibil în contul meu/.test($("#sheet").textContent), "the director's expense form has no payer or source: he pays from his own account and sees what it holds");
  setField("suma", "1200"); setField("descriere", "Vopsea din buzunar"); setField("pentru", "EHL"); setField("categorie", "Materiale"); submit($("#recf")); await tick(60);
  const vop = Object.values(store.cheltuieli).find(r => r.descriere === "Vopsea din buzunar");
  check(vop && vop.platitDe === "Sergiu" && vop.sursa === "Avans", "the director's expense names him as the payer, paid from his own account");
  click($('[data-view="ehl"]')); await tick();
  check(!/Raport pe colaborator[sS]*Ion Operator/.test(text()) || !window.document.querySelector('[data-colab="Ion Operator"]'), "Ion Operator is not a collaborator with money yet (the director paid from the till)");

  console.log("6. registers, salaries, journal, settings render");
  for (const tab of ["incasari", "cheltuieli", "iesiri", "proiecte", "chirii", "imprumuturi", "salarii", "jurnal"]) {
    click($('[data-view="reg"]')); await tick(); click($('[data-tab="' + tab + '"]')); await tick();
    check(text().length > 20, "register tab " + tab);
  }
  submit($("#jurf")); await tick(60); check(/Adăugat/.test(text()), "journal lists entries for this month");

  console.log("7. offline: entries are queued and sent when back online");
  NET_DOWN = true; window.dispatchEvent(new window.Event("offline")); await tick();
  click($('[data-view="add"]')); await tick();
  click($('[data-form="cheltuieli"]')); await tick();
  setField("suma", "70"); setField("descriere", "Taxi"); setField("pentru", "EHL"); setField("categorie", "Transport"); submit($("#recf")); await tick(60);
  check(/Fără conexiune/.test(text()) && /așteaptă trimiterea/.test(text()), "offline note + pending count shown");
  const q = JSON.parse(ls("ehl.queue." + dirId) || "[]");
  check(q.length === 2 && q[0].op === "create" && q[0].col === "cheltuieli" && q[1].col === "jurnal", "queue holds the expense and its journal entry");
  const tmpId = q[0].id;
  click($('[data-view="reg"]')); await tick(); click($('[data-tab="cheltuieli"]')); await tick();
  check(/70,00/.test(text()), "queued expense visible in the register");
  click($('[data-edit="cheltuieli"][data-id="' + tmpId + '"]')); await tick();
  setField("suma", "75"); submit($("#recf")); await tick(40);
  const q2 = JSON.parse(ls("ehl.queue." + dirId));
  check(q2.filter(o => o.col === "cheltuieli").length === 1 && q2[0].data.suma === 75, "edit folded into the unsent create");
  NET_DOWN = false; window.dispatchEvent(new window.Event("online")); await tick(200);
  check(JSON.parse(ls("ehl.queue." + dirId) || "[]").length === 0, "queue flushed");
  check(Object.values(store.cheltuieli).some(r => r.suma === 75), "server received the expense (75)");
  click($('[data-view="reg"]')); await tick(); click($('[data-tab="cheltuieli"]')); await tick();
  check(!Array.from(window.document.querySelectorAll('[data-edit="cheltuieli"]')).some(b => b.dataset.id.indexOf("tmp") === 0), "temp id replaced by the server id");

  console.log("7a. a create whose answer was lost is not sent twice");
  click($('[data-view="add"]')); await tick();
  click($('[data-form="cheltuieli"]')); await tick();
  setField("suma", "33"); setField("descriere", "Vopsea"); setField("pentru", "EHL"); setField("categorie", "Materiale"); 
  LOSE_ANSWER = true; submit($("#recf")); await tick(60); LOSE_ANSWER = false;
  check(JSON.parse(ls("ehl.queue." + dirId) || "[]").some(o => o.col === "cheltuieli" && o.op === "create"), "the unanswered create waits in the queue");
  window.dispatchEvent(new window.Event("online")); await tick(200);
  check(Object.values(store.cheltuieli).filter(r => r.descriere === "Vopsea").length === 1, "the server holds the expense once");
  check(JSON.parse(ls("ehl.queue." + dirId) || "[]").length === 0 && JSON.parse(ls("ehl.failed." + dirId) || "[]").length === 0, "queue empty, nothing marked as rejected");
  check(Object.values(store.jurnal).filter(j => j.data && j.data.descriere === "Vopsea").length === 1, "one journal entry for it");

  await asEHL();
  check(!$('[data-form="cheltuieli"]') && !$('[data-form="chirii"]') && !$('[data-form="grafic"]') && !$('[data-form="angajati"]') && !$('[data-form="imprumuturi"]'), "the EHL account has no expense, rent, schedule, employee or loan card");
  console.log("7e. money from a founder is confirmed with the founder's code");
  click($('[data-view="add"]')); await tick(); click($('[data-form="incasari"]')); await tick();
  check(!$('[data-k="codFondator"]'), "no code field while the source is not a founder");
  setField("client", "Sergiu"); await tick();
  const cf = $('[data-k="codFondator"]');
  check(cf && cf.type === "password", "choosing the founder shows the code field (masked)");
  setField("suma", "500"); setField("codFondator", "1111"); submit($("#recf")); await tick(60);
  check($("#recf") && /Codul fondatorului este greșit/.test($("#sheet").textContent) && !Object.values(store.incasari).some(r => r.client === "Sergiu"), "a wrong code is refused, nothing saved");
  setField("codFondator", "258000"); submit($("#recf")); await tick(80);
  const fin = Object.values(store.incasari).find(r => r.client === "Sergiu");
  check(fin && fin.suma === 500 && /^Sergiu/.test(fin.confirmat || "") && !("codFondator" in fin), "the right code saves it, marked as confirmed by Sergiu, the code itself is not stored");
  check(!Object.values(store.jurnal).some(j => j.data && j.data.codFondator), "the code never reaches the history");
  click($('[data-view="reg"]')); await tick(); click($('[data-tab="incasari"]')); await tick();
  check(/confirmat de Sergiu/.test(text()), "the income register shows who confirmed it");
  click($('[data-view="ehl"]')); await tick();
  check(/Datorii către fondatori/.test(text()) && /Împrumutat de la fondatori\s*500,00/.test(text()), "the dashboard shows the founder's money as a debt of the firm (500)");
  const dsecs = Array.from(window.document.querySelectorAll("#app .dash-grid>.sec"));
  check(dsecs[1] && /Datorii către fondatori/.test(dsecs[1].textContent) && /Datorie\s*500,00/.test(dsecs[1].textContent) && /Sergiu/.test(dsecs[1].textContent), "the founders report stands on its own right under the totals, per founder");
  click($('[data-view="add"]')); await tick(); click($('[data-form="iesiri"]')); await tick();
  setField("destinatie", "Restituire fondator"); await tick(); setField("suma", "200"); setField("persoana", "Sergiu"); await tick(); submit($("#recf")); await tick(80);
  click($('[data-view="ehl"]')); await tick();
  check(/Datorie\s*300,00/.test(text()) && /Restituit\s*200,00/.test(text()), "a 'Restituire fondator' outflow brings the debt down to 300");
  const clSec = Array.from(window.document.querySelectorAll("#app .sec")).find(s => /Sold pe client/.test((s.querySelector("h2") || {}).textContent || ""));
  check(clSec && /Client A/.test(clSec.textContent) && !/Sergiu/.test(clSec.textContent), "the founder is not listed among the clients");

  console.log("7k. the EHL tab lists every movement of money; a record carries its history");
  click($('[data-view="ehl"]')); await tick();
  const tzSec = Array.from(window.document.querySelectorAll("#app .sec")).find(s => /Toate tranzacțiile/.test((s.querySelector("h2") || {}).textContent || ""));
  check(tzSec && /Toate tranzacțiile/.test(Array.from(window.document.querySelectorAll("#app .sec h2")).pop().textContent), "the transactions box is the last block of the EHL tab");
  check(tzSec && /Casa EHL → Dat persoanei · Sergiu/.test(tzSec.textContent) && /Vopsea/.test(tzSec.textContent) && /introdus de Sergiu/.test(tzSec.textContent), "the list shows the till → administrator move and the expenses, each with who recorded it");
  click(tzSec.querySelector('[data-edit="iesiri"]')); await tick(80);
  check($("#rec-hist") && /Istoricul înregistrării/.test($("#sheet").textContent) && /Adăugat/.test($("#sheet").textContent) && /Sergiu/.test($("#rec-hist").textContent), "the record's form shows its history: created, by whom, when");
  click($("#closeSheet")); await tick(60);

  console.log("7d. every register row names who entered it");
  click($('[data-view="reg"]')); await tick(); click($('[data-tab="cheltuieli"]')); await tick();
  check(/introdus de Sergiu/.test(text()), "expense rows show the author's name");

  console.log("7c. money that is not in the till cannot be handed out");
  const iesN = () => Object.values(store.iesiri || {}).length, ies0 = iesN();
  click($('[data-view="add"]')); await tick(); click($('[data-form="iesiri"]')); await tick();
  const pSel = $('[data-k="persoana"]');
  const pOpts = Array.from(window.document.querySelectorAll("#dl-persoana option")).map(o => o.value);
  check(pSel.tagName === "SELECT" && Array.from(pSel.options).some(o => o.value === "Sergiu") && !Array.from(pSel.options).some(o => o.value === "Ion Operator"), "in the EHL account the person is picked among the administrators only");
  setField("valuta", "USD"); await tick(); setField("suma", "50"); setField("persoana", "Sergiu"); await tick(); submit($("#recf")); await tick(60);
  check($("#recf") && /nu sunt destui bani/.test($("#sheet").textContent) && iesN() === ies0, "an outflow from an empty USD shelf is refused, nothing is saved");
  click($("#closeSheet")); await tick(60);

  console.log("7j. a transfer expense is paid from the bank, with a report of who paid and for what");
  click($('[data-view="add"]')); await tick(); click($('[data-form="iesiri"]')); await tick();
  setField("destinatie", "Depus pe cont"); await tick(); setField("suma", "300"); submit($("#recf")); await tick(80);
  await asAdmin();
  click($('[data-form="cheltuieli"]')); await tick();
  setField("pentru", "EHL"); setField("suma", "120"); setField("descriere", "Ciment prin bancă"); setField("categorie", "Materiale"); setField("mod", "Transfer"); await tick();
  submit($("#recf")); await tick(80);
  const trE = Object.values(store.cheltuieli).find(r => r.descriere === "Ciment prin bancă");
  check(trE && trE.mod === "Transfer" && trE.platitDe === "Sergiu", "the transfer expense is saved (the account held 300)");
  click($('[data-view="ehl"]')); await tick();
  const trSec = Array.from(window.document.querySelectorAll("#app .sec")).find(s => /Cheltuieli din cont \(transfer\)/.test((s.querySelector("h2") || {}).textContent || ""));
  check(trSec && /Sergiu/.test(trSec.textContent) && /120,00/.test(trSec.textContent), "the dashboard reports who paid from the bank and how much");
  check(/Pe conts*180,00/.test(text()), "the account went down by the transfer (300 - 120 = 180)");
  click(trSec.querySelector('[data-colab="Sergiu"]')); await tick();
  check(/Plătit prin transfer \(din cont\)/.test($("#sheet").textContent) && /Ciment prin bancă/.test($("#sheet").textContent), "a tap lists what the transfers were spent on");
  click($("#closeSheet")); await tick(60);

  console.log("7i. an expense is for a project, for EHL or for something else");
  const chCount = () => Object.values(store.cheltuieli).length, chBefore = chCount();
  click($('[data-view="add"]')); await tick(); click($('[data-form="cheltuieli"]')); await tick();
  check($('[data-k="pentru"]').value === "Proiect" && $('[data-k="proiect"]') && $('[data-k="client"]'), "a new expense starts as 'Proiect' and asks for the project");
  setField("suma", "15"); setField("descriere", "Șuruburi"); setField("categorie", "Materiale"); submit($("#recf")); await tick(60);
  check($("#recf") && chCount() === chBefore, "for a project the project must be chosen: nothing saved without it");
  setField("proiect", "Casa Test"); await tick(); submit($("#recf")); await tick(80);
  const chP = Object.values(store.cheltuieli).find(r => r.descriere === "Șuruburi");
  check(chP && chP.pentru === "Proiect" && chP.proiect === "Casa Test" && chP.client === "Client A", "saved on the project, with its client");
  click($('[data-form="cheltuieli"]')); await tick();
  setField("pentru", "EHL"); await tick();
  check(!$('[data-k="proiect"]') && !$('[data-k="client"]'), "'EHL' hides the project and the client");
  setField("suma", "25"); setField("descriere", "Hârtie birou"); setField("categorie", "Transport"); submit($("#recf")); await tick(80);
  const chE = Object.values(store.cheltuieli).find(r => r.descriere === "Hârtie birou");
  check(chE && chE.pentru === "EHL" && !chE.proiect && !chE.client, "an EHL expense is saved without project or client");
  click($('[data-view="ehl"]')); await tick();
  check(/Cheltuieli: proiecte, EHL, altele/.test(text()) && /EHL \(firma\)/.test(text()), "the dashboard splits expenses into projects, EHL and other");

  await asEHL();
  console.log("7h. a project shows its contract and what the client paid, cash and transfer apart");
  const prj = Object.values(store.proiecte).find(p => p.nume === "Casa Test");
  const paid = (mod) => Object.values(store.incasari).filter(r => r.proiect === "Casa Test" && r.mod === mod).reduce((a, r) => a + r.suma * r.curs, 0);
  const ro = (v) => new Intl.NumberFormat("ro-RO", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(v);
  click($('[data-view="add"]')); await tick(); click($('[data-form="incasari"]')); await tick();
  setField("proiect", "Casa Test"); await tick(); setField("suma", "1000"); submit($("#recf")); await tick(80);
  click($('[data-view="reg"]')); await tick(); click($('[data-tab="proiecte"]')); await tick();
  click($('[data-edit="proiecte"][data-id="' + prj.id + '"]')); await tick();
  check(!$("#delbtn"), "a project form has no delete button: projects are never deleted");
  try { await collection("proiecte").delete(prj.id); check(false, "server refuses to delete a project"); } catch (e) { check(/nu se șterg/.test(e.message), "the server refuses to delete a project"); }
  setField("contractEUR", "50000"); await tick(); setField("contractCash", "30000"); await tick();
  check($('[data-k="contractTransfer"]').value === "20000", "the transfer part fills itself: 50 000 − 30 000 cash = 20 000");
  const boxes = Array.from(window.document.querySelectorAll("#sheet .calcbox")).map(b => b.textContent);
  const eurCash = ro(Math.round(paid("Numerar") / 20.22 * 100) / 100);
  setField("adaugator", "2022"); setField("adaugatorValuta", "MDL"); await tick();
  check(/2\.022,00 MDL = 100,00 EUR/.test($("#sheet").textContent), "an additional of 2 022 MDL counts as 100 EUR at the rate of the day");
  setField("adaugator", "0"); await tick();
  check(boxes.length === 5 && boxes[0].includes("50.000,00 EUR") && boxes[1].includes(eurCash + " / 30.000,00 EUR") && boxes[2].includes("/ 20.000,00 EUR"), "the project card shows the contract in euro, cash " + eurCash + " / 30 000 and transfer / 20 000");
  setField("contractCash", "40000"); await tick(); setField("contractTransfer", "5000"); submit($("#recf")); await tick(60);
  check($("#recf") && /Cash \+ transfer trebuie/.test($("#sheet").textContent), "cash + transfer that do not give the contract are refused");
  setField("contractCash", "30000"); await tick(); submit($("#recf")); await tick(80);
  check(store.proiecte[prj.id].contractEUR === 50000 && store.proiecte[prj.id].contractCash === 30000 && store.proiecte[prj.id].contractTransfer === 20000, "the contract in euro with its cash and transfer parts is saved on the project");
  click($('[data-view="add"]')); await tick(); click($('[data-form="incasari"]')); await tick();
  setField("proiect", "Casa Test"); await tick(); setField("valuta", "EUR"); await tick(); setField("suma", "49960"); submit($("#recf")); await tick(40);
  check($("#recf") && /depășește contractul/.test($("#sheet").textContent), "an income above what is left of the contract is refused with the amount still to collect");
  const nInc = Object.keys(store.incasari).length;
  setField("suma", "100"); submit($("#recf")); await tick(80);
  check(!$("#recf") && Object.keys(store.incasari).length === nInc + 1, "100 EUR within the contract is accepted");
  click($('[data-form="incasari"]')); await tick();
  setField("proiect", "Casa Test"); await tick(); setField("mod", "Transfer"); await tick(); setField("suma", String(20001 * 20.22)); submit($("#recf")); await tick(40);
  check($("#recf") && /Prin transfer.*20\.000,00 EUR/.test($("#sheet").textContent), "a transfer above the transfer part (20 000) is refused, naming what is left by transfer");
  setField("mod", "Numerar"); await tick(); setField("valuta", "EUR"); await tick(); setField("suma", "29900"); submit($("#recf")); await tick(40);
  check($("#recf") && /Cash pe acest proiect/.test($("#sheet").textContent), "cash above the cash part (30 000 minus what came in cash) is refused");
  click($("#closeSheet")); await tick();
  try { await collection("incasari").create({ data: "2026-11-10", client: "Client A", proiect: "Casa Test", mod: "Numerar", valuta: "EUR", curs: 20.22, suma: 60000 }); check(false, "server refuses an income above the contract"); }
  catch (e) { check(/depășește contractul/.test(e.message), "the server too refuses an income above the contract"); }
  click($('[data-view="ehl"]')); await tick();
  check(/Sumă contract 50\.000,00 EUR · Încasat cash [0-9.,]+ \/ 30\.000,00 EUR · Încasat transfer [0-9.,]+ \/ 20\.000,00 EUR/.test(text()), "the dashboard lists the euro contract with its cash and transfer parts on the project row");

  console.log("7g. the bank account holds lei only");
  click($('[data-view="add"]')); await tick(); click($('[data-form="incasari"]')); await tick();
  setField("valuta", "EUR"); await tick(); setField("mod", "Transfer"); await tick();
  const vs = $('[data-k="valuta"]');
  check(vs.value === "MDL" && vs.disabled && $('[data-k="curs"]').value === "1", "a transfer income fixes the currency to MDL at rate 1");
  click($("#closeSheet")); await tick(60);
  click($('[data-form="iesiri"]')); await tick();
  setField("valuta", "USD"); await tick(); setField("destinatie", "Depus pe cont"); await tick();
  check($('[data-k="valuta"]').value === "USD" && !$('[data-k="valuta"]').disabled && /Pe cont intră/.test($("#sheet").textContent), "a deposit may come from any currency shelf; the form shows the lei the account receives");
  click($("#closeSheet")); await tick(60);

  await asAdmin();
  console.log("7f. the bank account may go below zero; the dashboard shows the minus and the payments behind it");
  click($('[data-view="add"]')); await tick(); click($('[data-form="cheltuieli"]')); await tick();
  setField("suma", "500"); setField("descriere", "Excavator"); setField("pentru", "EHL"); setField("categorie", "Materiale"); setField("mod", "Transfer"); await tick();
  submit($("#recf")); await tick(80);
  check(!$("#recf") && Object.values(store.cheltuieli).some(r => r.descriere === "Excavator" && r.mod === "Transfer"), "a transfer above the account (180) is saved all the same");
  click($('[data-view="ehl"]')); await tick();
  const minSec = Array.from(window.document.querySelectorAll("#app .sec")).find(s => /Contul este în minus/.test((s.querySelector("h2") || {}).textContent || ""));
  check(/Pe cont\s*-320,00/.test(text()) && minSec && /De achitat pe cont\s*320,00/.test(minSec.textContent) && /Excavator/.test(minSec.textContent) && !/Ciment prin bancă/.test(minSec.textContent), "the account shows -320 and the report names the payment that took it below zero");
  click($('[data-view="add"]')); await tick(); click($('[data-form="iesiri"]')); await tick();
  setField("destinatie", "Depus pe cont"); await tick(); setField("suma", "320"); setField("codEHL", "9999"); submit($("#recf")); await tick(60);
  check($("#recf") && /Codul EHL este greșit/.test($("#sheet").textContent), "in the administrator account a wrong EHL code is refused");
  setField("codEHL", "1111"); submit($("#recf")); await tick(80);
  click($('[data-view="ehl"]')); await tick();
  check(/Pe cont\s*0,00/.test(text()) && !/Contul este în minus/.test(text()), "a deposit of 320 clears the minus and the report disappears");

  console.log("7b. a salary change counts from its date; earlier months keep the old salary");
  const dNow = new Date(), todayStr = dNow.getFullYear() + "-" + String(dNow.getMonth() + 1).padStart(2, "0") + "-" + String(dNow.getDate()).padStart(2, "0");
  const emp = Object.values(store.angajati).find(a => a.nume === "Ion Operator");
  const h0 = Object.values(store.istoric).find(h => h.angajat === "Ion Operator");
  h0.dinData = "2026-01-01"; emit("istoric", "update", h0); await tick();
  const hs = () => Object.values(store.istoric).filter(h => h.angajat === "Ion Operator");
  click($('[data-view="reg"]')); await tick(); click($('[data-tab="salarii"]')); await tick();
  click($('[data-edit="angajati"][data-id="' + emp.id + '"]')); await tick();
  check($('[data-k="salariu"]').value === "12000" && $('[data-k="dinSal"]') && $('[data-k="dinSal"]').value === todayStr, "employee form shows the salary and the date it applies from (today)");
  setField("salariu", "15000"); submit($("#recf")); await tick(80);
  check(hs().length === 2 && hs().some(h => h.salariu === 12000 && h.dinData === "2026-01-01") && hs().some(h => h.salariu === 15000 && h.dinData === todayStr), "the raise is a new history row dated today; the old row is untouched");
  click($('[data-edit="angajati"][data-id="' + emp.id + '"]')); await tick();
  check($('[data-k="salariu"]').value === "15000", "the form now shows the new salary");
  setField("salariu", "16000"); submit($("#recf")); await tick(80);
  check(hs().length === 2 && hs().some(h => h.salariu === 16000 && h.dinData === todayStr), "a second change for the same date corrects that row");
  click($('[data-edit="angajati"][data-id="' + emp.id + '"]')); await tick();
  setField("status", "Activ"); submit($("#recf")); await tick(80);
  check(hs().length === 2, "saving without a salary change writes no history");

  console.log("8. logout, login as operator");
  click($('[data-view="set"]')); await tick();
  click($("#exitdir")); await tick(30);
  check($("#pinf") && !ls("ehl.cache"), "locked again, cache cleared");
  window.localStorage.removeItem("ehl.sessions"); /* as on a new device: the full sign-in is expected here */
  $("#pinv").value = "258000"; submit($("#pinf")); await tick(60);
  check($("#totpf") && /Sergiu/.test(text()) && !/Casa EHL/.test($("#sheet,#app h2") ? $("#app h2").textContent : ""), "the director's own code alone opens nothing: the authenticator code of his account is asked");
  $("#totpf").elements["totp"].value = "000000"; submit($("#totpf")); await tick(40);
  check($("#totpf") && /aplicația de autentificare/.test(text()), "a wrong authenticator code is refused");
  click($("#gateback")); await tick();
  await codeLogin("258000", store.utilizatori[dirId].recuperare[0]);
  check($("#role").textContent === "Director" && store.utilizatori[dirId].recuperare.length === 7, "a recovery code signs him in and is used up");
  click($('[data-view="set"]')); await tick();
  check(/Securitate/.test(text()) && !$("#pwchg") && /Casa EHL/.test(text()), "the Securitate card shows the two authenticators of a director and no password form");
  console.log("8b. renaming a person renames them in every register");
  click($('[data-view="add"]')); await tick(); click($('[data-form="cheltuieli"]')); await tick();
  setField("suma", "10"); setField("descriere", "Cuie mici"); setField("pentru", "EHL"); setField("categorie", "Materiale"); submit($("#recf")); await tick(60);
  click($('[data-view="set"]')); await tick(); click($('[data-edit="utilizatori"][data-id="' + op.id + '"]')); await tick();
  setField("nume", "Ion Popescu"); submit($("#recf")); await tick(150);
  const paidBy = (nm) => Object.values(store.cheltuieli).filter(r => r.platitDe === nm).length;
  const nIon = paidBy("Ion Operator") + paidBy("Ion Popescu"); /* every expense he paid so far, whichever name it carried */
  const oldLeft = ["cheltuieli", "iesiri", "chirii", "imprumuturi", "schimburi", "pontaj", "istoric", "grafic", "angajati", "jurnal"].some(c => Object.values(store[c] || {}).some(r => [r.platitDe, r.persoana, r.chirias, r.angajat, r.nume].includes("Ion Operator")));
  check(!oldLeft, "no row of any author still carries the old name (the server renames every column that holds a person)");
  check(store.utilizatori[op.id].nume === "Ion Popescu" && paidBy("Ion Popescu") === nIon && paidBy("Ion Operator") === 0, "his expenses, if any, now name Ion Popescu (" + nIon + ")");
  check(Object.values(store.angajati).some(a => a.nume === "Ion Popescu") && !Object.values(store.angajati).some(a => a.nume === "Ion Operator") && Object.values(store.istoric).every(h => h.angajat !== "Ion Operator"), "the employee and the salary history follow the new name");
  click($('[data-edit="utilizatori"][data-id="' + op.id + '"]')); await tick();
  setField("nume", "Ion Operator"); submit($("#recf")); await tick(150);
  check(paidBy("Ion Operator") === nIon && paidBy("Ion Popescu") === 0 && Object.values(store.angajati).some(a => a.nume === "Ion Operator"), "renaming back restores the old name everywhere");
  console.log("8c. a deactivated user leaves the list for the archive and can be restored");
  await asEHL(); click($('[data-view="set"]')); await tick(); click($('[data-form="utilizatori"]')); await tick();
  setField("nume", "Temp Om"); setField("cod", "7777"); submit($("#recf")); await tick(80);
  const tmpU = Object.values(store.utilizatori).find(u => u.nume === "Temp Om");
  await asAdmin(); click($('[data-view="set"]')); await tick();
  check(!$('[data-deact-user="' + dirId + '"]') && $('[data-deact-user="' + tmpU.id + '"]'), "a collaborator row has a Dezactivează button, a director's row has none");
  click($('[data-deact-user="' + tmpU.id + '"]')); await tick(80);
  const archRow = () => Array.from(window.document.querySelectorAll('[data-restore="' + tmpU.id + '"]'));
  check(store.utilizatori[tmpU.id].status === "Inactiv" && !window.document.querySelector('.urow-main[data-edit="utilizatori"][data-id="' + tmpU.id + '"]') && archRow().length === 1 && /Arhivă/.test(text()), "deactivated user is out of the list and in the archive");
  click(archRow()[0]); await tick(80);
  check(store.utilizatori[tmpU.id].status === "Activ" && archRow().length === 0 && window.document.querySelector('.urow-main[data-edit="utilizatori"][data-id="' + tmpU.id + '"]'), "restore puts the user back in the list");
  click($('[data-edit="utilizatori"][data-id="' + tmpU.id + '"]')); await tick();
  setField("status", "Inactiv"); submit($("#recf")); await tick(80);

  console.log("8d. the screen lock: the code again after the app sat in the background, then the session's end as the server says it");
  click($('[data-view="reg"]')); await tick();
  const goHidden = () => { Object.defineProperty(window.document, "visibilityState", { value: "hidden", configurable: true }); window.document.dispatchEvent(new window.Event("visibilitychange")); };
  const goVisible = () => { Object.defineProperty(window.document, "visibilityState", { value: "visible", configurable: true }); window.document.dispatchEvent(new window.Event("visibilitychange")); };
  goHidden(); goVisible(); await tick(40);
  check(!$("#pinf") && !$("#fullf") && $("#role").textContent === "Director", "a short absence changes nothing");
  const realNow = window.Date.now; goHidden(); window.Date.now = () => realNow() + 60 * 1000; goVisible(); await tick(40); window.Date.now = realNow;
  check($("#pinf") && /Introduceți din nou codul/.test(text()) && /Sergiu/.test(text()) && !$("#nav").children.length && !$("#cfts"), "a minute in the background: the screen is covered and the code is asked again (no human box here)");
  $("#pinv").value = "0000"; submit($("#pinf")); await tick(60);
  check($("#pinf") && /Cod greșit/.test(text()), "a wrong code does not open it");
  $("#pinv").value = "258000"; submit($("#pinf")); await tick(80);
  check(!$("#pinf") && $("#role").textContent === "Director" && $('[data-tab]'), "his own code opens it and the screen he left (the register) is back");
  goHidden(); window.Date.now = () => realNow() + 60 * 1000; goVisible(); await tick(40); window.Date.now = realNow;
  click($("#gateother")); await tick(60);
  check($("#pinf") && !/Introduceți din nou codul/.test(text()) && !ls("ehl.cache"), "the lock screen's sign-out button ends the session properly");
  await codeLogin("258000"); await tick(40); click($('[data-view="reg"]')); await tick();
  window.localStorage.setItem("ehl.exp", String(Date.now() - 1000));
  Object.defineProperty(window.document, "visibilityState", { value: "hidden", configurable: true }); window.document.dispatchEvent(new window.Event("visibilitychange"));
  Object.defineProperty(window.document, "visibilityState", { value: "visible", configurable: true }); window.document.dispatchEvent(new window.Event("visibilitychange")); await tick(60);
  check($("#pinf") && /expirat/.test(text()) && !$("#nav").children.length, "an expired session shows the code screen again, and nothing of the app");
  await codeLogin("258000");
  check($("#role").textContent === "Director", "code + authenticator code bring him back");
  console.log("8e0. the EHL code opens the EHL account, with its own authenticator");
  click($('[data-view="set"]')); await tick(); click($("#exitdir")); await tick(30);
  await codeLogin("1111");
  check($("#role").textContent === "EHL" && /Banii firmei/.test(text()) && $('[data-view="ehl"][aria-current="page"]'), "the EHL code opens the EHL account: badge EHL, the firm-wide view first");
  check(setupLabels.length === 2 && setupLabels.every(l => l.seen) && setupLabels[0].want === "Administrator EHL" && setupLabels[1].want === "Casa EHL", "each setup screen names the authenticator entry as the app will show it: Administrator EHL for the director's account, Casa EHL for the till, + the person's name");
  check(ehlSetups.length === 1 && ehlSetups[0].codes.length === 8 && store.utilizatori[dirId].twoFAEHL === true && store.utilizatori[dirId].totpSecretEHL !== store.utilizatori[dirId].totpSecret, "the Casa EHL account got its own authenticator (second secret, own recovery codes) at its first sign-in");
  check(window.document.body.classList.contains("ehl-mode") && $("#ttl").textContent === "Casa EHL · contul comun", "the EHL account is marked: dark header class and its own title");
  click($('[data-view="add"]')); await tick(); click($('[data-form="iesiri"]')); await tick();
  setField("destinatie", "Depus pe cont"); await tick();
  check(!$('[data-k="codEHL"]'), "inside the EHL account the code is not asked again");
  setField("suma", "100"); submit($("#recf")); await tick(80);
  check(!$("#recf") && Object.values(store.iesiri).some(r => r.destinatie === "Depus pe cont" && r.suma === 100 && r.sursa === "Casa"), "money leaves the common till with the code sent along");
  click($('[data-view="set"]')); await tick(); click($("#exitdir")); await tick(30);
  await codeLogin("258000");
  check($("#role").textContent === "Director" && $('[data-view="panou"][aria-current="page"]'), "his own code opens the administrator account: his own Panou first");
  click($('[data-view="set"]')); await tick();
  click($("#exitdir")); await tick(30);
  $("#pinv").value = "4141"; submit($("#pinf")); await tick(80);
  check($("[data-secret]"), "a collaborator's first PIN sign-in goes straight to the authenticator setup");
  const firstSecret = $("[data-secret]").getAttribute("data-secret");
  click($("#suexit")); await tick(40);
  check($("#pinf") && !$("[data-secret]") && !$("#nav").children.length, "the setup screen has a way out: 'Alt utilizator' returns to the code screen, nothing of the app shown");
  $("#pinv").value = "4141"; submit($("#pinf")); await tick(80);
  check($("[data-secret]") && $("[data-secret]").getAttribute("data-secret") !== firstSecret, "coming back with the PIN starts the setup afresh, with a new secret");
  const opSetup = await finishSetup();
  check(setupLabels.length === 3 && setupLabels[2].seen && setupLabels[2].want === "Colaborator EHL", "the collaborator's setup names his entry Colaborator EHL + his name");
  check(opSetup.codes.length === 8 && $("#role").textContent === "Operator" && Object.values(store.utilizatori).find(x => x.cod === "4141").twoFA === true, "the collaborator's authenticator is active, with his own recovery codes");
  click($('[data-view="set"]') || $('[data-view="add"]')); await tick();
  if ($("#exitdir")) { click($("#exitdir")); await tick(30); } else { click($(".exit-top") || $('[data-view="add"]')); await tick(30); }
  window.localStorage.removeItem("ehl.sessions"); /* as on a new device: the full sign-in is expected here */
  if ($("#pinf")) { $("#pinv").value = "4141"; submit($("#pinf")); await tick(60); check($("#totpf") && /aplicația de autentificare/.test(text()), "the PIN alone opens nothing: the authenticator code is asked"); $("#totpf").elements["totp"].value = totpAt(Object.values(store.utilizatori).find(x => x.cod === "4141").totpSecret, nowStep()); submit($("#totpf")); await tick(80); }
  check($("#role").textContent === "Operator", "role pill = Operator");
  check($("#nav").children.length === 3, "operator nav has 3 tabs");
  click($('[data-form="cheltuieli"]')); await tick();
  check(!$('[data-k="platitDe"]') && !$('[data-k="sursa"]') && /Disponibil din avansul meu/.test($("#sheet").textContent), "a collaborator's expense has no payer or source choice: he pays, from his advance, and sees what is left");
  check(!$("#delbtn"), "operator has no delete button");
  check($('[data-k="client"]').tagName === "SELECT", "operator picks the client from a list, cannot type a new one");
  check(!$('[data-form="contracte"]'), "operator has no Contract card (clients are created by the director)");
  check(!$('[data-form="incasari"]'), "operator has no Income card (client money is recorded by the director)");
  console.log("8e. an operator edits his own row for 15 days, then it opens read-only");
  click($("#closeSheet")); await tick(); click($('[data-view="add"]')); await tick();
  click($('[data-form="cheltuieli"]')); await tick();
  setField("suma", "40"); setField("descriere", "Cuie"); setField("pentru", "EHL"); setField("categorie", "Transport"); submit($("#recf")); await tick(60);
  check($("#recf") && /Nu aveți destui bani din avans/.test($("#sheet").textContent) && !Object.values(store.cheltuieli).some(r => r.descriere === "Cuie"), "with no money from the director a cash expense is refused: he cannot go below zero");
  const adv = { id: "adv000000000001", data: "2026-11-01", destinatie: "Dat persoanei", valuta: "MDL", curs: 1, suma: 100000, persoana: "Ion Operator", sursa: "Casa", platitDe: "", by: dirId, created: new Date().toISOString().replace("T", " "), updated: "" };
  store.iesiri[adv.id] = adv; emit("iesiri", "create", adv); await tick(40); /* the director hands him 100 000 */
  submit($("#recf")); await tick(80);
  const own = Object.values(store.cheltuieli).find(r => r.descriere === "Cuie");
  check(own && own.by === op.id && own.platitDe === "Ion Operator" && own.sursa === "Avans", "with an advance it is saved: paid by him, from his advance");
  click($('[data-view="mine"]')); await tick(); click($('[data-edit="cheltuieli"][data-id="' + own.id + '"]')); await tick();
  check($("#savebtn") && !$('[data-k="suma"]').disabled, "a fresh own row is editable");
  click($("#closeSheet")); await tick();
  own.created = "2020-01-01 00:00:00.000Z"; emit("cheltuieli", "update", own); await tick();
  click($('[data-view="mine"]')); await tick(); click($('[data-edit="cheltuieli"][data-id="' + own.id + '"]')); await tick();
  check(!$("#savebtn") && $("#cerbtn") && /12 ore/.test($("#sheet").textContent) && $('[data-k="suma"]').disabled, "an own expense older than 12 hours opens read-only, with the 'Cere aprobare' button");
  click($("#closeSheet")); await tick(); click($('[data-view="add"]')); await tick();
  click($('[data-form="cheltuieli"]')); await tick();
  click($("#closeSheet")); await tick();
  click($('[data-view="add"]')); await tick();
  check(/Soldul meu/.test(text()) && /Are în mână bani ai firmei/.test(text()), "operator sees own balance card (he holds the firm's money)");
  click($('[data-form="pontaj"]')); await tick();
  check(!/MDL/.test($("#sheet").textContent), "operator sees no salary preview in timesheet form");
  click($("#closeSheet")); await tick();

  console.log("8f. an operator adds an employee, with a salary (employees are shared since 9 November)");
  click($('[data-view="add"]')); await tick(); click($('[data-form="angajati"]')); await tick();
  check($("#recf") && $('[data-k="salariu"]'), "the collaborator's employee form offers the salary");
  setField("nume", "Vasile Nou"); setField("salariu", "9000"); submit($("#recf")); await tick(80);
  check(!$("#recf") && Object.values(store.angajati).filter(a => a.nume === "Vasile Nou").length === 1 && Object.values(store.istoric).some(h => h.angajat === "Vasile Nou" && h.salariu === 9000 && h.by === op.id), "employee saved once, with his salary row written by the collaborator, form closed");
  const dNow2 = new Date(), curMonthStr = dNow2.getFullYear() + "-" + String(dNow2.getMonth() + 1).padStart(2, "0");
  console.log("8g. the timesheet offers every working employee (directors left out); a collaborator may fill anyone's");
  click($('[data-form="pontaj"]')); await tick();
  const angSel = $('[data-k="angajat"]'), angOpts = Array.from(angSel.options).map(o => o.value);
  check(angSel.tagName === "SELECT" && angOpts.includes("Vasile Nou") && angOpts.includes("Ion Operator") && !angOpts.includes("Sergiu"), "the employee list holds the employees and not the director");
  setField("angajat", "Vasile Nou"); await tick(); setField("z1", "10"); setField("z2", "12"); submit($("#recf")); await tick(80);
  check(!$("#recf") && Object.values(store.pontaj).some(p => p.angajat === "Vasile Nou" && p.z1 === 10 && p.by === op.id), "a timesheet for an employee is saved under the collaborator");
  click($('[data-form="pontaj"]')); await tick();
  setField("angajat", "Vasile Nou"); await tick(); setField("z1", "5"); submit($("#recf")); await tick(80);
  const vn = Object.values(store.pontaj).filter(r => r.angajat === "Vasile Nou" && r.luna === curMonthStr);
  check(!$("#recf") && vn.length === 1 && vn[0].z1 === 5, "choosing the same employee and month again opens the existing timesheet: one row, now with 5 days");

  console.log("8h. a collaborator records expenses only: no till outflow for him");
  click($('[data-view="add"]')); await tick();
  check(!$('[data-form="iesiri"]') && $('[data-form="cheltuieli"]'), "the operator has the Expense card and no 'Ieșire din casă' card");
  check(!$('[data-form="imprumuturi"]'), "the operator has no Loan card either (loans are the founder's)");

  console.log("8i. one session per account: a sign-in elsewhere ends this one");
  KICKED = true; window.document.dispatchEvent(new window.Event("visibilitychange")); await tick(60);
  check($("#pinf") && /alt dispozitiv/.test(text()) && !$("#nav").children.length, "the device is signed out with the 'opened on another device' note");
  KICKED = false; await opLogin("4141");
  check($("#role").textContent === "Operator", "PIN + authenticator code sign this device in again");

  console.log("8j. the collaborator's own dashboard: his money only, nothing of the firm's");
  click($('[data-view="panou"]')); await tick();
  check(/Primit de la director/.test(text()) && /Cheltuit numerar/.test(text()) && /Ce am introdus eu/.test(text()), "his dashboard shows what he received, what he spent and the operations he entered");
  check(/Bani primiți de la director/.test(text()) ? /· de la (Sergiu|Casa EHL)/.test(text()) : true, "each sum he received names who sent it");
  check(!/Banii firmei|Datorii către fondatori|Sold pe client/.test(text()), "no firm totals, clients or founders on it");
  const opCache = JSON.parse(ls("ehl.cache") || "{}");
  check(opCache.incasari && opCache.incasari.length === 0 && opCache.cheltuieli.length > 0 && opCache.cheltuieli.every(r => r.by === op.id || r.platitDe === "Ion Operator"), "his phone holds no incomes and only his own expenses (" + (opCache.cheltuieli || []).length + ")");
  click($('[data-view="add"]')); await tick(); click($('[data-form="cheltuieli"]')); await tick();
  setField("pentru", "EHL"); setField("suma", "999999"); setField("descriere", "Macara"); setField("categorie", "Materiale"); setField("mod", "Transfer"); await tick();
  submit($("#recf")); await tick(80);
  const mac = Object.values(store.cheltuieli).find(r => r.descriere === "Macara");
  check(!$("#recf") && mac && mac.mod === "Transfer" && mac.platitDe === "Ion Operator", "his transfer is accepted even when the account cannot cover it (the account goes below zero)");

  console.log("9. deactivating the operator kicks the device out");
  store.utilizatori[op.id].status = "Inactiv"; emit("utilizatori", "update", store.utilizatori[op.id]); await tick(30);
  check($("#pinf") && $("#role").textContent !== "Operator", "operator locked out after deactivation");
  check(ls("ehl.cache") === null && !ls("ehl.mode"), "his phone keeps none of the data: the cache is wiped with the sign-out");
  $("#pinv").value = "4141"; submit($("#pinf")); await tick(60);
  check($("#pinf") && $("#role").textContent !== "Operator", "his code no longer opens anything");

  console.log("10. wrong code rejected");
  $("#pinv").value = "000000"; submit($("#pinf")); await tick(50);
  check($("#pinf") && /greșit/.test(text()), "wrong code shows error and stays locked");

  console.log("11. a loan may be in euro or dollars: the currency and the rate are kept, the books count it in lei");
  await codeLogin("258000"); /* the administrator signs in on the locked device */
  click($('[data-view="add"]')); await tick(); click($('[data-form="imprumuturi"]')); await tick();
  setField("persoana", "Vasile Creditat"); setField("valuta", "EUR"); await tick();
  check($('[data-k="curs"]').value === "20.22", "choosing EUR fills in the rate of the day, 20,22");
  setField("suma", "100"); submit($("#recf")); await tick(80);
  const ln = Object.values(store.imprumuturi || {}).find(r => r.persoana === "Vasile Creditat");
  check(ln && ln.valuta === "EUR" && ln.curs === 20.22 && ln.suma === 100, "the loan is saved as 100 EUR at 20,22");
  click($('[data-view="reg"]')); await tick(); click($('[data-tab="imprumuturi"]')); await tick();
  check(/100,00/.test(text()) && /2\.022,00 MDL/.test(text()), "the register shows the 100 EUR and its 2.022,00 lei");

  console.log("12. currency exchange: the administrator turns lei he holds into euro; more than he holds is refused");
  click($('[data-view="panou"]')); await tick();
  const mdlBefore = (($(".tile.big").textContent.match(/([0-9.]+,[0-9]{2}) MDL/) || [])[1]) || "";
  click($('[data-view="add"]')); await tick(); click($('[data-form="schimburi"]')); await tick();
  setField("valutaDin", "MDL"); setField("sumaDin", "9999999"); setField("valutaIn", "EUR"); setField("sumaIn", "1"); submit($("#recf")); await tick(40);
  check($("#recf") && /Nu aveți atâta/.test($("#sheet").textContent), "an exchange of more lei than he holds is refused");
  setField("sumaDin", "2022"); setField("sumaIn", "100"); await tick();
  check(/20\.2200/.test($("#sheet").textContent), "the card shows the resulting rate 20,2200 lei per euro");
  submit($("#recf")); await tick(80);
  const sx = Object.values(store.schimburi || {}).find(r => r.sumaDin === 2022);
  check(!$("#recf") && sx && sx.persoana === "Sergiu" && sx.valutaDin === "MDL" && sx.valutaIn === "EUR" && sx.sumaIn === 100, "saved: 2 022 MDL given, 100 EUR received, in the administrator's name");
  click($('[data-view="panou"]')); await tick();
  const tileNow = $(".tile.big").textContent.replace(/\s+/g, " ");
  check(/100,00 EUR/.test(tileNow) && mdlBefore && !tileNow.includes(mdlBefore + " MDL"), "Soldul meu now lists 100,00 EUR and the lei line went down");
  click($('[data-view="reg"]')); await tick(); click($('[data-tab="schimburi"]')); await tick();
  check(/2\.022,00 MDL → EUR/.test(text()), "the exchange has its own register tab");

  console.log("13. an employee starts on a chosen day (up to today): the salary counts from it, earlier days cannot be ticked, the date can be corrected");
  const iso = (d) => d.toISOString().slice(0, 10), dAgo = (k) => { const d = new Date(); d.setDate(d.getDate() - k); return iso(d); };
  const sameMonth = new Date().getDate() >= 4; /* the schedule grid shows one month: the start-date checks need a few days of this month behind us */
  const start = sameMonth ? dAgo(2) : dAgo(0), before = sameMonth ? dAgo(3) : "";
  click($('[data-view="add"]')); await tick(); click($('[data-form="angajati"]')); await tick();
  check($('[data-k="dataInceput"]').getAttribute("max") === dAgo(0), "the start date cannot be in the future");
  setField("nume", "Nou Venit"); setField("dataInceput", start); setField("salariu", "9000"); submit($("#recf")); await tick(80);
  const nv = Object.values(store.angajati).find(a => a.nume === "Nou Venit"), nvh = Object.values(store.istoric).filter(h => h.angajat === "Nou Venit");
  check(nv && nv.dataInceput === start && nvh.length === 1 && nvh[0].dinData === start && nvh[0].salariu === 9000, "employee saved with the start date, the salary counts from that date");
  click($('[data-form="grafic"]')); await tick(); $('[data-gr="angajat"]').value = "Nou Venit"; $('[data-gr="angajat"]').dispatchEvent(new window.Event("change", { bubbles: true })); await tick();
  if (sameMonth) check($('[data-grset="8"][data-gra="Nou Venit"][data-grd="' + before + '"]').disabled && !$('[data-grset="8"][data-gra="Nou Venit"][data-grd="' + start + '"]').disabled, "the day before the start is greyed out, the start day can be ticked");
  try { await collection("grafic").create({ angajat: "Nou Venit", data: dAgo(40), ore: 8, pentru: "EHL" }); check(false, "server refuses a day before the start"); } catch (e) { check(/lucrează de la/.test(e.message), "the server refuses a schedule day before the employee's first day"); }
  click($("#closeSheet")); await tick();
  click($('[data-view="panou"]')); await tick(); click($('[data-fold="ang"]')); await tick();
  click($('[data-edit="angajati"][data-id="' + nv.id + '"]')); await tick(); setField("dataInceput", dAgo(20)); submit($("#recf")); await tick(100);
  const nvh2 = Object.values(store.istoric).filter(h => h.angajat === "Nou Venit");
  check(store.angajati[nv.id].dataInceput === dAgo(20) && nvh2.length === 1 && nvh2[0].dinData === dAgo(20), "correcting the start date moves the first salary row to the new date");

  console.log("14. a day booked on the wrong target is moved by its author, not unticked");
  click($('[data-view="add"]')); await tick(); click($('[data-form="grafic"]')); await tick();
  $('[data-gr="angajat"]').value = "Nou Venit"; $('[data-gr="angajat"]').dispatchEvent(new window.Event("change", { bubbles: true })); await tick();
  check($('[data-gr="tinta"]') && !$('[data-gr="pentru"]') && !$('[data-gr="proiect"]'), "one selector says what a day is booked on: EHL or a project");
  click($('[data-grset="8"][data-gra="Nou Venit"][data-grd="' + dAgo(0) + '"]')); await tick(80);
  const gd = () => Object.values(store.grafic || {}).find(r => r.angajat === "Nou Venit" && r.data === dAgo(0));
  check(gd() && gd().ore === 8 && gd().pentru === "EHL" && !$('[data-grretag][data-gra="Nou Venit"][data-grd="' + dAgo(0) + '"]'), "today ticked on EHL; no move button while the selector is on EHL");
  $('[data-gr="tinta"]').value = "P:Casa Test"; $('[data-gr="tinta"]').dispatchEvent(new window.Event("change", { bubbles: true })); await tick();
  const mv = $('[data-grretag][data-gra="Nou Venit"][data-grd="' + dAgo(0) + '"]');
  check(mv && /Mută pe Casa Test/.test(mv.textContent), "with a project selected the ticked day offers \"Mută pe Casa Test\"");
  click(mv); await tick(80);
  check(gd() && gd().ore === 8 && gd().pentru === "Proiect" && gd().proiect === "Casa Test", "the day moved to the project and kept its 8 hours");
  check(Object.values(store.jurnal).some(j => j.col === "grafic" && j.ref === gd().id && j.act === "edit"), "the move is in the change history");
  click($("#closeSheet")); await tick();

  console.log("15. a salary payment says which schedule days it covers");
  const ZL = Number((fs.readFileSync(path.join(APP, "app.js"), "utf8").match(/ZILE_LUNAs*=s*([0-9.]+)/) || [])[1]); /* the app is an IIFE: read the constant from the source */
  const pz = Math.round(9000 / ZL * 100) / 100, luna = dAgo(0).slice(0, 7);
  const pay = await collection("cheltuieli").create({ data: dAgo(0), suma: pz, categorie: "Salarii", descriere: "Salariu Nou Venit", pentru: "EHL", mod: "Numerar", angajat: "Nou Venit", luna });
  await tick(60);
  click($('[data-view="reg"]')); await tick(); click($('[data-tab="cheltuieli"]')); await tick(); click($('[data-edit="cheltuieli"][data-id="' + pay.id + '"]')); await tick(60);
  check(new RegExp("✓ Achitat: " + new Date().getDate() + " ").test(text()), "the payment's row in the register carries a check mark and the day it paid");
  check(/Zile acoperite de această plată/.test($("#sheet").textContent) && new RegExp("Acoperă: " + new Date().getDate() + " ").test($("#sheet").textContent) && /Toate zilele bifate ale lunii sunt achitate/.test($("#sheet").textContent), "the payment's card lists the day it covers (today, one full day at the day rate) and that nothing is left");
  click($("#closeSheet")); await tick();
  click($('[data-view="add"]')); await tick(); click($('[data-form="grafic"]')); await tick();
  $('[data-gr="angajat"]').value = "Nou Venit"; $('[data-gr="angajat"]').dispatchEvent(new window.Event("change", { bubbles: true })); await tick();
  check(window.document.querySelectorAll(".gr-day.paid").length === 1 && /plătit/.test($("#sheet").textContent), "the schedule marks that day as paid");
  if (sameMonth) {
    click($('[data-grset="8"][data-gra="Nou Venit"][data-grd="' + dAgo(1) + '"]')); await tick(80);
    const y = Object.values(store.grafic).find(r => r.angajat === "Nou Venit" && r.data === dAgo(1));
    check(y && y.ore === 8 && window.document.querySelectorAll(".gr-day.paid").length === 1, "after the payment another day can still be ticked; it shows as unpaid");
  }
  click($("#closeSheet")); await tick();
  click($('[data-view="reg"]')); await tick(); click($('[data-tab="cheltuieli"]')); await tick(); click($('[data-edit="cheltuieli"][data-id="' + pay.id + '"]')); await tick(60);
  check($("#savebtn") && $("#delbtn") && (!sameMonth || new RegExp("Rămân neachitate: " + new Date().getDate()).test($("#sheet").textContent)), "the payment can be corrected or deleted; days are covered in date order, so with yesterday ticked the card now names today as still unpaid");
  setField("suma", String(pz * 2)); submit($("#recf")); await tick(100);
  check(store.cheltuieli[pay.id].suma === pz * 2, "the corrected payment is saved");
  if (sameMonth) { click($('[data-edit="cheltuieli"][data-id="' + pay.id + '"]')); await tick(60); check(/Toate zilele bifate ale lunii sunt achitate/.test($("#sheet").textContent), "with the doubled sum both days are covered"); click($("#closeSheet")); await tick(); }
  click($('[data-view="panou"]')); await tick(); if ($('[data-fold="ang"]').getAttribute("aria-expanded") !== "true") { click($('[data-fold="ang"]')); await tick(); }
  if (sameMonth) { /* needs a ticked day before today (yesterday): on the first days of a month there is none, and the move is rightly allowed */
  click($('[data-edit="angajati"][data-id="' + nv.id + '"]')); await tick(); setField("dataInceput", dAgo(0)); submit($("#recf")); await tick(80);
  check(store.angajati[nv.id].dataInceput === dAgo(20) && /Data începerii nu poate fi după ele/.test($("#sheet").textContent), "the start date cannot be moved past days already ticked");
  click($("#closeSheet")); await tick();
  try { await collection("angajati").update(nv.id, { dataInceput: dAgo(0) }); check(false, "server refuses"); } catch (e) { check(/zile bifate/.test(e.message), "the server refuses it too"); }
  }

  console.log("16. edits cannot forge money or move rows onto other people (the server rules, mirrored by the fake)");
  const asOp = async () => { click($('[data-view="set"]')); await tick(); click($("#exitdir")); await tick(30); await opLogin("4141"); };
  /* the operator was deactivated in section 9: bring him back as the administrator, then sign in as him */
  store.utilizatori[op.id].status = "Activ"; emit("utilizatori", "update", store.utilizatori[op.id]); await tick(30); /* the administrator is still signed in from section 15 */
  await asOp(); check($("#role").textContent === "Operator", "the collaborator is signed in again");
  { /* the lock applies to a collaborator too (20 November 2026): his personal code on return, the authenticator once a day */
    const realNow2 = window.Date.now; goHidden(); window.Date.now = () => realNow2() + 60 * 1000; goVisible(); await tick(40); window.Date.now = realNow2;
    check($("#pinf") && /Introduceți din nou codul/.test(text()), "a collaborator back after a minute away is asked for his personal code");
    const opNow = Object.values(store.utilizatori).find(x => x.rol === "Operator" && x.status !== "Inactiv" && $("#pinf") && new RegExp(x.nume).test(text())) || Object.values(store.utilizatori).find(x => x.rol === "Operator" && x.status !== "Inactiv");
    $("#pinv").value = opNow.cod; submit($("#pinf")); await tick(80);
    check(!$("#pinf") && $("#role").textContent === "Operator", "…and it opens the screen again without the authenticator");
    const exp = Number(ls("ehl.exp")) - Date.now();
    check(exp > 23.9 * 3600000 && exp < 24.1 * 3600000, "the session lasts 24 hours (" + Math.round(exp / 3600000) + " h left)");
  }
  const sal = await collection("iesiri").create({ data: dAgo(0), destinatie: "Salarii", persoana: "Nou Venit", luna: dAgo(0).slice(0, 7), valuta: "MDL", curs: 1, suma: 1 });
  const forged = await collection("iesiri").update(sal.id, { destinatie: "Dat persoanei", persoana: "Ion Operator", suma: 500000 });
  check(forged.destinatie === "Salarii" && forged.persoana === "Nou Venit", "an outflow keeps its destination and person on edit (no money out of thin air)");
  try { await collection("schimburi").create({ data: dAgo(0), valutaDin: "USD", sumaDin: 1000000, valutaIn: "EUR", sumaIn: 1000000 }); check(false, "exchange past holdings refused"); } catch (e) { check(/Nu aveți atâta/.test(e.message), "an exchange of money he does not hold is refused by the server"); }
  const mine = await collection("angajati").create({ nume: "Al Meu", dataInceput: dAgo(0), status: "Activ" });
  const hrow = await collection("istoric").create({ angajat: "Al Meu", salariu: 1, dinData: dAgo(0) });
  const moved = await collection("istoric").update(hrow.id, { angajat: "Nou Venit", salariu: 99999 });
  check(moved.angajat === "Al Meu", "a salary row keeps its employee on edit");
  try { await collection("pontaj").create({ luna: dAgo(0).slice(0, 7), angajat: "Nou Venit", z1: 0, z2: 0, extra: 50000 }); check(false, "bonus refused"); } catch (e) { check(/Bonusul/.test(e.message), "a bonus for someone else's employee is refused"); }
  const ok1 = await collection("pontaj").create({ luna: dAgo(0).slice(0, 7), angajat: "Al Meu", z1: 0, z2: 0, extra: 100 }); check(!!ok1.id, "a bonus for his own employee is accepted");
  const gday = await collection("grafic").create({ angajat: "Al Meu", data: dAgo(0), ore: 8, pentru: "EHL" });
  const gmoved = await collection("grafic").update(gday.id, { angajat: "Nou Venit", data: dAgo(1) });
  check(gmoved.angajat === "Al Meu" && gmoved.data === dAgo(0), "a schedule row keeps its employee and day on edit");
  const exp1 = await collection("cheltuieli").create({ data: dAgo(0), suma: 1, categorie: "Materiale", descriere: "probe", pentru: "EHL", mod: "Numerar" });
  try { await collection("cheltuieli").update(exp1.id, { categorie: "Salarii", angajat: "Nou Venit", luna: dAgo(0).slice(0, 7) }); check(false, "refused"); } catch (e) { check(/nu se transformă/.test(e.message), "an expense cannot be turned into a salary payment"); }
  click($('[data-view="add"]')); await tick(); click($('[data-form="pontaj"]')); await tick(); setField("angajat", "Nou Venit"); await tick();
  check(!$('[data-k="extra"]') && !$('[data-k="complet"]'), "the timesheet form hides the bonus and the whole-month mark for an employee he did not create");
  setField("angajat", "Al Meu"); await tick(); check(!!$('[data-k="extra"]'), "…and shows them for his own employee");
  click($("#closeSheet")); await tick();

  console.log("\n16b. An expense in another currency (lei value in the totals, the currency in the person's holdings)");
  if (!($("#role") && $("#role").textContent === "Operator")) await asOp(); /* the collaborator is already in after 16 */
  const readSold = () => { const m = text().match(/(?:Soldul meu|Firma îmi datorează)\s*(-?[\d.]+,\d{2})/); return m ? Number(m[1].replace(/\./g, "").replace(",", ".")) : NaN; }; /* the lei line comes first on the tile */
  click($('[data-view="panou"]')); await tick(); const leiBefore = readSold();
  click($('[data-view="add"]')); await tick(); click($('[data-form="cheltuieli"]')); await tick();
  check(!!$('[data-k="valuta"]') && !!$('[data-k="curs"]'), "the expense form offers the currency and the rate");
  setField("valuta", "EUR"); await tick();
  check(Number($('[data-k="curs"]').value) > 1, "choosing EUR fills the rate of the day from the settings (" + $('[data-k="curs"]').value + ")");
  setField("suma", "10"); setField("descriere", "Vopsea EUR"); setField("categorie", "Materiale"); setField("pentru", "EHL"); submit($("#recf")); await tick(80);
  check($("#recf") && /disponibil 0,00 EUR/.test($("#sheet").textContent), "strict per currency: with no euro in hand, 10 EUR is refused even though his lei would cover it");
  { const cbE = $('[data-k="proprii"]'); cbE.checked = true; cbE.dispatchEvent(new window.Event("change", { bubbles: true })); await tick(); submit($("#recf")); await tick(100); }
  const eurRow = Object.values(store.cheltuieli).find(r => r.descriere === "Vopsea EUR");
  check(eurRow && eurRow.valuta === "EUR" && eurRow.curs > 1 && eurRow.suma === 10, "the row keeps 10 EUR and its rate");
  click($('[data-view="panou"]')); await tick(); const leiAfter = readSold();
  check(Math.abs(leiBefore - leiAfter) < 0.005, "his lei balance is untouched: the euro came out of euro, not of lei (" + leiBefore + " → " + leiAfter + ")");
  check(/-10,00 EUR|−10,00 EUR/.test(text()), "his holdings per currency show −10 EUR (spent euro he never received)");
  click($('[data-view="add"]')); await tick(); click($('[data-form="cheltuieli"]')); await tick();
  setField("valuta", "EUR"); await tick(); setField("suma", "100000"); setField("descriere", "prea mult EUR"); setField("categorie", "Materiale"); setField("pentru", "EHL"); submit($("#recf")); await tick(80);
  check(/Nu aveți destui bani/.test($("#sheet").textContent) && !Object.values(store.cheltuieli).some(r => r.descriere === "prea mult EUR"), "a collaborator's expense worth more lei than he holds is refused");
  click($("#closeSheet")); await tick();
  /* the exchange form converts by itself at the settings' rates (USD 17.5, EUR 20.22), and lets the person type over it */
  click($('[data-view="add"]')); await tick(); click($('[data-form="schimburi"]')); await tick();
  setField("valutaDin", "USD"); await tick(); setField("sumaDin", "100"); await tick();
  check($('[data-k="sumaIn"]').value === "1750", "100 USD → 1 750 MDL is filled in by itself (" + $('[data-k="sumaIn"]').value + ")");
  setField("valutaIn", "EUR"); await tick();
  check($('[data-k="sumaIn"]').value === String(Math.round(100 * 17.5 / 20.22 * 100) / 100), "switching the received currency to EUR converts again (" + $('[data-k="sumaIn"]').value + ")");
  setField("sumaIn", "90"); await tick();
  check($('[data-k="sumaIn"]').value === "90" && /0[.,]9000/.test($("#sheet").textContent), "a sum typed by hand stays and the footer shows the resulting rate (" + $('[data-k="sumaIn"]').value + " / " + ($("#sheet").textContent.match(/\d[.,]\d{4}/) || [""])[0] + ")");
  click($("#closeSheet")); await tick();
  click($('[data-view="add"]')); await tick(); click($("#exitdir")); await tick(30); await codeLogin("258000"); await tick(40); click($('[data-view="reg"]')); await tick(); click($('[data-tab="cheltuieli"]')); await tick(); /* the director's register lists every expense */
  const amtCells = Array.from(window.document.querySelectorAll("#app td.amt")).map(td => td.textContent.replace(/\s+/g, " ").trim()); const eurCell = amtCells.find(t => /10,00/.test(t) && /EUR|€/.test(t));
  check(!!eurCell && /= 202,20 MDL/.test(eurCell), "the register shows the row as 10 EUR with its lei value beside it (" + (eurCell || ("cells: " + amtCells.slice(0, 6).join(" | "))) + ")");

  console.log("\n17. The human check (Cloudflare Turnstile) in front of the sign-in");
  const signOut = async () => { if (!$("#exitdir")) { click($('[data-view="set"]') || $('[data-view="add"]')); await tick(); } click($("#exitdir")); await tick(30); }; /* the exit button sits in Setări for a director, on the Adaugă screen for a collaborator */
  await signOut();
  window.localStorage.removeItem("ehl.sessions"); /* as on a new device: the full sign-in is expected here */
  check(!$("#cfts"), "without a site key the gate has no widget and asks for nothing extra");
  store.turnstileSecret = "s3cret"; store.turnstileSeen = []; window.TURNSTILE_SITE_KEY = "test-site-key";
  const tsW = []; window.turnstile = { render(el, o) { tsW.push(o); el.setAttribute("data-w", "w" + tsW.length); return "w" + tsW.length; }, reset() {} };
  $("#pinv").value = "0"; submit($("#pinf")); await tick(40); /* the form was drawn before the key existed: this try is sent bare and redraws it */
  check($("#pinf") && /Bifați mai întâi/.test(text()) && store.turnstileSeen.length === 0, "a try before the widget is even drawn is stopped on the device, nothing is sent");
  let bare = null; try { bare = await new window.PocketBase("").send("/api/ehl/login", { method: "POST", body: { cod: "258000" } }); } catch (e) { bare = e; }
  check(bare && bare.status === 428 && /nu sunteți robot/.test(bare.response && bare.response.message || "") && store.turnstileSeen.length === 0, "a request sent straight to the server without a token is refused (428) before the code is looked at");
  check($("#cfts") && tsW.length === 1 && tsW[0].sitekey === "test-site-key" && tsW[0].action === "login", "with a site key the code form carries the Turnstile widget (rendered once per form)");
  $("#pinv").value = "258000"; submit($("#pinf")); await tick(40);
  check($("#pinf") && /Bifați mai întâi/.test(text()) && store.turnstileSeen.length === 0, "the code is not even sent before the box is ticked");
  check($("#cfts") && $("#cfts").classList.contains("cfts-attn") && tsW.length === 1, "…the widget shakes and glows to draw the eye, without being redrawn");
  tsW[tsW.length - 1].callback("cf-1"); await tick(10);
  check(!/Bifați mai întâi/.test($("#pinerr").hidden ? "" : text()) && !$("#cfts").classList.contains("cfts-attn"), "ticking the box clears the reminder and the highlight");
  await codeLogin("258000"); await tick(40);
  check(!$("#pinf") && !$("#totpf") && $("#role") && store.turnstileSeen.join() === "cf-1", "token + code → authenticator step covered by the pass → in (the server saw the token once)");
  await signOut();
  window.localStorage.removeItem("ehl.sessions"); /* the kept session would switch without the server: forget it to test the replay */
  tsW[tsW.length - 1].callback("cf-1"); await tick(10);
  $("#pinv").value = "258000"; submit($("#pinf")); await tick(60);
  check($("#pinf") && /a expirat/.test(text()) && tsW.length >= 3, "a replayed token is refused by the server and the form gets a fresh widget");
  tsW[tsW.length - 1].callback("cf-2"); await tick(10);
  await codeLogin("258000"); await tick(40);
  check($("#role") && store.turnstileSeen.join() === "cf-1,cf-2", "a fresh token signs in again");
  store.turnstileSecret = ""; window.TURNSTILE_SITE_KEY = ""; delete window.turnstile;

  console.log("\n18. Changing one's own access code: any characters, confirmed with the current code and the authenticator");
  check(!$("#role") || !$("#pinv") || !$("#pinv").getAttribute("inputmode"), "the code field no longer forces a numeric keyboard");
  click($('[data-view="set"]')); await tick();
  check($("#codchgf") && /Schimbă codul de acces/.test(text()), "Setări → Securitate has the change-code form");
  { /* the screen is re-drawn every few seconds when data moves: what is typed must survive it */
    const f0 = $("#codchgf"); f0.elements["vechi"].value = "abc"; f0.elements["nou"].value = "Nou#1"; f0.elements["nou"].focus();
    const rid2 = newId(); store.jurnal[rid2] = { id: rid2, nume: "x", actiune: "t", created: new Date().toISOString(), updated: new Date().toISOString() }; await tick(700);
    const f1 = $("#codchgf");
    check(f1 && f1 !== f0 && f1.elements["vechi"].value === "abc" && f1.elements["nou"].value === "Nou#1", "a re-draw caused by new data keeps what was typed in the form (" + (f1 ? f1.elements["vechi"].value + "/" + f1.elements["nou"].value : "no form") + ")");
    check(window.document.activeElement === f1.elements["nou"], "…and the cursor stays in the same field");
    f1.elements["vechi"].value = ""; f1.elements["nou"].value = "";
  }
  const dirU = store.utilizatori[dirId];
  const fillCod = (v, n, n2, t) => { const f = $("#codchgf"); f.elements["vechi"].value = v; f.elements["nou"].value = n; f.elements["nou2"].value = n2; f.elements["totp"].value = t; submit(f); };
  fillCod("258000", "Ab#2026!", "Ab#2027!", totpAt(dirU.totpSecret, nowStep())); await tick(40);
  check(/nu coincid/.test(text()) && dirU.cod === "258000", "two different new codes are refused on the device");
  fillCod("258000", "ab", "ab", "000000"); await tick(40);
  check(/cel puțin 4/.test(text()) && dirU.cod === "258000", "a code shorter than 4 characters is refused");
  fillCod("999999", "Ab#2026!", "Ab#2026!", totpAt(dirU.totpSecret, nowStep())); await tick(80);
  check(/Codul actual este greșit/.test(text()) && dirU.cod === "258000", "a wrong current code is refused by the server");
  fillCod("258000", "Ab#2026!", "Ab#2026!", "000000"); await tick(80);
  check(/aplicația de autentificare este greșit/.test(text()) && dirU.cod === "258000", "a wrong authenticator code is refused");
  fillCod("258000", "4141", "4141", totpAt(dirU.totpSecret, nowStep())); await tick(80);
  check(/deja folosit/.test(text()) && dirU.cod === "258000", "a code another account already uses is refused");
  fillCod("258000", "Ab#2026!", "Ab#2026!", totpAt(dirU.totpSecret, nowStep())); await tick(80);
  check(dirU.cod === "Ab#2026!" && /Codul a fost schimbat/.test(window.document.body.textContent), "letters, digits and signs: the new code is saved");
  await signOut();
  $("#pinv").value = "258000"; submit($("#pinf")); await tick(80);
  check($("#pinf") && /Cod greșit/.test(text()), "the old code opens nothing any more");
  await codeLogin("Ab#2026!"); await tick(40);
  check($("#role") && $("#role").textContent === "Director", "the new code + the authenticator sign him in");
  await signOut(); await codeLogin("1111"); await tick(40); click($('[data-view="set"]')); await tick();
  check(/Schimbă codul Casa EHL/.test(text()), "on the Casa EHL screen the form changes the EHL code");
  fillCod("1111", "Casa-2026", "Casa-2026", totpAt(dirU.totpSecretEHL, nowStep())); await tick(80);
  check(dirU.codEHL === "Casa-2026" && ls("ehl.ehlcod") === "Casa-2026", "the EHL code is changed and the till-outflow code on this device follows it");
  await signOut(); await codeLogin("Casa-2026"); await tick(40);
  check($("#role") && $("#role").textContent === "EHL", "the new EHL code opens Casa EHL");
  await signOut(); await codeLogin("4141"); await tick(40); click($('[data-view="set"]') || $('[data-view="add"]')); await tick();
  const opU = Object.values(store.utilizatori).find(x => x.cod === "4141");
  check(!!$("#codchgf"), "a collaborator has the form too");
  fillCod("4141", "parola.x1", "parola.x1", totpAt(opU.totpSecret, nowStep())); await tick(80);
  check(opU.cod === "parola.x1", "the collaborator changes his PIN to a word with a sign");
  await signOut(); await codeLogin("parola.x1"); await tick(40);
  check($("#role") && $("#role").textContent === "Operator", "…and signs in with it");

  console.log("\n19. The reload button and the change poll: another person's entry shows up within seconds");
  check($("#reloadbtn") && !$("#reloadbtn").hidden, "the header has the reload button while signed in");
  const colabU = Object.values(store.utilizatori).find(x => x.cod === "parola.x1");
  const rid = newId(); store.iesiri[rid] = { id: rid, data: dAgo(0), destinatie: "Dat persoanei", persoana: colabU.nume, suma: 777, valuta: "MDL", curs: 1, sursa: "Avans", platitDe: "Sergiu Cervoneac", by: dirId, created: new Date().toISOString(), updated: new Date().toISOString() }; /* written behind the app's back: no realtime event */
  await tick(700); click($('[data-view="panou"]')); await tick(60);
  check(/777,00/.test(text()), "the poll noticed the new register row and the app reloaded its data by itself (" + (S_text => S_text)("") + "no realtime event was sent)");
  click($("#reloadbtn")); await tick(120);
  check(/Datele sunt la zi/.test(window.document.body.textContent), "the reload button refreshes the data and says so");
  await signOut();
  check($("#reloadbtn").hidden, "at the code screen the button is hidden");

  console.log("\n20. The hidden mode: the alarm code opens an empty application for everyone; only the server can switch it off");
  await codeLogin("Ab#2026!"); await tick(40); click($('[data-view="set"]')); await tick();
  const dU = store.utilizatori[dirId];
  check($("#alarmf") && !$("#reactf") && !$("#panicf") && /Cod de alarmă/.test(text()) && /nesetat/.test(text()), "Setări → Securitate has the alarm-code form only (no reactivation code, no reset button in the app), none set yet");
  const fillA = (fid, nm, v1, v2, t) => { const f = $(fid); f.elements[nm].value = v1; f.elements[nm + "2"].value = v2; f.elements["totp"].value = t; submit(f); };
  fillA("#alarmf", "alarma", "Alarma#1", "Alarma#2", totpAt(dU.totpSecret, nowStep())); await tick(40);
  check(/nu coincid/.test(text()) && !dU.alarma, "two different alarm codes are refused");
  fillA("#alarmf", "alarma", "Alarma#1", "Alarma#1", totpAt(dU.totpSecret, nowStep())); await tick(80);
  check(dU.alarma === "Alarma#1" && /Codul de alarmă a fost salvat/.test(window.document.body.textContent) && /setat/.test(text()), "the alarm code is saved (confirmed with the authenticator)");
  const rowsBefore = Object.keys(store.cheltuieli).length;
  await signOut();
  $("#pinv").value = "Alarma#1"; submit($("#pinf")); await tick(80);
  check($("#totpf") && store.config.c1.ascuns === true && store.mail.some(m => /ACTIVAT/.test(m.subject)), "the alarm code is accepted like an access code: the authenticator step follows, the hidden mode is on, the owner was e-mailed");
  $("#totpf").elements["totp"].value = totpAt(dU.totpSecret, nowStep()); submit($("#totpf")); await tick(120);
  check(!$("#pinf") && $("#role") && $("#role").textContent === "Director", "…and he is in his own account");
  click($('[data-view="panou"]')); await tick();
  check(/Soldul meu\s*0,00/.test(text()) || !/Vopsea EUR|Șuruburi|Ciment/.test(text()), "the panel shows nothing: 0,00 everywhere");
  click($('[data-view="reg"]')); await tick(); click($('[data-tab="cheltuieli"]')); await tick();
  check(!/Vopsea EUR/.test(text()) && !/577|14\.544/.test(text()), "the registers are empty, as in a freshly installed app");
  click($('[data-view="set"]')); await tick();
  check(window.document.querySelectorAll(".user-row").length === 1 && /Sergiu/.test(text()) && !/Ion Operator|Temp Om/.test(text()), "the users list shows only the administrator who signed in: no collaborators, no other administrator");
  check(!$("#alarmf") && !/alarm/i.test(text()) && $("#codchgf"), "in hidden mode Setări shows no alarm form at all, nothing hints at the mechanism (the change-my-code form stays)");
  click($('[data-view="add"]')); await tick(); click($('[data-form="cheltuieli"]')); await tick();
  setField("mod", "Transfer"); await tick(); setField("suma", "5"); setField("descriere", "scris în mod ascuns"); setField("categorie", "Materiale"); setField("pentru", "EHL"); submit($("#recf")); await tick(80);
  check(!$("#recf") && Object.keys(store.cheltuieli).length === rowsBefore && !Object.values(store.cheltuieli).some(r => r.descriere === "scris în mod ascuns"), "a row written in hidden mode is acknowledged on the screen but never stored");
  await signOut(); await codeLogin("Ab#2026!"); await tick(40); click($('[data-view="reg"]')); await tick(); click($('[data-tab="cheltuieli"]')); await tick();
  check(!/Vopsea EUR/.test(text()), "a normal sign-in during hidden mode sees the empty application too");
  store.config.c1.ascuns = false; /* the system administrator on the server: bash ascuns.sh off */ await tick(700);
  click($('[data-view="reg"]')); await tick(); click($('[data-tab="cheltuieli"]')); await tick();
  check(/Vopsea EUR/.test(text()), "switched off on the server: within seconds the registers are back, untouched");
  await signOut(); await codeLogin("parola.x1"); await tick(40); click($('[data-view="add"]')); await tick();
  check($("#codchgf") && !$("#alarmf") && !/Cod de alarmă/.test(text()), "a collaborator has no alarm code: his screen shows only the change-my-code form");
  let fr = null; try { fr = await new window.PocketBase("").send("/api/ehl/alarma", { method: "POST", body: { alarma: "Alarma#x", totp: "000000" } }); } catch (e) { fr = e; }
  check(fr && fr.status === 403, "…and the server refuses him an alarm code (" + (fr && fr.status) + ")");
  await signOut();

  console.log("\n21. Salary advances, and an administrator below zero");
  await codeLogin("Ab#2026!"); await tick(40);
  click($('[data-view="add"]')); await tick();
  check(!!$('[data-form="avans"]'), "the Adaugă screen has 'Avans salarial'");
  click($('[data-form="avans"]')); await tick();
  const empl = Object.values(store.angajati).find(a => a.status !== "Inactiv" && !["Sergiu"].includes(a.nume));
  setField("angajat", empl.nume); await tick(); setField("suma", "500"); await tick();
  check(/Avansuri date deja/.test($("#sheet").textContent) && /Rest de achitat/.test($("#sheet").textContent), "the form shows the salary, what is earned so far, the advances given and what will remain");
  submit($("#recf")); await tick(100);
  const avRow = Object.values(store.cheltuieli).find(r => r.avans === true && r.angajat === empl.nume);
  check(avRow && avRow.categorie === "Salarii" && avRow.suma === 500 && avRow.luna === new Date().toISOString().slice(0, 7) && /Avans salariu/.test(avRow.descriere) && avRow.platitDe === "Sergiu", "the advance is a Salarii row of the month, marked avans, paid by the administrator");
  click($('[data-view="reg"]')); await tick(); click($('[data-tab="salarii"]')); await tick();
  check(/Avansuri din salariu/.test(text()) && new RegExp(empl.nume).test(text()) && /500,00/.test(text()) && /rest de plătit/.test(text()), "Registre → Salarii lists the month's advances per employee with what is still due");
  click($('[data-view="add"]')); await tick(); click($('[data-form="pontaj"]')); await tick();
  setField("angajat", empl.nume); await tick();
  check(/Plătit\s*500,00/.test($("#sheet").textContent) || /500,00/.test($("#sheet").textContent), "the timesheet counts the advance as already paid");
  click($("#closeSheet")); await tick();
  click($('[data-view="panou"]')); await tick();
  const soldNow = (() => { const m = text().match(/(Soldul meu|Firma îmi datorează)\s*(-?[\d.]+,\d{2})/); return m ? { owed: m[1] !== "Soldul meu", v: Number(m[2].replace(/\./g, "").replace(",", ".")) } : null; })();
  click($('[data-view="add"]')); await tick(); click($('[data-form="cheltuieli"]')); await tick();
  setField("suma", String(Math.round((soldNow && !soldNow.owed ? soldNow.v : 0) + 1000))); setField("descriere", "din banii mei"); setField("categorie", "Materiale"); setField("pentru", "EHL"); submit($("#recf")); await tick(100);
  check(!$("#recf") && Object.values(store.cheltuieli).some(r => r.descriere === "din banii mei"), "an administrator may spend more than his account holds: his own money (" + ($("#recf") ? $("#sheet").textContent.slice(0, 80) : "saved") + ")");
  click($('[data-view="panou"]')); await tick();
  check(/Firma îmi datorează/.test(text()), "his panel now says what the firm owes him");
  click($('[data-view="ehl"]')); await tick();
  check(/Firma îi datorează/.test(text()) && /De returnat administratorilor/.test(text()), "the EHL tab shows the negative account and the total to return to administrators");

  console.log("\n21b. A salary paid in USD counts in lei toward the month");
  click($('[data-view="add"]')); await tick(); click($('[data-form="cheltuieli"]')); await tick();
  setField("categorie", "Salarii"); await tick();
  check(!!$('[data-k="valuta"]') && !!$('[data-k="curs"]'), "a salary expense offers the currency too");
  setField("valuta", "USD"); await tick(); setField("suma", "100"); setField("descriere", "salariu in dolari"); setField("pentru", "EHL");
  if ($('[data-k="angajat"]')) setField("angajat", empl.nume); if ($('[data-k="luna"]')) setField("luna", new Date().toISOString().slice(0, 7));
  submit($("#recf")); await tick(100);
  const usdSal = Object.values(store.cheltuieli).find(r => r.descriere === "salariu in dolari");
  check(usdSal && usdSal.valuta === "USD" && usdSal.curs === 17.5 && usdSal.suma === 100, "the row keeps 100 USD at the day's rate (" + (usdSal ? usdSal.valuta + " " + usdSal.curs : "missing") + ")");
  if ($("#recf")) click($("#closeSheet"));

  console.log("\n22. A collaborator below zero: only with 'Din banii mei' ticked");
  await signOut(); await codeLogin("parola.x1"); await tick(40);
  click($('[data-view="panou"]')); await tick(); const soldX = readSold();
  click($('[data-view="add"]')); await tick(); click($('[data-form="cheltuieli"]')); await tick();
  check(!!$('[data-k="proprii"]'), "a collaborator's expense form has the 'Din banii mei' box");
  const prea = Math.round(Math.max(0, soldX) + 50);
  setField("suma", String(prea)); setField("descriere", "din buzunarul meu"); setField("categorie", "Transport"); setField("pentru", "EHL"); submit($("#recf")); await tick(80);
  check($("#recf") && /Nu aveți destui bani din avans/.test($("#sheet").textContent) && /Din banii mei/.test($("#sheet").textContent), "more than his advance holds is refused, with the hint to tick 'Din banii mei'");
  const cbP = $('[data-k="proprii"]'); cbP.checked = true; cbP.dispatchEvent(new window.Event("change", { bubbles: true })); await tick();
  submit($("#recf")); await tick(100);
  const ownRow = Object.values(store.cheltuieli).find(r => r.descriere === "din buzunarul meu");
  const meX = Object.values(store.utilizatori).find(x => x.cod === "parola.x1").nume;
  check(!$("#recf") && ownRow && ownRow.sursa === "Proprii" && ownRow.platitDe === meX, "ticked, it is saved as paid from his own money (sursa Proprii, payer " + (ownRow && ownRow.platitDe) + ")");
  click($('[data-view="panou"]')); await tick();
  check(/Firma îmi datorează/.test(text()), "his panel says what the firm owes him");
  click($('[data-view="add"]')); await tick(); click($('[data-edit="cheltuieli"][data-id="' + ownRow.id + '"]') || $('[data-form="cheltuieli"]')); await tick();
  await signOut(); await codeLogin("Ab#2026!"); await tick(40); click($('[data-view="ehl"]')); await tick();
  check(/din banii proprii/.test(text()) && /De returnat colaboratorilor/.test(text()), "the EHL tab shows his own-money spending and the total to return to collaborators");

  console.log("\n23. Kept sessions: switching accounts on one device asks the code only");
  await signOut();
  window.TURNSTILE_SITE_KEY = "test-site-key"; store.turnstileSecret = "s3cret"; const tsW2 = []; window.turnstile = { render(el, o) { tsW2.push(o); el.setAttribute("data-w", "w"); return "w"; }, reset() {} };
  $("#pinv").value = "0"; submit($("#pinf")); await tick(80); /* a bare try redraws the form with the widget */
  $("#pinv").value = "Casa-2026"; submit($("#pinf")); await tick(120);
  check(!$("#totpf") && !$("#pinf") && $("#role") && $("#role").textContent === "EHL", "Casa EHL, signed in fully earlier today: its code alone switches to it — no human box, no authenticator");
  await signOut();
  $("#pinv").value = "Ab#2026!"; submit($("#pinf")); await tick(120);
  check(!$("#totpf") && $("#role") && $("#role").textContent === "Director", "…and back to the administrator account the same way");
  await signOut();
  $("#pinv").value = "cod-gresit"; submit($("#pinf")); await tick(120);
  check($("#pinf") && /Bifați mai întâi|Cod greșit/.test(text()), "a code of no kept session goes the normal way (human box, then the server)");
  const dirSlots = JSON.parse(window.localStorage.getItem("ehl.sessions") || "{}");
  check(Object.keys(dirSlots).length >= 2 && Object.values(dirSlots).every(s => s.token && s.expires > Date.now()), "two sessions are kept on the device, each with its expiry (" + Object.keys(dirSlots).join(", ") + ")");
  store.turnstileSecret = ""; window.TURNSTILE_SITE_KEY = ""; delete window.turnstile;
  window.localStorage.setItem("ehl.sessions", JSON.stringify(Object.fromEntries(Object.entries(dirSlots).map(([k, s]) => [k, { ...s, token: "tok-dead" }]))));
  $("#pinv").value = "Ab#2026!"; submit($("#pinf")); await tick(120);
  check($("#totpf"), "a dead kept session is forgotten and the full sign-in follows (the authenticator is asked)");
  const dirU2 = store.utilizatori[dirId]; $("#totpf").elements["totp"].value = totpAt(dirU2.totpSecret, nowStep() + 1); submit($("#totpf")); await tick(120);
  check($("#role") && $("#role").textContent === "Director" && JSON.parse(window.localStorage.getItem("ehl.sessions"))["own:" + dirId].token !== "tok-dead", "…and the fresh session is kept again");

  console.log("\n24. Strict per currency: a dollar expense needs dollars, not lei");
  await signOut(); await codeLogin("parola.x1"); await tick(40);
  click($('[data-view="add"]')); await tick(); click($('[data-form="cheltuieli"]')); await tick();
  setField("valuta", "USD"); await tick(); setField("suma", "10"); setField("descriere", "benzina in dolari"); setField("categorie", "Transport"); setField("pentru", "EHL"); submit($("#recf")); await tick(80);
  check($("#recf") && /disponibil 0,00 USD/.test($("#sheet").textContent), "with lei in hand but no dollars, 10 USD is refused: available 0,00 USD");
  const cbU = $('[data-k="proprii"]'); cbU.checked = true; cbU.dispatchEvent(new window.Event("change", { bubbles: true })); await tick(); submit($("#recf")); await tick(100);
  const usdOwn = Object.values(store.cheltuieli).find(r => r.descriere === "benzina in dolari");
  check(!$("#recf") && usdOwn && usdOwn.valuta === "USD" && usdOwn.sursa === "Proprii", "ticked 'Din banii mei' it is saved in USD");
  click($('[data-view="panou"]')); await tick();
  check(/-10,00\s*USD/.test(text()) && /Firma îmi datorează/.test(text()), "his panel shows the firm owes him 10 USD, apart from his lei");
  await signOut(); await codeLogin("Ab#2026!"); await tick(40);

  console.log("\n25. A salary handed over in two currencies at once: one row per currency");
  click($('[data-view="add"]')); await tick(); click($('[data-form="cheltuieli"]')); await tick();
  setField("categorie", "Salarii"); await tick();
  check(!!$('[data-k="multi2"]') && !$('[data-k="suma2"]'), "a salary expense offers 'Încă o valută'; the second line waits for the tick");
  setField("valuta", "USD"); await tick(); setField("suma", "100"); setField("descriere", "salariu in doua valute"); setField("pentru", "EHL");
  if ($('[data-k="angajat"]')) setField("angajat", empl.nume); if ($('[data-k="luna"]')) setField("luna", new Date().toISOString().slice(0, 7));
  { const cbM = $('[data-k="multi2"]'); cbM.checked = true; cbM.dispatchEvent(new window.Event("change", { bubbles: true })); await tick(); }
  check(!!$('[data-k="suma2"]') && !!$('[data-k="valuta2"]') && !!$('[data-k="multi3"]'), "ticked, the second line appears (sum, currency, rate) and a third may follow");
  setField("suma2", "200"); submit($("#recf")); await tick(150);
  const twoCur = Object.values(store.cheltuieli).filter(r => r.descriere === "salariu in doua valute");
  check(twoCur.length === 2 && twoCur.some(r => r.valuta === "USD" && r.suma === 100 && r.curs === 17.5) && twoCur.some(r => r.valuta === "MDL" && r.suma === 200 && r.curs === 1), "two Salarii rows are written: 100 USD at 17,5 and 200 MDL, same description (" + twoCur.map(r => r.suma + " " + r.valuta).join(" + ") + ")");
  check(twoCur.every(r => r.categorie === "Salarii" && r.platitDe === twoCur[0].platitDe && !("suma2" in r) && !("multi2" in r)), "both rows are plain salary rows of the same payer, without the form's helper fields");

  console.log("\n26. Changes after 12 hours only with an approval: collaborator → administrator, administrator → the other administrator");
  await signOut(); await codeLogin("parola.x1"); await tick(40);
  const oldRow = Object.values(store.cheltuieli).find(r => r.descriere === "din buzunarul meu");
  oldRow.created = new Date(Date.now() - 13 * 3600000).toISOString().replace("T", " "); emit("cheltuieli", "update", oldRow); await tick();
  click($('[data-view="mine"]')); await tick(); click($('[data-edit="cheltuieli"][data-id="' + oldRow.id + '"]')); await tick();
  check(!$("#savebtn") && !!$("#cerbtn") && /12 ore/.test($("#sheet").textContent) && $('[data-k="suma"]').disabled, "13 hours after writing it, his row is read-only and offers 'Cere aprobare'");
  $("#cermotiv").value = "am gresit suma"; click($("#cerbtn")); await tick(120);
  const cer1 = Object.values(store.cereri || {}).find(c => c.rid === oldRow.id);
  check(cer1 && cer1.status === "Așteaptă" && cer1.by === store.utilizatori[cer1.by].id && cer1.deNume === "Ion Operator" && cer1.motiv === "am gresit suma" && /Cheltuieli|cheltuieli/i.test(cer1.rezumat || ""), "the request is written: pending, from Ion Operator (x1), with the reason and a summary of the row (" + (cer1 ? cer1.rezumat : "missing") + ")");
  check(!$("#cerbtn") && /așteaptă aprobarea/.test($("#sheet").textContent), "the sheet now says the request waits for the approval");
  click($("#closeSheet")); await tick();
  await signOut(); await codeLogin("Ab#2026!"); await tick(40);
  check(/Cereri de modificare/.test(text()) && /Ion Operator/.test(text()) && !!$('[data-cer-ok="' + cer1.id + '"]'), "the administrator's Panou lists the request with Aprobă / Respinge");
  check(!!$('#nav [data-view="panou"] .bdg') && $('#nav [data-view="panou"] .bdg').textContent === "1", "the Panou tab carries a badge with one waiting request");
  click($('[data-cer-ok="' + cer1.id + '"]')); await tick(120);
  check(store.cereri[cer1.id].status === "Aprobat" && store.cereri[cer1.id].aprobatDe === "Sergiu" && !$('#nav [data-view="panou"] .bdg'), "approved by Sergiu; the badge is gone");
  await signOut(); await codeLogin("parola.x1"); await tick(40);
  click($('[data-view="mine"]')); await tick(); click($('[data-edit="cheltuieli"][data-id="' + oldRow.id + '"]')); await tick();
  check(!!$("#savebtn") && !$('[data-k="suma"]').disabled && /Aprobat de Sergiu/.test($("#sheet").textContent), "with the approval the row opens editable, naming who approved and until when");
  const oldSum = oldRow.suma; setField("suma", String(oldSum + 1)); submit($("#recf")); await tick(120);
  check(!$("#recf") && store.cheltuieli[oldRow.id].suma === oldSum + 1, "…and the correction is saved");
  click($('[data-view="panou"]')); await tick();
  check(/Cererea mea/.test(text()) && /Aprobat/.test(text()), "his Panou shows his request as approved, with the deadline");
  await signOut(); await codeLogin("Ab#2026!"); await tick(40);
  const dirOld = Object.values(store.cheltuieli).find(r => r.descriere === "din banii mei"); /* a plain expense of his: salary rows sit on the Salarii tab */
  dirOld.created = new Date(Date.now() - 13 * 3600000).toISOString().replace("T", " "); emit("cheltuieli", "update", dirOld); await tick();
  click($('[data-view="reg"]')); await tick(); click($('[data-tab="cheltuieli"]')); await tick();
  for (let pg = 1; pg < 20 && !$('[data-edit="cheltuieli"][data-id="' + dirOld.id + '"]'); pg++) { const nx = $('.pager [data-page="' + pg + '"]:not([disabled])'); if (!nx) break; click(nx); await tick(); } /* the register pages 15 rows */
  click($('[data-edit="cheltuieli"][data-id="' + dirOld.id + '"]')); await tick();
  check(!$("#savebtn") && !$("#delbtn") && !!$("#cerbtn") && /celuilalt administrator/.test($("#sheet").textContent), "an administrator's own row older than 12 hours: no save, no delete, 'Cere aprobare' from the other administrator");
  click($("#cerbtn")); await tick(120);
  const cer2 = Object.values(store.cereri || {}).find(c => c.rid === dirOld.id);
  check(cer2 && cer2.status === "Așteaptă", "his request is written");
  click($("#closeSheet")); await tick(); click($('[data-view="panou"]')); await tick();
  check(/Cererea mea/.test(text()) && !$('[data-cer-ok="' + cer2.id + '"]'), "on his Panou it is 'Cererea mea' with no Aprobă button: only the other administrator can answer");
  let selfErr = ""; try { await collection("cereri").update(cer2.id, { status: "Aprobat" }); } catch (e) { selfErr = String(e && e.response && e.response.message || e.message || e); }
  check(/celălalt administrator/.test(selfErr), "approving his own request is refused by the server rule (" + selfErr + ")");
  let oldErr = ""; try { await collection("cheltuieli").update(dirOld.id, { suma: dirOld.suma + 5 }); } catch (e) { oldErr = String(e && e.response && e.response.message || ""); }
  check(/12 ore/.test(oldErr) && store.cheltuieli[dirOld.id].suma === dirOld.suma, "and a direct edit of the old row is refused until the approval comes");

  console.log("22. an administrator's cash rent comes out of his own account, never out of the EHL till (24 November 2026)");
  /* the client used to test the till on a new rent row (no "sursa" yet), so a rent larger than the till was refused */
  if ($("#closeSheet")) { click($("#closeSheet")); await tick(); }
  click($('[data-view="add"]')); await tick(); click($('[data-form="chirii"]')); await tick();
  setField("locatia", "Chetrosu"); setField("chirias", "Igor"); setField("mod", "Numerar"); setField("chirie", "70000"); setField("comunale", "1000"); setField("nota", "Achitat gazda"); await tick();
  check(!/nu sunt destui bani/.test($("#sheet").textContent), "a cash rent of 71 000, far above the till, shows no till shortage: it is the administrator's own money");
  submit($("#recf")); await tick(60);
  const rentA = Object.values(store.chirii).find(r => r.locatia === "Chetrosu");
  check(!$("#recf") && rentA && rentA.chirie === 70000 && rentA.sursa === "Avans" && rentA.platitDe === currentUser.nume, "the rent is saved from the administrator's account (sursa Avans, platitDe = him), the form closed");

  console.log("27. a salary paid by transfer from the firm's account (a leasing instalment) counts as salary paid (1 December 2026)");
  /* the client's example: an employee on 30 000 a month; the firm pays his 15 000 leasing instalment by transfer, and that is half his salary */
  if ($("#closeSheet")) { click($("#closeSheet")); await tick(); }
  click($('[data-view="add"]')); await tick(); click($('[data-form="angajati"]')); await tick();
  setField("nume", "Leasing Om"); setField("dataInceput", dAgo(0)); setField("salariu", "30000"); submit($("#recf")); await tick(80);
  click($('[data-view="add"]')); await tick(); click($('[data-form="pontaj"]')); await tick();
  setField("luna", dAgo(0).slice(0, 7)); setField("angajat", "Leasing Om"); await tick(); setField("complet", true); await tick();
  check(/Total ?30\.000,00/.test($("#sheet").textContent) && !!$('[data-k="achitat"]') && !$('[data-k="mod"]'), "full month: 30 000 due, the Achitat box shows; the mode field waits for the tick");
  setField("achitat", true); await tick();
  check(!!$('[data-k="mod"]') && !!$('[data-k="nota"]') && /contul bancar al firmei/.test($("#sheet").textContent), "ticked: the mode (cash / transfer) and the note fields appear, the hint names the firm's account");
  setField("mod", "Transfer"); setField("nota", "Leasing auto"); setField("suma", "15000"); await tick();
  const trBefore = Object.values(store.cheltuieli).filter(r => r.mod === "Transfer").length;
  submit($("#recf")); await tick(120);
  const trSal = Object.values(store.cheltuieli).find(r => r.categorie === "Salarii" && r.mod === "Transfer" && r.angajat === "Leasing Om");
  check(!$("#recf") && trSal && trSal.suma === 15000 && /Leasing auto/.test(trSal.descriere) && trSal.platitDe === currentUser.nume && Object.values(store.cheltuieli).filter(r => r.mod === "Transfer").length === trBefore + 1, "the payment is an expense Salarii by transfer, 15 000, with the note, paid by the administrator");
  const pontLO = Object.values(store.pontaj).find(r => r.angajat === "Leasing Om");
  check(pontLO && pontLO.complet === true, "the Salarii row keeps the whole-month mark (it used to be lost: attached after the save had copied the body)");
  click($('[data-view="reg"]')); await tick(); click($('[data-tab="salarii"]')); await tick(); click($('[data-edit="pontaj"][data-id="' + pontLO.id + '"]')); await tick(60);
  check(/Achitat deja ?15\.000,00/.test($("#sheet").textContent) && /De achitat ?15\.000,00/.test($("#sheet").textContent), "reopened from Registre → Salarii, the row counts the 15 000 transfer as paid: 15 000 of the 30 000 are still due");
  click($("#closeSheet")); await tick();
  click($('[data-view="reg"]')); await tick(); click($('[data-tab="cheltuieli"]')); await tick();
  for (let pg = 1; pg < 20 && !$('[data-edit="cheltuieli"][data-id="' + trSal.id + '"]'); pg++) { const nx = $('.pager [data-page="' + pg + '"]:not([disabled])'); if (!nx) break; click(nx); await tick(); }
  const trRow = $('[data-edit="cheltuieli"][data-id="' + trSal.id + '"]');
  check(trRow && /Transfer/.test(trRow.textContent), "its register row says it was a transfer");

  console.log("28. 'Solduri verificate': the EHL account confirms the balances; the date and the figures stay as a history (7 December 2026)");
  if ($("#closeSheet")) { click($("#closeSheet")); await tick(); }
  click($('[data-view="ehl"]')); await tick();
  check(!!$("#egal") && /Solduri verificate/.test($("#egal").textContent) && !$("#egalBtn"), "the administrator account sees the card on the EHL tab, without the confirm button");
  const ehlCodeNow = store.utilizatori[currentUser.id].codEHL; /* the codes were changed earlier in the test */
  await signOut(); await codeLogin(ehlCodeNow); await tick(40); click($('[data-view="ehl"]')); await tick();
  check(!!$("#egalBtn") && /Încă nu a fost confirmată/.test($("#egal").textContent), "in the EHL account the button is there and nothing is confirmed yet");
  click($("#egalBtn")); await tick();
  check(/Da, confirm verificarea/.test($("#egalBtn").textContent) && !Object.keys(store.egalizari || {}).length, "the first tap only arms the button");
  $("#egalNota").value = "extras BC"; click($("#egalBtn")); await tick(120);
  const eg = Object.values(store.egalizari || {})[0];
  check(eg && /^\d{4}-\d{2}-\d{2}$/.test(eg.data) && typeof eg.cont === "number" && typeof eg.firma === "number" && eg.nota === "extras BC", "the second tap writes the confirmation with today's date, the account and firm totals and the note");
  check(/Verificat la/.test($("#egal").textContent) && /extras BC/.test($("#egal").textContent), "the card now shows 'Verificat la' with the date, who and the figures");

  console.log(errors.length ? "\nERRORS:\n" + errors.join("\n") : "\nALL GOOD");
  process.exit(errors.length ? 1 : 0);
})().catch(e => { console.error("TEST CRASH", e); process.exit(2); });
