// Llop de Mar · notificacions push al mòbil (Web Push).
//
// La funció no rep el text de les notificacions de l'app: compara les dades actuals
// (ldm:outings, ldm:avisos) amb una foto desada a ldm:push_state i envia el que és nou:
//   · avisos del club o del grup (kind "public")             → pref "avisos"
//   · avisos personals (plaça des de la llista d'espera...)  → pref "meves"
//   · sortida cancel·lada o canviada d'hora/dia               → pref "meves"
//   · sortides noves del teu grup (setmana nova)              → pref "grup"
//   · sortides d'altres grups que s'obren a tothom            → pref "tots"
//   · entrenaments de competició nous (als del grup) o esborrats (als apuntats) → pref "entrena"
//   · patró ("ldm:push:patro"): avisos d'altres (avisos), sortides cancel·lades/canviades (sortides),
//     obertures a tothom (tots) i socis nous pendents d'aprovar (altes)
// Subscripcions: files app_data "ldm:push:<memberId|patro>" = [{endpoint,keys,lang,prefs,ts}].
// Només s'envia a qui surti a push_config.audience ("all", o llista d'ids i/o "patro").
//
// POST {action:"check"}            → revisa i envia (l'app el crida després de desar; i un cron cada pocs minuts)
// POST {action:"test",memberId}    → notificació de prova a aquest soci
// Secrets: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY (i opcional VAPID_SUBJECT).
import webpush from "npm:web-push@3.6.7";
import postgres from "npm:postgres@3.4.5";

// Connexió directa a la base de dades (l'API REST amb la clau de servei no funciona en aquest projecte).
const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const TZ = "Europe/Madrid";
const STATE_KEY = "ldm:push_state";
const DRY: any[] | null = Deno.env.get("PUSH_DRY") ? [] : null; // només per a proves locals
const NEW_AVISO_MAX_AGE_MS = 6 * 3600 * 1000;

