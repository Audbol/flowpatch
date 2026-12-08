// Grid routing view: TX channels across the top, RX channels down the side.
import { S, on, emit, deviceInfo, effectiveRoutes, rkey, applyRoutes, placedDeviceNames, isLocked, chShown, chLabel } from './state.js';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
let host, collapsed = { tx: new Set(), rx: new Set() }, onlyPlaced = false, filter = '';

export function initMatrix(el) {
  host = el;
  host.addEventListener('click', onClick);
  host.addEventListener('mouseover', onHover);
  host.addEventListener('input', (e) => { if (e.target.id === 'mx-filter') { filter = e.target.value; renderMatrix(true); } });
  host.addEventListener('change', (e) => { if (e.target.id === 'mx-placed') { onlyPlaced = e.target.checked; renderMatrix(); } });
  on('render', () => S.view === 'matrix' && renderMatrix());
}

function deviceList() {
  const names = new Set(S.net.devices.map((d) => d.name));
  placedDeviceNames().forEach((n) => names.add(n));
  let list = [...names].sort().map((n) => deviceInfo(n));
  if (onlyPlaced) { const p = placedDeviceNames(); list = list.filter((d) => p.has(d.name)); }
  return list;
}

export function renderMatrix(keepFocus) {
  if (!host) return;
  const routes = effectiveRoutes();
  const all = deviceList();
  const f = filter.trim().toLowerCase();
  const match = (d, c, side) => !f || d.name.toLowerCase().includes(f) || c.name.toLowerCase().includes(f) || chLabel(d.name, side, c.num).toLowerCase().includes(f);
  const txDevs = all.filter((d) => d.tx.length).map((d) => ({ d, chans: d.tx.filter((c) => match(d, c, 'tx')) })).filter((x) => x.chans.length);
  const rxDevs = all.filter((d) => d.rx.length).map((d) => ({ d, chans: d.rx.filter((c) => match(d, c, 'rx')) })).filter((x) => x.chans.length);

  // header rows
  let h1 = '<th class="corner" rowspan="2"><div class="mx-tools"><input id="mx-filter" placeholder="Filter channels…" value="' + esc(filter) + '"><label><input type="checkbox" id="mx-placed"' + (onlyPlaced ? ' checked' : '') + '> Only devices on canvas</label><div class="mx-axis"><span>Transmitters →</span><span>↓ Receivers</span></div></div></th>';
  let h2 = '';
  for (const { d, chans } of txDevs) {
    const c = collapsed.tx.has(d.name);
    h1 += `<th class="txdev ${d.online ? '' : 'off'}" colspan="${c ? 1 : chans.length}" data-act="tog-tx" data-dev="${esc(d.name)}"><span class="caret">${c ? '▸' : '▾'}</span> ${esc(d.name)}</th>`;
    if (c) h2 += `<th class="txch coll" data-act="tog-tx" data-dev="${esc(d.name)}"><span>${chans.length} ch</span></th>`;
    else chans.forEach((ch, i) => { h2 += `<th class="txch${i === 0 ? ' gstart' : ''}" data-tx="${esc(d.name)}" data-txc="${esc(ch.name)}" title="${esc(d.name)} · ${esc(ch.name)}"><span>${esc(chShown(d.name, 'tx', ch.num, ch.name))}</span></th>`; });
  }

  let body = '';
  for (const { d: rd, chans } of rxDevs) {
    const rc = collapsed.rx.has(rd.name);
    const span = 1 + txDevs.reduce((n, t) => n + (collapsed.tx.has(t.d.name) ? 1 : t.chans.length), 0);
    body += `<tr class="rxdev-row"><th class="rxdev ${rd.online ? '' : 'off'}" data-act="tog-rx" data-dev="${esc(rd.name)}"><span class="caret">${rc ? '▸' : '▾'}</span> ${esc(rd.name)}${isLocked(rd.name) ? ' <span title="Locked">🔒</span>' : ''} <small>${chans.length} rx</small></th><td class="rxdev-fill" colspan="${span - 1}"></td></tr>`;
    const rows = rc ? [] : chans;
    for (const ch of rows) {
      const r = routes.get(rkey(rd.name, ch.num));
      body += `<tr${isLocked(rd.name) ? ' class="locked"' : ''}><th class="rxch" title="${esc(rd.name)} · ${esc(ch.name)}"><span class="num">${ch.num}</span> ${esc(chShown(rd.name, 'rx', ch.num, ch.name))}${r && !txDevs.some((t) => t.d.name === r.txDevice) ? ` <em>◂ ${esc(r.txDevice)}</em>` : ''}</th>`;
      for (const { d: td, chans: tch } of txDevs) {
        if (collapsed.tx.has(td.name)) {
          const hitDev = r && r.txDevice === td.name;
          body += `<td class="cell coll${hitDev ? ' on st-' + r.state : ''}" data-act="tog-tx" data-dev="${esc(td.name)}">${hitDev ? '•' : ''}</td>`;
          continue;
        }
        tch.forEach((tc, i) => {
          const hitc = r && r.txDevice === td.name && r.txChannel === tc.name;
          const lk = S.design.wireLocks?.[rkey(rd.name, ch.num)];
          const lockHere = lk && lk.txDevice === td.name && lk.txChannel === tc.name;
          const lc = lockHere ? (hitc ? ' wlocked' : ' wlmiss') : '';
          const lt = lockHere ? ` title="${hitc ? 'Locked wire: unlock it on the canvas to change it' : 'Locked source, not connected now'}"` : '';
          body += `<td class="cell${i === 0 ? ' gstart' : ''}${hitc ? ' on st-' + r.state : ''}${lc}"${lt} data-act="x" data-rx="${esc(rd.name)}" data-rxn="${ch.num}" data-tx="${esc(td.name)}" data-txc="${esc(tc.name)}"></td>`;
        });
      }
      body += '</tr>';
    }
  }
  const empty = !txDevs.length && !rxDevs.length ? '<div class="mx-empty">No devices match.</div>' : '';
  const act = document.activeElement, focus = keepFocus && act?.id === 'mx-filter';
  const caret = focus ? [act.selectionStart, act.selectionEnd] : null;
  host.innerHTML = `<table class="matrix"><thead><tr>${h1}</tr><tr>${h2}</tr></thead><tbody>${body}</tbody></table>${empty}`;
  if (focus) { const el = host.querySelector('#mx-filter'); el.focus(); el.setSelectionRange(...caret); }
}

