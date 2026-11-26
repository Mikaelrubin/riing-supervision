// Construit data.json à partir des réponses myDevices (run_metric_view_query) enregistrées telles quelles.
// Usage : node tools/build.js <dossier_raw> <debut AAAA-MM-JJ> <fin AAAA-MM-JJ> [sortie=data.json]
// Fichiers attendus dans <dossier_raw> : temps, storeday, badfresh, badfrozen, radio, fresh, alerts, gw (.json)
const fs = require('fs');
const path = require('path');
const [raw, debut, fin, outFile = path.join(__dirname, '..', 'data.json')] = process.argv.slice(2);
if (!raw || !/^\d{4}-\d\d-\d\d$/.test(debut || '') || !/^\d{4}-\d\d-\d\d$/.test(fin || '')) {
  console.error('Usage : node tools/build.js <dossier_raw> <debut> <fin> [sortie]');
  process.exit(1);
}

const load = (name) => {
  const j = JSON.parse(fs.readFileSync(path.join(raw, name + '.json'), 'utf8'));
  if (j.error) throw new Error(name + ' : ' + JSON.stringify(j.error));
  if (j.truncated) throw new Error(name + ' : réponse tronquée, lire les pages suivantes (next_offset) et fusionner les lignes');
  const cols = j.columns || [];
  return (j.rows || []).map((r) => (Array.isArray(r) ? Object.fromEntries(cols.map((c, i) => [c, r[i]])) : r));
};
const id8 = (s) => String(s).slice(0, 8);
const store = (loc) => {
  const m = /^M0*(\d+)\s*-\s*(?:G20\s+)?(.*)$/.exec(String(loc).trim());
  if (!m) throw new Error('Nom de magasin inattendu : ' + loc);
  return { sid: m[1], name: m[2].replace(/\s+\d{5}$/, '').trim() };
};
const r1 = (v) => (Math.round(Number(v) * 10) / 10).toFixed(1);

const temps = load('temps'), storeday = load('storeday'), badFresh = load('badfresh'), badFrozen = load('badfrozen');
const radio = load('radio'), fresh = load('fresh'), alerts = load('alerts'), gw = load('gw');

const days = [];
for (let d = new Date(debut + 'T00:00:00Z'); d <= new Date(fin + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) days.push(d.toISOString().slice(0, 10));
if (days.length < 1 || days.length > 31) throw new Error('Période invalide');

const magasins = {};
const reg = (loc) => { const s = store(loc); magasins[s.sid] = s.name; return s.sid; };
[...fresh, ...storeday, ...gw].forEach((r) => reg(r.location_name));

const maxTs = Math.max(...fresh.map((r) => Date.parse(r.latest_reading_timestamp)).filter(Number.isFinite));
const hors_ligne = {};
const capteurs = fresh
  .slice()
  .sort((a, b) => String(a.parent_activation_id).localeCompare(String(b.parent_activation_id)))
  .map((r) => {
    const ts = Date.parse(r.latest_reading_timestamp);
    if (!Number.isFinite(ts) || maxTs - ts > 2 * 3600e3) hors_ligne[id8(r.parent_activation_id)] = Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 10) : 'inconnu';
    return `${id8(r.parent_activation_id)}|${reg(r.location_name)}|${String(r.parent_device_name).replace(/\|/g, '/').replace(/\s+/g, ' ').trim()}`;
  });

const temperatures = temps
  .filter((r) => r.median_temp != null)
  .map((r) => `${id8(r.parent_activation_id)}|${r1(r.min_temp)}|${r1(r.median_temp)}|${r1(r.max_temp)}`);

const mesures_par_jour = {};
Object.keys(magasins).forEach((sid) => (mesures_par_jour[sid] = days.map(() => 0)));
storeday.forEach((r) => {
  const i = days.indexOf(String(r.event_date).slice(0, 10));
  if (i >= 0) mesures_par_jour[reg(r.location_name)][i] = Number(r.device_bucket_count) || 0;
});

const hors_seuil_par_jour = [...badFresh, ...badFrozen]
  .filter((r) => days.includes(String(r.event_date).slice(0, 10)))
  .map((r) => `${String(r.event_date).slice(8, 10)}|${reg(r.location_name)}`)
  .sort();

const signal_faible = Object.fromEntries(radio.filter((r) => Number(r.avg_snr) < -5).map((r) => [id8(r.parent_activation_id), Number(r1(r.avg_snr))]));

const alertes = {};
alerts.forEach((r) => {
  const t = String(r.rule_title || '');
  const lbl = /online|offline|ligne/i.test(t) ? 'Hors ligne' : /temp/i.test(t) ? 'Température' : /batt/i.test(t) ? 'Batterie' : t;
  const k = id8(r.parent_activation_id);
  if (!alertes[k] || lbl === 'Température') alertes[k] = lbl;
});

const maxGw = Math.max(...gw.map((r) => Date.parse(r.latest_ping_timestamp)).filter(Number.isFinite));
const passerelles_hs = {};
gw.forEach((r) => {
  const ts = Date.parse(r.latest_ping_timestamp);
  if (!Number.isFinite(ts) || maxGw - ts > 30 * 60e3) passerelles_hs[reg(r.location_name)] = Number.isFinite(ts) ? new Date(ts).toISOString().slice(0, 10) : 'inconnu';
});

const out = {
  genere_le: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
  periode: { debut, fin },
  releve: new Date(maxTs).toISOString().replace(/\.\d+Z$/, 'Z'),
  magasins: Object.fromEntries(Object.entries(magasins).sort((a, b) => a[0] - b[0])),
  capteurs, hors_ligne, temperatures, mesures_par_jour, hors_seuil_par_jour, signal_faible, alertes, passerelles_hs
};

// Contrôles de cohérence avant d'écrire
const problems = [];
if (capteurs.length < 150) problems.push(`seulement ${capteurs.length} capteurs`);
if (temperatures.length < 100) problems.push(`seulement ${temperatures.length} températures`);
if (Object.keys(magasins).length < 15) problems.push(`seulement ${Object.keys(magasins).length} magasins`);
if (!Number.isFinite(maxTs)) problems.push('aucun horodatage de relevé');
if (problems.length) { console.error('Données incohérentes, data.json non modifié : ' + problems.join(', ')); process.exit(2); }

fs.writeFileSync(outFile, JSON.stringify(out, null, 1) + '\n');
const tot = Object.values(mesures_par_jour).flat().reduce((a, b) => a + b, 0);
console.log(`OK ${days[0]}..${days[days.length - 1]} : ${Object.keys(magasins).length} magasins, ${capteurs.length} capteurs, ${temperatures.length} températures, ` +
  `${Object.keys(hors_ligne).length} hors ligne, ${hors_seuil_par_jour.length} hors seuil, conformité ${tot ? (100 * (1 - hors_seuil_par_jour.length / tot)).toFixed(1) : '?'} %, ` +
  `passerelles HS : ${Object.keys(passerelles_hs).map((s) => magasins[s]).join(', ') || 'aucune'}`);
