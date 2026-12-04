// Plain browser client. It only calls its own origin; the server owns all
// cluster fan-out, so there is no CORS and no node selection in the UI.
const $ = (id) => document.getElementById(id);
const NODES = ['hera', 'artemis', 'athena'];
const ROLE = { hera: 'central (full copy)', artemis: 'shard (even ids)', athena: 'shard (odd ids)' };

let clusterFlags = {};
let labResult = null;
let recResult = null;
const records = {
  limit: 25,
  offset: 0,
  total: 0,
  rows: [],
  editingId: null,
  editingLastModified: null,
};

// ---------------------------------------------------------------- utilities

async function api(path, options) {
  const res = await fetch(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

const postJson = (path, body) => api(path, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body || {}),
});

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmt(value) {
  return value === null || value === undefined || value === '' ? '-' : String(value);
}

function setMsg(id, text, isError = false) {
  const el = $(id);
  if (!el) return;
  el.textContent = text;
  el.className = `status ${isError ? 'error' : 'muted'}`;
}

function verdictClass(verdict) {
  if (verdict === 'CONSISTENT') return 'ok';
  if (verdict === 'INCONSISTENT') return 'bad';
  return 'pending';
}

function renderChecks(container, checks) {
  if (!checks || !checks.length) {
    container.innerHTML = '<span class="muted">No checks.</span>';
    return;
  }
  container.innerHTML = checks.map((item) => `
    <div class="check ${item.pass ? 'pass' : 'fail'}">
      <span class="check-mark">${item.pass ? 'PASS' : 'FAIL'}</span>
      <div>
        <div>${esc(item.name)}</div>
        <div class="muted small">${esc(item.detail)}</div>
      </div>
    </div>`).join('');
}

function renderNodeCards(container, snapshots) {
  const snap = snapshots || {};
  NODES.forEach((node) => {
    let card = container.querySelector(`.node-card[data-node="${node}"]`);
    if (!card) {
      card = document.createElement('article');
      card.className = 'node-card';
      card.dataset.node = node;
      card.innerHTML = `<h3>${node}</h3><div class="node-body muted">No data</div>`;
      container.appendChild(card);
    }
    const body = card.querySelector('.node-body');
    const entry = snap[node];
    if (!entry) {
      body.innerHTML = '<span class="muted">No data</span>';
      return;
    }
    const local = entry.local || {};
    const read = entry.read || {};
    const deleted = Number(local.is_deleted) === 1;
    body.innerHTML = `
      <div class="kv"><span>local status</span><b>${fmt(local.status)}</b></div>
      <div class="kv"><span>value</span><b class="${deleted ? 'danger' : ''}">${deleted ? 'deleted/tombstone' : fmt(local.value)}</b></div>
      <div class="kv"><span>last_modified</span><b>${fmt(local.last_modified)}</b></div>
      <div class="kv"><span>last_origin</span><b>${fmt(local.last_origin)}</b></div>
      <div class="kv"><span>is_deleted</span><b>${fmt(local.is_deleted)}</b></div>
      <div class="kv"><span>read served_by</span><b>${fmt(read.served_by)}</b></div>
      <div class="kv"><span>read value</span><b>${fmt(read.value)}</b></div>`;
  });
}

// --------------------------------------------------------------------- tabs

function showTab(name) {
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.tab === name);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `panel-${name}`);
  });
  if (name === 'cluster') loadCluster();
}

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => showTab(tab.dataset.tab));
});

// ------------------------------------------------------------------ records

function filtersFromForm() {
  return {
    q: $('f-q').value.trim(),
    vendor: $('f-vendor').value.trim(),
    min_amount: $('f-min').value.trim(),
    max_amount: $('f-max').value.trim(),
    from: $('f-from').value.trim(),
    to: $('f-to').value.trim(),
    include_deleted: $('f-deleted').checked ? '1' : '',
  };
}