// Claus VAPID: secrets de la funció o, si no n'hi ha, la taula push_config (RLS sense polítiques: només service role).
let vapidReady = false;
async function ensureVapid() {
  if (vapidReady) return;
  let pub = Deno.env.get("VAPID_PUBLIC_KEY"), priv = Deno.env.get("VAPID_PRIVATE_KEY");
  if (!pub || !priv) {
    const rows = await configRows(["vapid_public", "vapid_private"]);
    pub = rows.find((x) => x.key === "vapid_public")?.value;
    priv = rows.find((x) => x.key === "vapid_private")?.value;
  }
  if (!pub || !priv) throw new Error("VAPID keys missing");
  webpush.setVapidDetails(Deno.env.get("VAPID_SUBJECT") || "https://remllopdemar.github.io/app/", pub, priv);
  vapidReady = true;
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// ── Base de dades ───────────────────────────────────────────────────────────
async function getRows(keys: string[]): Promise<{ key: string; value: any }[]> {
  if (!keys.length) return [];
  return [...(await sql`select key, value from public.app_data where key = any(${keys})`)] as any;
}
async function configRows(keys: string[]): Promise<{ key: string; value: string }[]> {
  return [...(await sql`select key, value from public.push_config where key = any(${keys})`)] as any;
}
// Desat atòmic amb ldm_cas. expected null/undefined = la fila no existeix (NULL de SQL, no JSON null).
async function cas(key: string, expected: unknown, next: unknown): Promise<boolean> {
  const exp = expected === null || expected === undefined ? null : sql.json(expected as any);
  const [r] = await sql`select public.ldm_cas(${key}, ${exp}::jsonb, ${sql.json(next as any)}::jsonb) as r`;
  return !!r?.r?.ok;
}

// ── Hora de Madrid ──────────────────────────────────────────────────────────
function tzOffsetMs(utcMs: number): number {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(utcMs)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}
// Instant (ms UTC) de la data/hora local de Madrid.
function madrid(dateStr: string, hh: number, mm: number, dayOffset = 0): number | null {
  const [y, m, d] = String(dateStr || "").split("-").map(Number);
  if (!y || !m || !d) return null;
  const guess = Date.UTC(y, m - 1, d + dayOffset, hh, mm);
  let t = guess - tzOffsetMs(guess);
  t = guess - tzOffsetMs(t);
  return t;
}

// ── Regles de les sortides (copiades d'index.html) ─────────────────────────
const GROUP_TIMES: Record<number, string> = { 1: "20:15", 2: "19:00", 3: "17:45", 4: "16:30", 5: "09:15", 6: "08:00" };
const OPEN_RULES = { morningCutoffHour: 10, morning: { dayOffset: -1, hour: "20:00" }, afternoon: { dayOffset: 0, hour: "07:30" } };
const isGeneral = (o: any) => !!o?.openAllGroups || Number(o?.groupId) === 0;
function timeParts(o: any) {
  const [h, m] = String(o?.time || GROUP_TIMES[o?.groupId] || "00:00").replace(".", ":").split(":").map(Number);
  return { h: Number.isFinite(h) ? h : 0, m: Number.isFinite(m) ? m : 0 };
}
const startAt = (o: any) => { const { h, m } = timeParts(o); return madrid(o.date, h, m); };
function isPast(o: any, now: number) { const s = startAt(o); return s == null ? true : now >= s + 15 * 60000; }
function naturalOpenAt(o: any): number | null {
  if (isGeneral(o)) return null;
  const [y, mo, d] = String(o.date || "").split("-").map(Number);
  if (!y) return null;
  const dow = new Date(Date.UTC(y, mo - 1, d, 12)).getUTCDay();
  if (!(dow === 1 || dow === 3) || !GROUP_TIMES[Number(o.groupId)]) return null;
  const rule = timeParts(o).h < OPEN_RULES.morningCutoffHour ? OPEN_RULES.morning : OPEN_RULES.afternoon;
  const [hh, mm] = rule.hour.split(":").map(Number);
  return madrid(o.date, hh, mm, rule.dayOffset);
}
const openToAll = (o: any, now: number) => isGeneral(o) || !!o.isOpen || ((naturalOpenAt(o) ?? Infinity) <= now);
const arr = (a: any) => (Array.isArray(a) ? a : []);
const participants = (o: any) => [...arr(o.signups), ...arr(o.waitlist), ...arr(o.helmsmanSignups)];
function freeSpots(o: any) {
  const cap = Number(o.capacity || 8);
  return Math.max(0, cap - arr(o.signups).filter((s: any) => !s.isReserve).length);
}

// ── Textos ──────────────────────────────────────────────────────────────────
type L = "ca" | "es" | "fr" | "en" | "it" | "pt";
const LOC: Record<L, string> = { ca: "ca-ES", es: "es-ES", fr: "fr-FR", en: "en-GB", it: "it-IT", pt: "pt-PT" };
const T: Record<L, Record<string, string>> = {
  ca: { trNew: "🏆 Nou entrenament", trNews: "🏆 Nous entrenaments", trCancel: "❌ Entrenament cancel·lat", trCancelB: "S'ha cancel·lat {0}", pend: "🆕 Nova sol·licitud d'alta", club: "📢 Nou avís del club", grp: "📢 Avís del {0}", promo: "✅ Tens plaça", promoB: "Has entrat a {0}", promoR: "Has entrat com a reserva a {0}",
    back: "↩️ Tornes a la llista d'espera", backB: "S'ha tancat la segona barca a {0}", cancel: "❌ Sortida cancel·lada", cancelB: "S'ha cancel·lat {0}",
    mod: "✏️ Sortida canviada", modB: "{0} ara és {1}", week: "🚣 Ja et pots apuntar", all: "🔓 Obertes a tothom", free: "{0} places", free1: "1 plaça", full: "plena",
    test: "🔔 Notificacions activades", testB: "Rebràs els avisos del club en aquest mòbil." },
  es: { trNew: "🏆 Nuevo entrenamiento", trNews: "🏆 Nuevos entrenamientos", trCancel: "❌ Entrenamiento cancelado", trCancelB: "Se ha cancelado {0}", pend: "🆕 Nueva solicitud de alta", club: "📢 Nuevo aviso del club", grp: "📢 Aviso del {0}", promo: "✅ Tienes plaza", promoB: "Has entrado en {0}", promoR: "Has entrado como reserva en {0}",
    back: "↩️ Vuelves a la lista de espera", backB: "Se ha cerrado la segunda barca en {0}", cancel: "❌ Salida cancelada", cancelB: "Se ha cancelado {0}",
    mod: "✏️ Salida cambiada", modB: "{0} ahora es {1}", week: "🚣 Ya te puedes apuntar", all: "🔓 Abiertas a todos", free: "{0} plazas", free1: "1 plaza", full: "llena",
    test: "🔔 Notificaciones activadas", testB: "Recibirás los avisos del club en este móvil." },
  fr: { trNew: "🏆 Nouvel entraînement", trNews: "🏆 Nouveaux entraînements", trCancel: "❌ Entraînement annulé", trCancelB: "{0} est annulé", pend: "🆕 Nouvelle demande d'inscription", club: "📢 Nouvel avis du club", grp: "📢 Avis du {0}", promo: "✅ Vous avez une place", promoB: "Vous êtes inscrit à {0}", promoR: "Vous êtes réserve pour {0}",
    back: "↩️ Retour en liste d'attente", backB: "Le deuxième bateau est fermé pour {0}", cancel: "❌ Sortie annulée", cancelB: "{0} est annulée",
    mod: "✏️ Sortie modifiée", modB: "{0} est maintenant {1}", week: "🚣 Inscriptions ouvertes", all: "🔓 Ouvertes à tous", free: "{0} places", free1: "1 place", full: "complète",
    test: "🔔 Notifications activées", testB: "Vous recevrez les avis du club sur ce téléphone." },
  en: { trNew: "🏆 New training session", trNews: "🏆 New training sessions", trCancel: "❌ Training cancelled", trCancelB: "{0} has been cancelled", pend: "🆕 New membership request", club: "📢 New club notice", grp: "📢 Notice for {0}", promo: "✅ You've got a place", promoB: "You're now in {0}", promoR: "You're now reserve for {0}",
    back: "↩️ Back on the waiting list", backB: "The second boat was closed for {0}", cancel: "❌ Outing cancelled", cancelB: "{0} has been cancelled",
    mod: "✏️ Outing changed", modB: "{0} is now {1}", week: "🚣 Sign-ups are open", all: "🔓 Open to everyone", free: "{0} places", free1: "1 place", full: "full",
    test: "🔔 Notifications on", testB: "You'll get club notices on this phone." },
  it: { trNew: "🏆 Nuovo allenamento", trNews: "🏆 Nuovi allenamenti", trCancel: "❌ Allenamento annullato", trCancelB: "{0} è stato annullato", pend: "🆕 Nuova richiesta di iscrizione", club: "📢 Nuovo avviso del club", grp: "📢 Avviso del {0}", promo: "✅ Hai un posto", promoB: "Sei entrato in {0}", promoR: "Sei entrato come riserva in {0}",
    back: "↩️ Torni in lista d'attesa", backB: "È stata chiusa la seconda barca in {0}", cancel: "❌ Uscita annullata", cancelB: "{0} è stata annullata",
    mod: "✏️ Uscita modificata", modB: "{0} ora è {1}", week: "🚣 Iscrizioni aperte", all: "🔓 Aperte a tutti", free: "{0} posti", free1: "1 posto", full: "piena",
    test: "🔔 Notifiche attivate", testB: "Riceverai gli avvisi del club su questo telefono." },
  pt: { trNew: "🏆 Novo treino", trNews: "🏆 Novos treinos", trCancel: "❌ Treino cancelado", trCancelB: "{0} foi cancelado", pend: "🆕 Novo pedido de inscrição", club: "📢 Novo aviso do clube", grp: "📢 Aviso do {0}", promo: "✅ Tens lugar", promoB: "Entraste em {0}", promoR: "Entraste como reserva em {0}",
    back: "↩️ Voltas à lista de espera", backB: "Fechou o segundo barco em {0}", cancel: "❌ Saída cancelada", cancelB: "{0} foi cancelada",
    mod: "✏️ Saída alterada", modB: "{0} agora é {1}", week: "🚣 Já te podes inscrever", all: "🔓 Abertas a todos", free: "{0} lugares", free1: "1 lugar", full: "cheia",
    test: "🔔 Notificações ativadas", testB: "Vais receber os avisos do clube neste telemóvel." },
};
const lng = (l: any): L => (l in T ? l : "ca");
const fmt = (s: string, ...a: string[]) => s.replace(/\{(\d)\}/g, (_, i) => a[+i] ?? "");
function plain(s: string, max = 180) {
  const t = String(s || "").replace(/<[^>]*>/g, " ").replace(/[*_~`#>\[\]]/g, "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

type Ctx = { groups: any[]; outings: any[] };
// Grups de competició (copiat d'index.html: COMP_GROUPS)
const COMP: Record<string, Record<L, string>> = {
  M: { ca: "Masculí", es: "Masculino", fr: "Masculin", en: "Men's", it: "Maschile", pt: "Masculino" },
  F: { ca: "Femení", es: "Femenino", fr: "Féminin", en: "Women's", it: "Femminile", pt: "Feminino" },
  X: { ca: "Mixt", es: "Mixto", fr: "Mixte", en: "Mixed", it: "Misto", pt: "Misto" },
};
const memberComp = (m: any) => arr(m?.compGroups).map(String).filter((c: string) => c in COMP);
function trLabel(t: { cg: string; d: string; t: string; pl?: string }, l: L) {
  const name = COMP[t.cg]?.[l] || "";
  return [name, whenStr({ date: t.d, time: t.t }, l), t.pl ? plain(t.pl, 40) : ""].filter(Boolean).join(" · ");
}
const gName = (ctx: Ctx, gid: any) =>
  String(ctx.groups.find((g) => Number(g.id) === Number(gid))?.name || "").split(" · ")[0] || "Grup";
function whenStr(o: { date: string; time: string }, l: L) {
  const [y, m, d] = o.date.split("-").map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString(LOC[l], { weekday: "short", timeZone: "UTC" });
  return `${wd} ${d}/${m} ${o.time || ""}`.trim();
}
function outLabel(ctx: Ctx, o: any, l: L) {
  const name = isGeneral(o) ? plain(o.title || "Sortida oberta", 40) : gName(ctx, o.groupId);
  return `${name} · ${whenStr(o, l)}`;
}

// ── Destinataris ────────────────────────────────────────────────────────────
const memberGids = (m: any) => [Number(m.groupId || 0), Number(m.groupId2 || 0)].filter(Boolean);
function entryMid(e: any, membres: any[]): number | null {
  if (e?.mid) return Number(e.mid);
  const m = membres.find((x) => x.name === e?.name && (!e?.gid || Number(x.groupId) === Number(e.gid)));
  return m ? Number(m.id) : null;
}

// mid: id del soci o "patro" (el patró entra amb clau i no té fitxa de soci).
type Msg = { mid: number | "patro"; pref: string; build: (l: L) => { title: string; body: string }; tag: string };

// ── Revisió principal ───────────────────────────────────────────────────────
async function check() {
  const now = Date.now();
  const rows = await getRows([...["outings", "avisos", "membres", "groups", "trainings"].map((k) => `ldm:${k}`), STATE_KEY]);
  const get = (k: string) => rows.find((r) => r.key === k)?.value;
  const outings = arr(get("ldm:outings"));
  const avisos = arr(get("ldm:avisos"));
  const allMembres = arr(get("ldm:membres"));
  const membres = allMembres.filter((m: any) => !m.pending && m.id);
  const pending = allMembres.filter((m: any) => m?.pending && m.id);
  const groups = arr(get("ldm:groups"));
  const rawState = get(STATE_KEY);
  const prev = arr(rawState)[0] || null;
  const ctx: Ctx = { groups, outings };
  const upcoming = outings.filter((o: any) => o && o.id && !isPast(o, now));

  // Foto de les sortides futures (per detectar cancel·lacions i canvis)
  const snap: Record<string, any> = {};
  for (const o of upcoming) {
    snap[o.id] = { d: o.date, t: o.time, g: Number(o.groupId || 0), gen: isGeneral(o), ttl: isGeneral(o) ? o.title : "",
      p: [...new Set(participants(o).map((e) => entryMid(e, membres)).filter(Boolean))] };
  }
  // Entrenaments de competició futurs (per detectar-ne de nous i d'esborrats)
  const trSnap: Record<string, any> = {};
  for (const t of arr(get("ldm:trainings"))) {
    if (!t?.id || !(String(t.cg) in COMP)) continue;
    const [h, mi] = String(t.time || "00:00").split(":").map(Number);
    const st = madrid(t.date, h || 0, mi || 0);
    if (st == null || now >= st) continue;
    trSnap[t.id] = { cg: String(t.cg), d: t.date, t: t.time || "", pl: t.place || "", by: t.by || "",
      p: arr(t.going).map((e: any) => Number(e?.mid)).filter(Boolean) };
  }
  const next: any = { v: 1, at: new Date(now).toISOString(), avisos: avisos.slice(0, 400).map((a: any) => a.id), outs: snap, grp: {}, all: {}, pend: pending.map((m: any) => m.id), trs: trSnap };
  for (const o of upcoming) {
    if (!isGeneral(o)) next.grp[o.id] = 1;
    if (openToAll(o, now)) next.all[o.id] = 1;
  }

  const msgs: Msg[] = [];
  if (prev) {
    const seen = new Set(arr(prev.avisos).map(String));
    const toAll = (pred: (m: any) => boolean) => membres.filter(pred).map((m) => Number(m.id));

    // 1) Avisos nous
    for (const a of avisos) {
      if (!a?.id || seen.has(String(a.id))) continue;
      const created = Date.parse(a.createdAt || "") || 0;
      if (now - created > NEW_AVISO_MAX_AGE_MS) continue;
      if (a.kind === "public") {
        const gid = a.audience === "group" ? Number(a.groupId) : 0;
        const body = plain(a.text) || "🖼️";
        const ids = toAll((m) => (gid ? memberGids(m).includes(gid) : true) && m.name !== a.byName);
        for (const mid of ids) msgs.push({ mid, pref: "avisos", tag: `avis-${a.id}`,
          build: (l) => ({ title: gid ? fmt(T[l].grp, gName(ctx, gid)) : T[l].club, body }) });
      } else if (a.kind === "personal") {
        const mid = a.toMemberId ? Number(a.toMemberId) : entryMid({ name: a.toName, gid: a.toGid }, membres);
        if (!mid) continue;
        const o = outings.find((x: any) => String(x.id) === String(a.outingId));
        const lab = (l: L) => (o ? outLabel(ctx, o, l) : plain(a.message || a.text, 80));
        if (a.type === "waitlist_promoted") {
          const asRes = /com a reserva/.test(a.message || a.text || "");
          msgs.push({ mid, pref: "meves", tag: `p-${a.id}`, build: (l) => ({ title: T[l].promo, body: fmt(asRes ? T[l].promoR : T[l].promoB, lab(l)) }) });
        } else if (a.type === "second_boat_closed") {
          msgs.push({ mid, pref: "meves", tag: `p-${a.id}`, build: (l) => ({ title: T[l].back, body: fmt(T[l].backB, lab(l)) }) });
        } else {
          msgs.push({ mid, pref: "meves", tag: `p-${a.id}`, build: () => ({ title: plain(a.title || "Llop de Mar", 60), body: plain(a.message || a.text) }) });
        }
      } else if (a.kind === "log" && a.type === "outing_deleted") {
        const s = prev.outs?.[a.outingId];
        if (!s || snap[a.outingId]) continue;
        const o = { date: s.d, time: s.t, groupId: s.g, openAllGroups: s.gen, title: s.ttl };
        for (const mid of arr(s.p)) msgs.push({ mid: Number(mid), pref: "meves", tag: `c-${a.outingId}`,
          build: (l) => ({ title: T[l].cancel, body: fmt(T[l].cancelB, outLabel(ctx, o, l)) }) });
      }
    }

    // 2) Sortides canviades de dia o hora
    for (const o of upcoming) {
      const s = prev.outs?.[o.id];
      if (!s || (s.d === o.date && s.t === o.time)) continue;
      const before = { ...o, date: s.d, time: s.t };
      for (const mid of snap[o.id].p) msgs.push({ mid: Number(mid), pref: "meves", tag: `m-${o.id}`,
        build: (l) => ({ title: T[l].mod, body: fmt(T[l].modB, outLabel(ctx, before, l), whenStr(o, l)) }) });
    }

    // 3) Sortides noves del teu grup i 4) sortides que s'obren a tothom: un sol missatge per soci
    const newGrp = upcoming.filter((o: any) => !isGeneral(o) && !prev.grp?.[o.id] && !prev.outs?.[o.id]);
    const newAll = upcoming.filter((o: any) => openToAll(o, now) && !prev.all?.[o.id]);
    const byDate = (a: any, b: any) => (a.date + a.time).localeCompare(b.date + b.time);
    newGrp.sort(byDate); newAll.sort(byDate);
    for (const m of membres) {
      const mid = Number(m.id), gids = memberGids(m);
      const mine = newGrp.filter((o: any) => gids.includes(Number(o.groupId)));
      if (mine.length) msgs.push({ mid, pref: "grup", tag: `w-${mine[0].id}`,
        build: (l) => ({ title: T[l].week, body: mine.map((o: any) => outLabel(ctx, o, l)).join(" · ") }) });
      const others = newAll.filter((o: any) =>
        (isGeneral(o) || !gids.includes(Number(o.groupId))) && !snap[o.id].p.includes(mid));
      if (others.length) msgs.push({ mid, pref: "tots", tag: `a-${others[0].id}`,
        build: (l) => ({ title: T[l].all, body: allBody(others, l) }) });
    }

    // 6) Entrenaments de competició: nous (als socis del grup, un sol missatge) i esborrats (als apuntats).
    //    Si la foto anterior encara no en tenia (primera revisió amb aquesta versió), només es desa.
    if (prev.trs) {
      const newTr = Object.entries(trSnap).filter(([id]) => !prev.trs[id]).map(([, t]) => t as any)
        .sort((a: any, b: any) => (a.d + a.t).localeCompare(b.d + b.t));
      for (const m of membres) {
        const mine = newTr.filter((t: any) => memberComp(m).includes(t.cg) && t.by !== m.name);
        if (mine.length) msgs.push({ mid: Number(m.id), pref: "entrena", tag: `tr-${Object.keys(trSnap).find((k) => trSnap[k] === mine[0])}`,
          build: (l) => ({ title: mine.length > 1 ? T[l].trNews : T[l].trNew, body: mine.map((t: any) => trLabel(t, l)).join("\n") }) });
      }
      for (const [id, t] of Object.entries(prev.trs as Record<string, any>)) {
        if (trSnap[id]) continue;
        const [h, mi] = String(t.t || "00:00").split(":").map(Number);
        const st = madrid(t.d, h || 0, mi || 0);
        if (st == null || now >= st) continue; // ja ha passat: no és una cancel·lació
        for (const mid of arr(t.p)) msgs.push({ mid: Number(mid), pref: "entrena", tag: `trc-${id}`,
          build: (l) => ({ title: T[l].trCancel, body: fmt(T[l].trCancelB, trLabel(t, l)) }) });
      }
    }

    // 5) Patró: avisos d'altres, sortides cancel·lades o canviades, obertures a tothom i sol·licituds d'alta.
    for (const a of avisos) {
      if (!a?.id || seen.has(String(a.id))) continue;
      if (now - (Date.parse(a.createdAt || "") || 0) > NEW_AVISO_MAX_AGE_MS || a.byRole === "patron") continue;
      if (a.kind === "public") {
        const gid = a.audience === "group" ? Number(a.groupId) : 0;
        const body = plain(a.text) || "🖼️";
        msgs.push({ mid: "patro", pref: "avisos", tag: `avis-${a.id}`,
          build: (l) => ({ title: gid ? fmt(T[l].grp, gName(ctx, gid)) : T[l].club, body }) });
      } else if (a.kind === "log" && a.type === "outing_deleted") {
        const s = prev.outs?.[a.outingId];
        if (!s || snap[a.outingId]) continue;
        const o = { date: s.d, time: s.t, groupId: s.g, openAllGroups: s.gen, title: s.ttl };
        msgs.push({ mid: "patro", pref: "sortides", tag: `c-${a.outingId}`,
          build: (l) => ({ title: T[l].cancel, body: fmt(T[l].cancelB, outLabel(ctx, o, l)) }) });
      }
    }
    for (const o of upcoming) {
      const s = prev.outs?.[o.id];
      if (!s || (s.d === o.date && s.t === o.time)) continue;
      const before = { ...o, date: s.d, time: s.t };
      msgs.push({ mid: "patro", pref: "sortides", tag: `m-${o.id}`,
        build: (l) => ({ title: T[l].mod, body: fmt(T[l].modB, outLabel(ctx, before, l), whenStr(o, l)) }) });
    }
    if (newAll.length) msgs.push({ mid: "patro", pref: "tots", tag: `a-${newAll[0].id}`,
      build: (l) => ({ title: T[l].all, body: allBody(newAll, l) }) });
    const prevPend = new Set(arr(prev.pend).map(String));
    const newPend = prev.pend ? pending.filter((m: any) => !prevPend.has(String(m.id))) : [];
    if (newPend.length) msgs.push({ mid: "patro", pref: "altes", tag: `alta-${newPend[0].id}`,
      build: (l) => ({ title: T[l].pend, body: newPend.map((m: any) => `${plain(m.name, 40)} · ${gName(ctx, m.groupId)}`).join(" · ") }) });
  }

  function allBody(list: any[], l: L) {
    return list.map((o: any) => {
      const f = freeSpots(o);
      return `${outLabel(ctx, o, l)} (${f === 0 ? T[l].full : f === 1 ? T[l].free1 : fmt(T[l].free, String(f))})`;
    }).join(" · ");
  }

  // Desem l'estat abans d'enviar: si una altra revisió ha passat alhora, no enviem res repetit.
  if (!(await cas(STATE_KEY, rawState ?? null, [next]))) return { ok: true, skipped: "concurrent" };
  if (!msgs.length) return { ok: true, sent: 0, init: !prev };
  return { ok: true, ...(await deliver(msgs)) };
}

// ── Enviament ───────────────────────────────────────────────────────────────
// Filtre de destinataris (push_config.audience): "all" = tothom; "id1,id2" = només aquests socis;
// sense fila, buit o error de lectura = ningú. Es llegeix a cada enviament.
async function audience(): Promise<"all" | Set<string>> {
  try {
    const v = String((await configRows(["audience"]))[0]?.value ?? "").trim();
    if (v.toLowerCase() === "all") return "all";
    return new Set(v.split(",").map((x) => x.trim().toLowerCase()).filter((x) => x === "patro" || /^\d+$/.test(x)));
  } catch (_) {
    return new Set();
  }
}

async function deliver(allMsgs: Msg[]) {
  const aud = await audience();
  const msgs = aud === "all" ? allMsgs : allMsgs.filter((m) => aud.has(String(m.mid)));
  const held = allMsgs.length - msgs.length;
  if (!msgs.length) return { sent: 0, failed: 0, held };
  if (!DRY) await ensureVapid();
  const mids = [...new Set(msgs.map((m) => m.mid))];
  const subRows = await getRows(mids.map((id) => `ldm:push:${id}`));
  let sent = 0, failed = 0;
  for (const row of subRows) {
    const rid = row.key.slice("ldm:push:".length);
    const subs = arr(row.value).filter((s: any) => s?.endpoint && s?.keys);
    const dead = new Set<string>();
    for (const msg of msgs.filter((x) => String(x.mid) === rid)) {
      for (const s of subs) {
        if (s.prefs && s.prefs[msg.pref] === false) continue;
        const { title, body } = msg.build(lng(s.lang));
        try {
          if (DRY) { DRY.push({ mid: rid, lang: s.lang, prefOff: false, title, body, tag: msg.tag, endpoint: s.endpoint }); if (!s.endpoint.includes("dead")) { sent++; continue; } throw { statusCode: 410 }; }
          await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys },
            JSON.stringify({ title, body, tag: msg.tag }), { TTL: 12 * 3600, urgency: "high" });
          sent++;
        } catch (e: any) {
          failed++;
          if (e?.statusCode === 404 || e?.statusCode === 410) dead.add(s.endpoint);
          else console.warn("push error", e?.statusCode, e?.body || e?.message);
        }
      }
    }
    if (dead.size) await cas(row.key, row.value, subs.filter((s: any) => !dead.has(s.endpoint)));
  }
  return { sent, failed, held, ...(DRY ? { dry: DRY.splice(0) } : {}) };
}

async function test(raw: unknown) {
  const mid: number | "patro" | null = raw === "patro" ? "patro" : Number(raw) > 0 ? Number(raw) : null;
  if (!mid) return { ok: false, error: "memberId" };
  return { ok: true, ...(await deliver([{ mid, pref: "test", tag: "test",
    build: (l) => ({ title: T[l].test, body: T[l].testB }) }])) };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const b = await req.json().catch(() => ({}));
    if (b.action === "test") return json(await test(b.memberId));
    return json(await check());
  } catch (e: any) {
    console.error(e);
    return json({ ok: false, error: String(e?.message || e) }, 500);
  }
});