function onClick(e) {
  const t = e.target.closest('[data-act]');
  if (!t) return;
  const a = t.dataset.act;
  if (a === 'tog-tx' || a === 'tog-rx') {
    const set = collapsed[a === 'tog-tx' ? 'tx' : 'rx'];
    set.has(t.dataset.dev) ? set.delete(t.dataset.dev) : set.add(t.dataset.dev);
    renderMatrix(); return;
  }
  if (a === 'x') {
    const on = t.classList.contains('on');
    applyRoutes([{ rxDevice: t.dataset.rx, rxChannel: Number(t.dataset.rxn), txDevice: on ? null : t.dataset.tx, txChannel: on ? null : t.dataset.txc }]);
  }
}

function onHover(e) {
  const t = e.target.closest('td.cell[data-act="x"]');
  host.querySelectorAll('.hl').forEach((x) => x.classList.remove('hl'));
  if (!t) return;
  const tr = t.parentElement;
  tr.querySelector('th')?.classList.add('hl');
  const idx = [...tr.children].indexOf(t);
  // the matching column header lives in the second header row; offset by the row header cell
  const head = host.querySelectorAll('thead tr')[1]?.children[idx - 1];
  head && head.classList.add('hl');
  emit('status-hint', `${t.dataset.tx} · ${t.dataset.txc}  →  ${t.dataset.rx} · rx ${t.dataset.rxn}`);
}