async function loadRecords(resetOffset = false) {
  if (resetOffset) records.offset = 0;
  const params = new URLSearchParams();
  const filters = filtersFromForm();
  for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
  params.set('limit', records.limit);
  params.set('offset', records.offset);

  setMsg('records-msg', 'Searching all records...');
  try {
    const data = await api(`/api/trips?${params.toString()}`);
    records.total = Number(data.total) || 0;
    records.rows = data.rows || [];
    renderRecords();
    setMsg('records-msg', `${records.total} matching record(s).`);
  } catch (err) {
    setMsg('records-msg', `Search failed: ${err.message}`, true);
  }
}

function renderRecords() {
  const body = $('records-body');
  if (!records.rows.length) {
    body.innerHTML = '<tr><td colspan="10" class="muted">No records match these filters.</td></tr>';
  } else {
    body.innerHTML = records.rows.map((row) => {
      const deleted = Number(row.is_deleted) === 1;
      return `<tr>
        <td>${esc(row.trip_id)}</td>
        <td>${esc(row.vendor_name)}</td>
        <td>${esc(row.tpep_pickup_datetime)}</td>
        <td>${esc(row.tpep_dropoff_datetime)}</td>
        <td>${fmt(row.trip_distance)}</td>
        <td>${fmt(row.total_amount)}</td>
        <td>${fmt(row.last_modified)}</td>
        <td>${esc(row.last_origin)}</td>
        <td class="${deleted ? 'danger' : ''}">${deleted ? 'yes' : 'no'}</td>
        <td>
          <button class="tiny ghost" data-edit="${esc(row.trip_id)}">Edit</button>
          <button class="tiny danger" data-delete="${esc(row.trip_id)}">Delete</button>
        </td>
      </tr>`;
    }).join('');
  }

  const vendors = [...new Set(records.rows.map((row) => row.vendor_name).filter(Boolean))];
  $('vendor-list').innerHTML = vendors.map((vendor) => `<option value="${esc(vendor)}"></option>`).join('');

  const start = records.total === 0 ? 0 : records.offset + 1;
  const end = records.offset + records.rows.length;
  $('page-info').textContent = `${start}-${end} of ${records.total}`;
  $('page-prev').disabled = records.offset <= 0;
  $('page-next').disabled = records.offset + records.limit >= records.total;
}

