// Vue « Aujourd'hui » : mini-cartes remplies avec /stats.json, suggestions masquables.
(() => {
  const panel = document.getElementById('panel-overview');
  if (!panel) return;
  const guildId = JSON.parse(document.getElementById('page-data').textContent).guildId;
  const $ = (id) => document.getElementById(id);
  const nf = new Intl.NumberFormat('fr-FR');
  const fmt = (n) => nf.format(Math.round(n || 0));
  const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sum = (arr, k) => arr.reduce((a, d) => a + (d[k] || 0), 0);

  // Suggestions : « Non merci » les masque (mémorisé dans ce navigateur)
  const key = `ellbot:dismissed:${guildId}`;
  let dismissed = [];
  try { dismissed = JSON.parse(localStorage.getItem(key) || '[]'); } catch { /* stockage indisponible */ }
  panel.querySelectorAll('[data-suggest]').forEach(el => {
    if (dismissed.includes(el.dataset.suggest)) el.hidden = true;
    el.querySelector('[data-dismiss]')?.addEventListener('click', () => {
      el.hidden = true;
      dismissed.push(el.dataset.suggest);
      try { localStorage.setItem(key, JSON.stringify(dismissed)); } catch { /* */ }
      const card = el.closest('.card');
      if (card && [...card.querySelectorAll('[data-suggest]')].every(s => s.hidden)) card.hidden = true;
    });
  });
  const sCard = panel.querySelector('[data-suggest]')?.closest('.card');
  if (sCard && [...sCard.querySelectorAll('[data-suggest]')].every(s => s.hidden)) sCard.hidden = true;

  function row(label, value) {
    return `<div class="task" style="cursor:default;padding:9px 0"><span class="t-name" style="font-size:14.5px;color:var(--muted)">${label}</span><span class="t-desc" style="max-width:60%;color:var(--text);font-size:14.5px">${value}</span></div>`;
  }

  async function load() {
    let data;
    try {
      const res = await fetch(`/dashboard/${guildId}/stats.json`, { credentials: 'same-origin' });
      if (!res.ok) throw new Error(res.status);
      data = await res.json();
    } catch { return; }

    const s = data.series || [];
    const week = s.slice(-7), prev = s.slice(-14, -7);
    const msgs = sum(week, 'messages'), before = sum(prev, 'messages');
    $('ov-msg').textContent = fmt(msgs);
    const tracked = s.filter(d => d.day >= (data.since || '9999')).length;
    if (before && tracked >= 14) {
      const p = Math.round(((msgs - before) / before) * 100);
      $('ov-msg-sub').innerHTML = `<span class="iris-text" style="font-weight:600">${p >= 0 ? '+' : '−'}${Math.abs(p)} % vs semaine précédente</span>`;
    } else $('ov-msg-sub').textContent = `${fmt(msgs / 7)} par jour en moyenne`;
    const max = Math.max(1, ...week.map(d => d.messages));
    $('ov-bars').innerHTML = week.map(d => `<i title="${esc(d.day)} · ${fmt(d.messages)}" style="height:${Math.max(12, (d.messages / max) * 100)}%"></i>`).join('');

    const joins = sum(week, 'joins'), leaves = sum(week, 'leaves'), net = joins - leaves;
    $('ov-members-sub').innerHTML = (joins || leaves)
      ? `<span class="iris-text" style="font-weight:600">${net >= 0 ? '+' : '−'}${fmt(Math.abs(net))} cette semaine</span> · ${fmt(joins)} arrivée${joins > 1 ? 's' : ''}`
      : 'Aucune arrivée cette semaine';
    // Courbe du nombre de membres sur 30 jours (jours sans relevé ignorés)
    const pts = s.slice(-30).filter(d => d.members);
    const spark = $('ov-spark');
    if (pts.length >= 2) {
      const lo = Math.min(...pts.map(d => d.members)), hi = Math.max(...pts.map(d => d.members)), span = Math.max(1, hi - lo);
      const xy = pts.map((d, i) => [6 + (i / (pts.length - 1)) * 156, 40 - ((d.members - lo) / span) * 32]);
      const [lx, ly] = xy[xy.length - 1];
      spark.innerHTML = `<defs><linearGradient id="spk" x1="0" x2="1"><stop offset="0" stop-color="#6d7cff"/><stop offset=".5" stop-color="#b6a1ff"/><stop offset="1" stop-color="#f6a96b"/></linearGradient></defs>
        <polyline points="${xy.map(p => p.join(',')).join(' ')}" fill="none" stroke="url(#spk)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
        <circle cx="${lx}" cy="${ly}" r="4" fill="#fff"/>`;
    }

    const today = s[s.length - 1] || {};
    $('ov-today').textContent = fmt(today.messages);
    const r = data.ranges?.[7] || {};
    const hours = Array.from({ length: 24 }, (_, h) => week.reduce((a, d) => a + (d.hours?.[h] || 0), 0));
    const ph = hours.indexOf(Math.max(...hours));
    $('ov-activity').innerHTML = [
      row('Heure de pointe', hours[ph] ? `${ph}h – ${ph + 1}h` : '—'),
      row('Salon le plus actif', r.channels?.[0] ? `#${esc(r.channels[0].name)}` : '—'),
      row('Membre le plus actif', r.users?.[0] ? esc(r.users[0].name) : '—'),
      row('Membres actifs', fmt(r.active)),
    ].join('');

    const y = (data.years || [])[0];
    if (y) {
      $('ov-year').innerHTML = `${fmt(y.messages)}<small>messages</small>`;
      const e = y.emojis?.[0];
      $('ov-year-sub').innerHTML = `${fmt(y.active)} membres actifs en ${y.year}${e && !e.img ? ` · emoji n°1 : ${esc(e.name)}` : ''}. Chacun peut voir son année avec <code>/wrapped</code>.`;
    }
  }

  let loaded = false;
  const onShow = () => { if (panel.classList.contains('active') && !loaded) { loaded = true; load(); } };
  new MutationObserver(onShow).observe(panel, { attributes: true, attributeFilter: ['class'] });
  onShow();
})();
