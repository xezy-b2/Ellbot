// Page « Statistiques » du dashboard : graphiques SVG faits main (aucune librairie externe).
(() => {
  const panel = document.getElementById('panel-stats');
  if (!panel) return;
  const guildId = JSON.parse(document.getElementById('page-data').textContent).guildId;
  const $ = (s, r = document) => r.querySelector(s);
  const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const nf = new Intl.NumberFormat('fr-FR');
  const fmt = (n) => nf.format(Math.round(n));
  const dayLabel = (d, long) => new Date(`${d}T12:00:00Z`).toLocaleDateString('fr-FR', long ? { weekday: 'long', day: 'numeric', month: 'long' } : { day: 'numeric', month: 'short' });
  const duration = (min) => (min >= 60 ? `${fmt(Math.floor(min / 60))} h ${String(min % 60).padStart(2, '0')}` : `${fmt(min)} min`);

  let data = null;
  let range = 30;
  let loading = false;

  // ─── Échelle « jolie » pour l'axe vertical ───
  function niceMax(v) {
    if (v <= 4) return 4;
    const p = 10 ** Math.floor(Math.log10(v));
    for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
    return 10 * p;
  }
  // Barre avec le haut arrondi (4 px), posée sur la ligne de base
  function barPath(x, yTop, w, yBase, down = false) {
    const h = Math.abs(yBase - yTop);
    if (h < 0.5) return '';
    const r = Math.min(4, w / 2, h);
    if (!down) return `M${x},${yBase}V${yTop + r}Q${x},${yTop} ${x + r},${yTop}H${x + w - r}Q${x + w},${yTop} ${x + w},${yTop + r}V${yBase}Z`;
    return `M${x},${yBase}V${yTop - r}Q${x},${yTop} ${x + r},${yTop}H${x + w - r}Q${x + w},${yTop} ${x + w},${yTop - r}V${yBase}Z`;
  }

  /**
   * Histogramme générique.
   * series : [{ key, color, sign: 1 | -1 }] — sign -1 dessine sous la ligne de base (départs)
   * tip(i) : HTML de l'info-bulle pour la colonne i
   */
  function barChart(el, labels, series, values, tip, { tickEvery } = {}) {
    const W = Math.max(el.clientWidth, 280);
    const H = el.classList.contains('chart-sm') ? 180 : 220;
    const padL = 36, padR = 8, padT = 10, padB = 24;
    const n = labels.length;
    const hasNeg = series.some(s => s.sign < 0);
    const maxUp = niceMax(Math.max(1, ...values.flatMap(v => series.filter(s => s.sign > 0).map(s => v[s.key]))));
    const maxDown = hasNeg ? niceMax(Math.max(1, ...values.map(v => Math.max(0, ...series.filter(s => s.sign < 0).map(s => v[s.key]))))) : 0;
    const plotH = H - padT - padB;
    const base = padT + plotH * (maxUp / (maxUp + maxDown));
    const scale = plotH / (maxUp + maxDown);
    const step = (W - padL - padR) / n;
    const gap = step > 8 ? 2 : step > 4 ? 1 : 0;
    const bw = Math.max(1, step - gap);

    let svg = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img">`;
    // grille légère + axe
    // graduations entières uniquement (pas de « 12,5 » arrondi en 13)
    const parts = (m) => (m % 4 === 0 ? [1, 0.75, 0.5, 0.25] : m % 2 === 0 ? [1, 0.5] : [1]).map(f => m * f);
    const ticks = hasNeg ? [...parts(maxUp), 0, ...parts(maxDown).map(t => -t)] : [...parts(maxUp), 0];
    for (const t of ticks) {
      const y = base - t * scale;
      svg += `<line x1="${padL}" x2="${W - padR}" y1="${y}" y2="${y}" class="${t === 0 ? 'axis' : 'grid'}"/>`;
      svg += `<text x="${padL - 6}" y="${y + 4}" text-anchor="end" class="tick">${fmt(Math.abs(t))}</text>`;
    }
    const every = tickEvery || Math.ceil(n / Math.max(2, Math.floor((W - padL) / 64)));
    values.forEach((v, i) => {
      const x = padL + i * step + gap / 2;
      for (const s of series) {
        const val = v[s.key] || 0;
        if (!val) continue;
        const y = base - s.sign * val * scale;
        svg += `<path d="${barPath(x, y, bw, base, s.sign < 0)}" fill="${s.color}"/>`;
      }
      if (i % every === 0) {
        svg += `<text x="${x + bw / 2}" y="${H - 6}" text-anchor="middle" class="tick">${esc(labels[i])}</text>`;
      }
      // zone de survol plus large que la barre
      svg += `<rect x="${padL + i * step}" y="${padT}" width="${step}" height="${plotH}" class="hit" data-i="${i}"/>`;
    });
    svg += '</svg><div class="viz-tip" hidden></div>';
    el.innerHTML = svg;

    const tipEl = el.querySelector('.viz-tip');
    el.querySelectorAll('.hit').forEach(r => {
      r.addEventListener('mouseenter', () => {
        const i = Number(r.dataset.i);
        el.querySelectorAll('.hit.on').forEach(h => h.classList.remove('on'));
        r.classList.add('on');
        tipEl.innerHTML = tip(i);
        tipEl.hidden = false;
        const x = padL + (i + 0.5) * step;
        tipEl.style.left = `${Math.min(Math.max(x, 80), W - 80)}px`;
      });
    });
    el.addEventListener('mouseleave', () => { tipEl.hidden = true; el.querySelectorAll('.hit.on').forEach(h => h.classList.remove('on')); });
  }

  function rankList(el, items, unit, valueFmt = fmt) {
    if (!items.length) { el.innerHTML = '<div class="empty">Pas encore de données sur cette période.</div>'; return; }
    const max = items[0].value || 1;
    el.innerHTML = items.map((it, i) => `
      <div class="rank-row">
        <span class="rank-pos">${i + 1}</span>
        <div class="rank-main">
          <div class="rank-line"><span class="rank-name">${it.img ? `<img class="rank-emoji" src="${esc(it.img)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}${esc(it.name)}</span><span class="rank-val">${valueFmt(it.value)}${unit}</span></div>
          <div class="rank-bar"><i style="width:${Math.max(2, (it.value / max) * 100)}%"></i></div>
        </div>
      </div>`).join('');
  }

  function kpi(label, value, sub) {
    return `<div class="stat"><span>${label}</span><strong>${value}</strong>${sub ? `<em>${sub}</em>` : ''}</div>`;
  }

  function render() {
    if (!data) return;
    const days = data.series.slice(-range);
    const prev = data.series.slice(-range * 2, -range);
    const sum = (arr, k) => arr.reduce((a, d) => a + (d[k] || 0), 0);
    const r = data.ranges[range];

    const msgs = sum(days, 'messages');
    const joins = sum(days, 'joins');
    const leaves = sum(days, 'leaves');
    const voice = sum(days, 'voice');
    const net = joins - leaves;
    // comparaison avec la période précédente, seulement si elle est complète
    let trend = '';
    const tracked = data.series.filter(d => d.day >= (data.since || '9999')).length;
    if (range <= 30 && tracked >= range * 2) {
      const before = sum(prev, 'messages');
      if (before) { const p = Math.round(((msgs - before) / before) * 100); trend = `${p >= 0 ? '▲' : '▼'} ${Math.abs(p)} % vs période précédente`; }
    }

    $('#stats-kpis').innerHTML = [
      kpi('Messages', fmt(msgs), trend || `${fmt(msgs / range)} par jour en moyenne`),
      kpi('Membres actifs', fmt(r.active), 'ont écrit au moins un message'),
      kpi('Arrivées / départs', `${fmt(joins)} / ${fmt(leaves)}`, `${net >= 0 ? '+' : '−'}${fmt(Math.abs(net))} membre${Math.abs(net) > 1 ? 's' : ''} · ${fmt(data.memberCount)} au total`),
      kpi('Temps en vocal', duration(voice), 'cumulé, salon AFK exclu'),
    ].join('');

    const labels = days.map(d => dayLabel(d.day));
    const best = days.reduce((a, d) => (d.messages > a.messages ? d : a), days[0]);
    $('#stats-msg-sub').textContent = best?.messages ? `Record : ${fmt(best.messages)} le ${dayLabel(best.day, true)}` : 'Aucun message sur la période';
    barChart($('#chart-messages'), labels, [{ key: 'messages', color: 'var(--viz-1)', sign: 1 }], days,
      i => `<b>${esc(dayLabel(days[i].day, true))}</b><br>${fmt(days[i].messages)} message${days[i].messages > 1 ? 's' : ''} · ${fmt(days[i].active)} membre${days[i].active > 1 ? 's' : ''} actif${days[i].active > 1 ? 's' : ''}`);

    $('#stats-mem-sub').textContent = `Arrivées au-dessus de la ligne, départs en dessous · solde ${net >= 0 ? '+' : '−'}${fmt(Math.abs(net))}`;
    barChart($('#chart-members'), labels, [{ key: 'joins', color: 'var(--viz-1)', sign: 1 }, { key: 'leaves', color: 'var(--viz-2)', sign: -1 }], days,
      i => `<b>${esc(dayLabel(days[i].day, true))}</b><br>${fmt(days[i].joins)} arrivée${days[i].joins > 1 ? 's' : ''} · ${fmt(days[i].leaves)} départ${days[i].leaves > 1 ? 's' : ''}${days[i].members ? `<br>${fmt(days[i].members)} membres` : ''}`);

    const hours = Array.from({ length: 24 }, (_, h) => ({ v: days.reduce((a, d) => a + (d.hours[h] || 0), 0) }));
    barChart($('#chart-hours'), hours.map((_, h) => `${h}h`), [{ key: 'v', color: 'var(--viz-1)', sign: 1 }], hours,
      h => `<b>${h}h – ${h + 1}h</b><br>${fmt(hours[h].v)} message${hours[h].v > 1 ? 's' : ''}`, { tickEvery: 3 });

    $('#stats-voice-sub').textContent = voice ? `${duration(voice)} au total sur la période` : 'Temps passé en salon vocal';
    rankList($('#rank-voice'), r.voiceUsers, '', duration);
    rankList($('#rank-users'), r.users, ' msg');
    rankList($('#rank-channels'), r.channels.map(c => ({ ...c, name: `#${c.name}` })), ' msg');

    $('#stats-table').innerHTML = `<div class="table-wrap"><table class="table"><thead><tr><th>Jour</th><th>Messages</th><th>Membres actifs</th><th>Arrivées</th><th>Départs</th><th>Vocal</th></tr></thead><tbody>${
      [...days].reverse().map(d => `<tr><td>${esc(dayLabel(d.day, true))}</td><td>${fmt(d.messages)}</td><td>${fmt(d.active)}</td><td>${fmt(d.joins)}</td><td>${fmt(d.leaves)}</td><td>${duration(d.voice)}</td></tr>`).join('')
    }</tbody></table></div>`;

    const at = data.allTime;
    if (at) {
      const firstTxt = at.first ? `depuis le ${new Date(at.first).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' })}` : 'depuis le début';
      $('#alltime-kpis').innerHTML = [
        kpi('Messages au total', fmt(at.total), firstTxt),
        kpi('Messages ce mois-ci', fmt(at.month), 'compteur du classement mensuel'),
        kpi('Membres ayant écrit', fmt(at.writers), 'au moins un message'),
        kpi('Moyenne par membre', fmt(at.writers ? at.total / at.writers : 0), 'messages'),
      ].join('');
      rankList($('#rank-alltime'), at.topTotal.map((u, i) => ({ ...u, i })), ' msg');
      rankList($('#rank-month'), at.topMonth, ' msg');
      const monthLabel = (m, long) => new Date(`${m}-15T12:00:00Z`).toLocaleDateString('fr-FR', long ? { month: 'long', year: 'numeric' } : { month: 'short' });
      const nw = at.newWriters.map(m => ({ v: m.count, month: m.month }));
      $('#alltime-new-sub').textContent = `Membres ayant envoyé leur premier message ce mois-là${at.olderWriters ? ` · ${fmt(at.olderWriters)} avant` : ''}`;
      barChart($('#chart-newwriters'), nw.map(m => monthLabel(m.month)), [{ key: 'v', color: 'var(--viz-1)', sign: 1 }], nw,
        i => `<b>${esc(monthLabel(nw[i].month, true))}</b><br>${fmt(nw[i].v)} nouveau${nw[i].v > 1 ? 'x' : ''} membre${nw[i].v > 1 ? 's' : ''} actif${nw[i].v > 1 ? 's' : ''}`, { tickEvery: 1 });
    }

    renderYear();

    const since = $('#stats-since');
    const startIdx = data.series.length - range;
    if (!data.since) { since.hidden = false; since.textContent = "📌 L'enregistrement vient de démarrer : les chiffres apparaîtront au fil des prochaines minutes."; }
    else if (data.since > data.series[startIdx].day) { since.hidden = false; since.textContent = `📌 Statistiques enregistrées depuis le ${dayLabel(data.since, true)} : les jours précédents sont vides.`; }
    else since.hidden = true;
  }

  // ─── Bilan par année ───
  let year = null;
  const WEEKDAYS = ['', 'le lundi', 'le mardi', 'le mercredi', 'le jeudi', 'le vendredi', 'le samedi', 'le dimanche'];
  const MONTHS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
  function renderYear() {
    const years = data.years || [];
    const picker = $('#year-picker');
    if (!years.length) { picker.innerHTML = ''; $('#year-empty').hidden = false; $('#year-content').hidden = true; return; }
    if (!years.some(y => y.year === year)) year = years[0].year;
    picker.innerHTML = years.map(y => `<label><input type="radio" name="stats_year" value="${y.year}" ${y.year === year ? 'checked' : ''}/><span>${y.year}</span></label>`).join('');
    picker.querySelectorAll('input').forEach(inp => inp.addEventListener('change', () => { year = Number(inp.value); renderYear(); }));
    $('#year-empty').hidden = true;
    $('#year-content').hidden = false;

    const y = years.find(v => v.year === year);
    const note = $('#year-note');
    if (y.firstDay && y.firstDay > '01-01') { note.hidden = false; note.textContent = `📌 Bilan ${y.year} enregistré à partir du ${dayLabel(`${y.year}-${y.firstDay}`, true)}.`; }
    else note.hidden = true;

    const net = y.joins - y.leaves;
    $('#year-kpis').innerHTML = [
      kpi('Messages', fmt(y.messages), `en ${y.year}`),
      kpi('Membres actifs', fmt(y.active), 'ont écrit au moins une fois'),
      kpi('Arrivées / départs', `${fmt(y.joins)} / ${fmt(y.leaves)}`, `solde ${net >= 0 ? '+' : '−'}${fmt(Math.abs(net))}`),
      kpi('Temps en vocal', duration(y.voice), 'cumulé'),
    ].join('');
    const e0 = y.emojis[0];
    $('#year-highlights').innerHTML = [
      kpi('Jour record', y.busiestDay ? esc(dayLabel(`${y.year}-${y.busiestDay[0]}`)) : '—', y.busiestDay ? `${fmt(y.busiestDay[1])} messages` : ''),
      kpi('Heure de pointe', y.peakHour ? `${y.peakHour[0]}h – ${Number(y.peakHour[0]) + 1}h` : '—', y.peakHour ? `${fmt(y.peakHour[1])} messages` : ''),
      kpi('Jour préféré', y.peakWeekday ? WEEKDAYS[y.peakWeekday[0]] : '—', y.peakWeekday ? `${fmt(y.peakWeekday[1])} messages` : ''),
      kpi('Emoji de l\'année', e0 ? (e0.img ? `<img class="kpi-emoji" src="${esc(e0.img)}" alt="${esc(e0.name)}" referrerpolicy="no-referrer">` : esc(e0.name)) : '—', e0 ? `${fmt(e0.value)} messages` : 'pas encore d\'emoji'),
    ].join('');

    const bestMonth = y.months.indexOf(Math.max(...y.months));
    $('#year-month-sub').textContent = y.messages ? `Mois record : ${new Date(Date.UTC(y.year, bestMonth, 15)).toLocaleDateString('fr-FR', { month: 'long' })} (${fmt(y.months[bestMonth])} messages)` : 'Aucun message pour le moment';
    const ms = y.months.map(v => ({ v }));
    barChart($('#chart-year-months'), MONTHS, [{ key: 'v', color: 'var(--viz-1)', sign: 1 }], ms,
      i => `<b>${new Date(Date.UTC(y.year, i, 15)).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' })}</b><br>${fmt(ms[i].v)} message${ms[i].v > 1 ? 's' : ''}`, { tickEvery: 1 });

    rankList($('#rank-year-users'), y.users, ' msg');
    rankList($('#rank-year-channels'), y.channels.map(c => ({ ...c, name: `#${c.name}` })), ' msg');
    rankList($('#rank-year-emojis'), y.emojis, '');
    rankList($('#rank-year-voice'), y.voiceUsers, '', duration);
  }

  async function load() {
    if (loading) return;
    loading = true;
    try {
      const res = await fetch(`/dashboard/${guildId}/stats.json`, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
      if (!res.ok) throw new Error(res.status);
      data = await res.json();
      $('#stats-loading').hidden = true;
      $('#stats-content').hidden = false;
      render();
    } catch (e) {
      $('#stats-loading').textContent = `Impossible de charger les statistiques (${e.message}). Recharge la page.`;
    } finally {
      loading = false;
    }
  }

  panel.querySelectorAll('input[name="stats_range"]').forEach(inp => inp.addEventListener('change', () => { range = Number(inp.value); render(); }));
  let resizeTimer;
  window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(() => panel.classList.contains('active') && render(), 150); });

  // Chargé à l'ouverture de l'onglet (puis rafraîchi à chaque retour sur l'onglet)
  const onShow = () => { if (panel.classList.contains('active')) load(); };
  new MutationObserver(onShow).observe(panel, { attributes: true, attributeFilter: ['class'] });
  onShow();
})();