function fillEditor(row) {
  records.editingId = row ? Number(row.trip_id) : null;
  records.editingLastModified = row && row.last_modified !== null && row.last_modified !== undefined
    ? Number(row.last_modified)
    : null;
  $('editor-title').textContent = row ? `Edit trip ${row.trip_id}` : 'New record';
  $('editor-save').textContent = row ? 'Save changes' : 'Insert record';
  $('r-id').value = row ? row.trip_id : '';
  $('r-id').disabled = Boolean(row);
  $('r-vendor').value = row ? row.vendor_name : '';
  $('r-pickup').value = row ? row.tpep_pickup_datetime : '';
  $('r-dropoff').value = row ? row.tpep_dropoff_datetime : '';
  $('r-distance').value = row ? row.trip_distance : '';
  $('r-amount').value = row ? row.total_amount : '';
  $('editor-msg').textContent = row ? `last_modified ${row.last_modified} from ${row.last_origin}` : '';
  if (row) $('editor').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function saveRecord(event) {
  event.preventDefault();
  const payload = {
    vendor_name: $('r-vendor').value.trim(),
    tpep_pickup_datetime: $('r-pickup').value.trim(),
    tpep_dropoff_datetime: $('r-dropoff').value.trim(),
    trip_distance: Number($('r-distance').value),
    total_amount: Number($('r-amount').value),
  };

  const rawId = $('r-id').value.trim();
  if (!Number.isFinite(payload.trip_distance) || !Number.isFinite(payload.total_amount)) {
    $('editor-msg').textContent = 'Distance and total amount must be numbers.';
    return;
  }

  try {
    let result;
    if (records.editingId !== null) {
      // Send the version this editor loaded. If another node changed the row
      // in the meantime, the server returns 409 instead of losing that update.
      if (records.editingLastModified !== null) {
        payload.expected_last_modified = records.editingLastModified;
      }
      result = await api(`/api/trips/${records.editingId}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } else {
      if (rawId) payload.trip_id = Number(rawId);
      result = await postJson('/api/trips', payload);
    }

    const row = result.row || {};
    const note = result.note_id ? `, queued to ${result.target} as note ${result.note_id}` : '';
    $('editor-msg').textContent = `Saved trip ${row.trip_id}${note}.`;
    fillEditor(null);
    $('record-form').reset();
    await loadRecords();
  } catch (err) {
    if (err.status === 409) {
      $('editor-msg').textContent =
        'Not saved: this record changed on another node. Reloading the latest version; please retry.';
      fillEditor(null);
      $('record-form').reset();
      await loadRecords();
    } else {
      $('editor-msg').textContent = `Save failed: ${err.message}`;
    }
  }
}

async function deleteRecord(id) {
  if (!window.confirm(`Delete trip ${id}? It is removed as a tombstone so the delete replicates.`)) return;

  const row = records.rows.find((item) => Number(item.trip_id) === Number(id));
  const version = row && row.last_modified !== null && row.last_modified !== undefined
    ? Number(row.last_modified)
    : null;
  const query = version === null ? '' : `?expected_last_modified=${version}`;

  try {
    const result = await api(`/api/trips/${id}${query}`, { method: 'DELETE' });
    const note = result.note_id ? `, queued to ${result.target} as note ${result.note_id}` : '';
    setMsg('records-msg', `Deleted trip ${id}${note}.`);
    await loadRecords();
  } catch (err) {
    if (err.status === 409) {
      setMsg('records-msg', `Delete conflict: trip ${id} changed on another node. Reloading.`, true);
      await loadRecords();
    } else {
      setMsg('records-msg', `Delete failed: ${err.message}`, true);
    }
  }
}

$('filter-form').addEventListener('submit', (event) => {
  event.preventDefault();
  loadRecords(true);
});

$('reset-filters').addEventListener('click', () => {
  $('filter-form').reset();
  loadRecords(true);
});

$('new-record').addEventListener('click', () => {
  fillEditor(null);
  $('record-form').reset();
  $('editor-msg').textContent = '';
  $('r-id').disabled = false;
});

$('editor-cancel').addEventListener('click', () => {
  $('record-form').reset();
  fillEditor(null);
  $('editor-msg').textContent = '';
});

$('record-form').addEventListener('submit', saveRecord);

$('records-body').addEventListener('click', (event) => {
  const edit = event.target.closest('[data-edit]');
  if (edit) {
    const row = records.rows.find((item) => Number(item.trip_id) === Number(edit.dataset.edit));
    if (row) fillEditor(row);
    return;
  }
  const remove = event.target.closest('[data-delete]');
  if (remove) deleteRecord(Number(remove.dataset.delete));
});

$('page-prev').addEventListener('click', () => {
  records.offset = Math.max(0, records.offset - records.limit);
  loadRecords();
});

$('page-next').addEventListener('click', () => {
  records.offset += records.limit;
  loadRecords();
});

// ------------------------------------------------------------------ reports

let reportCatalog = [];

async function loadReports() {
  try {
    const data = await api('/api/reports');
    reportCatalog = data.reports || [];
    $('report-select').innerHTML = reportCatalog
      .map((report) => `<option value="${esc(report.id)}">${esc(report.title)}</option>`)
      .join('');
    updateReportDescription();
    await runReport();
  } catch (err) {
    setMsg('reports-msg', `Could not load reports: ${err.message}`, true);
  }
}

function updateReportDescription() {
  const selected = reportCatalog.find((report) => report.id === $('report-select').value);
  $('report-description').textContent = selected ? selected.description : '';
}

async function runReport() {
  const id = $('report-select').value;
  if (!id) return;
  setMsg('reports-msg', 'Running report...');
  try {
    const data = await api(`/api/reports/${encodeURIComponent(id)}`);
    $('report-head').innerHTML = `<tr>${data.columns.map((column) => `<th>${esc(column.label)}</th>`).join('')}</tr>`;
    $('report-body').innerHTML = data.rows.length
      ? data.rows.map((row) => `<tr>${data.columns.map((column) => `<td>${fmt(row[column.key])}</td>`).join('')}</tr>`).join('')
      : `<tr><td colspan="${data.columns.length}" class="muted">No rows.</td></tr>`;
    setMsg('reports-msg', 'Report ready.');
  } catch (err) {
    setMsg('reports-msg', `Report failed: ${err.message}`, true);
  }
}

$('report-form').addEventListener('submit', (event) => {
  event.preventDefault();
  runReport();
});

$('report-select').addEventListener('change', updateReportDescription);

// ------------------------------------------------------------------ cluster

function renderClusterSummary(summary) {
  const verdict = summary.verdict || 'UNKNOWN';
  const banner = $('cluster-verdict');
  banner.textContent = verdict;
  banner.className = `verdict ${verdictClass(verdict)}`;
  $('cluster-generated').textContent = `as seen from ${summary.node} at ${summary.generated_at}`;

  const container = $('cluster-nodes');
  container.innerHTML = '';
  Object.entries(summary.nodes).forEach(([node, stats]) => {
    const card = document.createElement('article');
    card.className = 'node-card';
    card.dataset.node = node;
    const body = stats.reached
      ? `
        <div class="kv"><span>live rows</span><b>${fmt(stats.live_rows)}</b></div>
        <div class="kv"><span>deleted rows</span><b>${fmt(stats.deleted_rows)}</b></div>
        <div class="kv"><span>even ids</span><b>${fmt(stats.live_even)}</b></div>
        <div class="kv"><span>odd ids</span><b>${fmt(stats.live_odd)}</b></div>
        <div class="kv"><span>live total</span><b>${fmt(stats.live_total)}</b></div>`
      : `<div class="danger">unreachable: ${esc(stats.error || 'no route')}</div>`;
    card.innerHTML = `<h3>${node} <span class="muted small">${esc(ROLE[node] || '')}</span></h3><div>${body}</div>`;
    container.appendChild(card);
  });

  renderChecks($('cluster-checks'), summary.checks);
}

function renderClusterFlags(flags) {
  clusterFlags = flags.nodes || {};
  $('cluster-flags').innerHTML = NODES.map((node) => {
    const entry = clusterFlags[node] || {};
    if (!entry.reached) {
      return `<tr><td>${node}</td><td colspan="3" class="danger">unreachable: ${esc(entry.error || '')}</td></tr>`;
    }
    const inbound = Boolean(entry.block_inbound);
    const outbound = Boolean(entry.block_outbound);
    return `<tr>
      <td>${node}</td>
      <td class="${inbound ? 'danger' : 'ok-text'}">${inbound ? 'blocked' : 'open'}</td>
      <td class="${outbound ? 'danger' : 'ok-text'}">${outbound ? 'blocked' : 'open'}</td>
      <td>
        <button class="tiny ghost" data-flag="${node}" data-name="block_inbound" data-value="${!inbound}">${inbound ? 'Unblock' : 'Block'} inbound</button>
        <button class="tiny ghost" data-flag="${node}" data-name="block_outbound" data-value="${!outbound}">${outbound ? 'Unblock' : 'Block'} outbound</button>
      </td>
    </tr>`;
  }).join('');
}

function renderClusterOutbox(data) {
  $('pending-total').textContent = `(${data.pending_total} pending)`;
  $('cluster-outbox').innerHTML = NODES.map((node) => {
    const entry = data.nodes[node] || {};
    if (!entry.reached) {
      return `<div><h4>${node}</h4><p class="danger">unreachable: ${esc(entry.error || '')}</p></div>`;
    }
    const rows = entry.rows || [];
    const body = rows.length
      ? `<div class="table-wrap"><table>
          <thead><tr><th>Note</th><th>Op</th><th>Trip</th><th>Target</th><th>Status</th><th>Attempts</th></tr></thead>
          <tbody>${rows.map((row) => `<tr>
            <td>${esc(row.note_id)}</td>
            <td>${esc(row.operation)}</td>
            <td>${esc(row.trip_id)}</td>
            <td>${esc(row.target_node)}</td>
            <td class="${row.status === 'PENDING' ? 'bad-text' : 'ok-text'}">${esc(row.status)}</td>
            <td>${esc(row.attempts)}</td>
          </tr>`).join('')}</tbody>
        </table></div>`
      : '<p class="muted">No notes.</p>';
    return `<div><h4>${node} <span class="muted small">(${entry.pending} pending)</span></h4>${body}</div>`;
  }).join('');
}

async function loadCluster() {
  setMsg('cluster-msg', 'Loading cluster state...');
  try {
    const [summary, flags, outbox] = await Promise.all([
      api('/api/cluster/summary'),
      api('/api/cluster/flags'),
      api('/api/cluster/outbox?status=ALL&limit=8'),
    ]);
    renderClusterSummary(summary);
    renderClusterFlags(flags);
    renderClusterOutbox(outbox);
    setMsg('cluster-msg', 'Cluster state loaded.');
  } catch (err) {
    setMsg('cluster-msg', `Could not load cluster state: ${err.message}`, true);
  }
}

$('cluster-refresh').addEventListener('click', loadCluster);

$('cluster-flush').addEventListener('click', async () => {
  setMsg('cluster-msg', 'Flushing outboxes...');
  try {
    const result = await postJson('/api/cluster/flush', {});
    const delivered = Object.values(result.results || {})
      .reduce((sum, item) => sum + (Number(item.delivered) || 0), 0);
    setMsg('cluster-msg', `Flush complete: ${delivered} note(s) delivered.`);
    await loadCluster();
  } catch (err) {
    setMsg('cluster-msg', `Flush failed: ${err.message}`, true);
  }
});

$('cluster-flags').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-flag]');
  if (!button) return;
  const node = button.dataset.flag;
  const name = button.dataset.name;
  const value = button.dataset.value === 'true';
  try {
    await postJson('/api/cluster/flags', { node, [name]: value });
    await loadCluster();
  } catch (err) {
    setMsg('cluster-msg', `Could not update ${node}: ${err.message}`, true);
  }
});

// ---------------------------------------------------------------------- lab

async function loadLab() {
  try {
    const data = await api('/api/demo/cases');
    const container = $('case-list');
    if (!data.available || !(data.cases || []).length) {
      container.innerHTML = '<p class="muted">No scenarios installed on this node yet. The lab will list them once <code>src/demo/cases.js</code> is deployed.</p>';
      return;
    }

    container.innerHTML = data.cases.map((entry) => `
      <article class="case-card">
        <h3>Case ${entry.case}${entry.title ? ` - ${esc(entry.title)}` : ''}</h3>
        <p>${esc(entry.description)}</p>
        <div class="case-actions">
          ${entry.variants.map((variant) => `
            <button data-case="${entry.case}" data-variant="${esc(variant.id)}" data-id="${entry.default_id}">${esc(variant.label)}</button>
          `).join('')}
        </div>
      </article>`).join('');

    container.querySelectorAll('button[data-case]').forEach((button) => {
      button.addEventListener('click', () => runLab(button));
    });

    const first = data.cases[0];
    if (first && !$('lab-id').value) $('lab-id').value = first.default_id;
  } catch (err) {
    $('case-list').innerHTML = `<p class="muted">Could not load the case catalog: ${esc(err.message)}</p>`;
  }

  try {
    const { result } = await api('/api/demo/last');
    if (result) renderLab(result);
  } catch (_) { /* no previous run */ }
}

async function runLab(button) {
  const caseNo = Number(button.dataset.case);
  const variant = button.dataset.variant;
  const id = Number($('lab-id').value || button.dataset.id);

  if (!Number.isInteger(id) || id < 9200 || id > 9299) {
    setMsg('lab-status', 'Demo trip id must be between 9200 and 9299.', true);
    return;
  }

  document.querySelectorAll('#case-list button[data-case]').forEach((item) => { item.disabled = true; });
  setMsg('lab-status', `Running case ${caseNo} (${variant})...`);
  try {
    const result = await postJson('/api/demo/run', { case: caseNo, variant, id });
    renderLab(result);
    setMsg('lab-status', `Finished ${result.run_id} - ${result.consistency.verdict}`);
  } catch (err) {
    setMsg('lab-status', err.status === 501 ? err.message : `Run failed: ${err.message}`, true);
  } finally {
    document.querySelectorAll('#case-list button[data-case]').forEach((item) => { item.disabled = false; });
  }
}

function renderLab(result) {
  labResult = result;
  $('lab-download').disabled = !result;

  const verdict = result.consistency?.verdict || 'NO RUN';
  const banner = $('lab-verdict');
  banner.textContent = verdict;
  banner.className = `verdict ${verdictClass(verdict)}`;

  $('lab-meta').textContent =
    `run=${fmt(result.run_id)} | case=${fmt(result.case)} ${fmt(result.variant)} | item=${fmt(result.item)} | ` +
    `duration=${fmt(result.duration_ms)} ms | convergence=${fmt(result.convergence_ms)} ms | node=${fmt(result.node)}`;

  renderNodeCards($('lab-nodes'), result.snapshots?.after || result.snapshots?.before || {});

  const transactions = result.transactions || [];
  $('lab-tx').innerHTML = transactions.length
    ? transactions.map((tx) => {
      const value = tx.op === 'read' ? tx.value : tx.after;
      const note = tx.note_id ? `${fmt(tx.target)}#${tx.note_id}` : fmt(tx.error);
      const ok = tx.status >= 200 && tx.status < 300;
      return `<tr>
        <td>${fmt(tx.tx)}</td>
        <td>${fmt(tx.node)}</td>
        <td>${fmt(tx.op)}</td>
        <td class="${ok ? 'ok-text' : 'bad-text'}">${fmt(tx.status)}</td>
        <td>${fmt(tx.served_by || tx.handled_by || tx.forwarded_from)}</td>
        <td>${fmt(tx.before)}</td>
        <td>${fmt(value)}</td>
        <td>${fmt(tx.last_modified)}</td>
        <td>${fmt(tx.last_origin)}</td>
        <td>${fmt(tx.started_ms)}</td>
        <td>${fmt(tx.ended_ms)}</td>
        <td>${note}</td>
      </tr>`;
    }).join('')
    : '<tr><td colspan="12" class="muted">No transactions recorded.</td></tr>';

  renderChecks($('lab-checks'), result.consistency?.checks || []);

  const notes = result.notes || [];
  $('lab-notes').innerHTML = notes.length
    ? notes.map((note) => `<li>${esc(note)}</li>`).join('')
    : '<li class="muted">No notes.</li>';

  $('lab-snapshots').textContent = JSON.stringify(result.snapshots || {}, null, 2);
  $('lab-replication').textContent = JSON.stringify({
    expected_winner: result.expected_winner,
    during_disagreed: result.during_disagreed,
    outbox: result.replication,
  }, null, 2);
}

$('lab-download').addEventListener('click', () => {
  if (!labResult) return;
  const blob = new Blob([JSON.stringify(labResult, null, 2)], { type: 'application/json' });
  const anchor = document.createElement('a');
  anchor.href = URL.createObjectURL(blob);
  anchor.download = `${labResult.run_id || 'demo-result'}.json`;
  anchor.click();
  URL.revokeObjectURL(anchor.href);
});

// ----------------------------------------------------------------- recovery

const manualRecoveryNode = () => $('rec-manual-node').value;

$('rec-block-inbound').addEventListener('click', async () => {
  const node = manualRecoveryNode();
  setMsg('rec-manual-status', `Blocking inbound replication on ${node}...`);
  try {
    const result = await postJson('/api/cluster/flags', { node, block_inbound: true });
    $('rec-manual-proof').textContent = JSON.stringify(result, null, 2);
    setMsg('rec-manual-status', `Inbound replication is blocked on ${node}. Perform a transaction through another node now.`);
  } catch (err) {
    setMsg('rec-manual-status', `Could not block ${node}: ${err.message}`, true);
  }
});

$('rec-restore-replay').addEventListener('click', async () => {
  const node = manualRecoveryNode();
  const tripId = Number($('rec-manual-trip').value);
  if (!Number.isSafeInteger(tripId)) {
    setMsg('rec-manual-status', 'Enter a valid trip ID to verify.', true);
    return;
  }
  setMsg('rec-manual-status', `Restoring inbound traffic on ${node}...`);
  try {
    await postJson('/api/cluster/flags', { node, block_inbound: false });
    setMsg('rec-manual-status', `Inbound restored. Flushing pending replication and checking trip ${tripId} on ${node}...`);
    const flush = await postJson('/api/cluster/flush', {});
    let proof = null;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      proof = await api(`/api/cluster/local-trip?node=${encodeURIComponent(node)}&trip_id=${tripId}`);
      if (proof.row) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    $('rec-manual-proof').textContent = JSON.stringify({ flush: flush.results, recovered_node_check: proof }, null, 2);
    if (proof.row) setMsg('rec-manual-status', `Trip ${tripId} is present on ${node}. Compare its value with the transaction you made.`);
    else setMsg('rec-manual-status', `Inbound restored, but trip ${tripId} was not found locally on ${node}. Check the selected trip ID and outbox.`, true);
  } catch (err) {
    setMsg('rec-manual-status', `Recovery check failed: ${err.message}`, true);
  }
});

async function loadRecovery() {
  try {
    const data = await api('/api/recovery/cases');
    const container = $('rec-case-list');
    if (!data.available || !(data.cases || []).length) {
      container.innerHTML = '<p class="muted">No recovery scenarios installed on this node yet.</p>';
      return;
    }

    container.innerHTML = data.cases.map((entry) => `
      <article class="case-card">
        <h3>Case ${entry.case}${entry.title ? ` - ${esc(entry.title)}` : ''}</h3>
        <p>${esc(entry.description)}</p>
        <div class="case-actions">
          ${entry.variants.map((variant) => `
            <button data-case="${entry.case}" data-variant="${esc(variant.id)}" data-id="${entry.default_id}">${esc(variant.label)}</button>
          `).join('')}
        </div>
      </article>`).join('');

    container.querySelectorAll('button[data-case]').forEach((button) => {
      button.addEventListener('click', () => runRecovery(button));
    });

    const first = data.cases[0];
    if (first && !$('rec-id').value) $('rec-id').value = first.default_id;
  } catch (err) {
    $('rec-case-list').innerHTML = `<p class="muted">Could not load recovery catalog: ${esc(err.message)}</p>`;
  }

  try {
    const { result } = await api('/api/recovery/last');
    if (result) renderRecovery(result);
  } catch (_) { /* no previous run */ }
}

async function runRecovery(button) {
  const caseNo = Number(button.dataset.case);
  const variant = button.dataset.variant;
  const id = Number($('rec-id').value || button.dataset.id);

  if (!Number.isInteger(id) || id < 9200 || id > 9299) {
    setMsg('rec-status', 'Trip id must be between 9200 and 9299.', true);
    return;
  }

  document.querySelectorAll('#rec-case-list button[data-case]').forEach((item) => { item.disabled = true; });
  setMsg('rec-status', `Running recovery case ${caseNo} (${variant})...`);
  try {
    const result = await postJson('/api/recovery/run', { case: caseNo, variant, id });
    renderRecovery(result);
    setMsg('rec-status', `Finished ${result.run_id} - ${result.consistency.verdict}`);
  } catch (err) {
    setMsg('rec-status', err.status === 501 ? err.message : `Run failed: ${err.message}`, true);
  } finally {
    document.querySelectorAll('#rec-case-list button[data-case]').forEach((item) => { item.disabled = false; });
  }
}

function renderRecovery(result) {
  recResult = result;
  $('rec-download').disabled = !result;

  const verdict = result.consistency?.verdict || 'NO RUN';
  const banner = $('rec-verdict');
  banner.textContent = verdict;
  banner.className = `verdict ${verdictClass(verdict)}`;

  $('rec-meta').textContent =
    `run=${fmt(result.run_id)} | case=${fmt(result.case)} ${fmt(result.variant)} | item=${fmt(result.item)} | ` +
    `duration=${fmt(result.duration_ms)} ms | convergence=${fmt(result.convergence_ms)} ms | node=${fmt(result.node)}`;

  renderNodeCards($('rec-nodes'), result.snapshots?.after || result.snapshots?.before || {});

  const transactions = result.transactions || [];
  $('rec-tx').innerHTML = transactions.length
    ? transactions.map((tx) => {
      const value = tx.op === 'read' ? tx.value : tx.after;
      const note = tx.note_id ? `${fmt(tx.target)}#${tx.note_id}` : fmt(tx.error);
      const ok = tx.status >= 200 && tx.status < 300;
      return `<tr>
        <td>${fmt(tx.tx)}</td>
        <td>${fmt(tx.node)}</td>
        <td>${fmt(tx.op)}</td>
        <td class="${ok ? 'ok-text' : 'bad-text'}">${fmt(tx.status)}</td>
        <td>${fmt(tx.served_by || tx.handled_by || tx.forwarded_from)}</td>
        <td>${fmt(tx.before)}</td>
        <td>${fmt(value)}</td>
        <td>${fmt(tx.last_modified)}</td>
        <td>${fmt(tx.last_origin)}</td>
        <td>${fmt(tx.started_ms)}</td>
        <td>${fmt(tx.ended_ms)}</td>
        <td>${note}</td>
      </tr>`;
    }).join('')
    : '<tr><td colspan="12" class="muted">No transactions recorded.</td></tr>';

  renderChecks($('rec-checks'), result.consistency?.checks || []);

  const notes = result.notes || [];
  $('rec-notes').innerHTML = notes.length
    ? notes.map((note) => `<li>${esc(note)}</li>`).join('')
    : '<li class="muted">No notes.</li>';

  $('rec-snapshots').textContent = JSON.stringify(result.snapshots || {}, null, 2);
  $('rec-replication').textContent = JSON.stringify({
    expected_winner: result.expected_winner,
    during_disagreed: result.during_disagreed,
    outbox: result.replication,
  }, null, 2);
}

$('rec-download').addEventListener('click', () => {
  if (!recResult) return;
  const blob = new Blob([JSON.stringify(recResult, null, 2)], { type: 'application/json' });
  const anchor = document.createElement('a');
  anchor.href = URL.createObjectURL(blob);
  anchor.download = `${recResult.run_id || 'recovery-result'}.json`;
  anchor.click();
  URL.revokeObjectURL(anchor.href);
});

// --------------------------------------------------------------------- boot

function tickClock() {
  const clock = $('clock');
  if (clock) clock.textContent = new Date().toLocaleString();
}

(async function boot() {
  tickClock();
  setInterval(tickClock, 1000);

  const nodePill = $('node-pill');
  try {
    const health = await api('/api/health');
    if (nodePill) nodePill.textContent = `node: ${health.node || 'unknown'}`;
  } catch {
    if (nodePill) nodePill.textContent = 'node: unavailable';
  }

  await Promise.all([loadRecords(), loadReports(), loadLab(), loadRecovery()]);
})();
