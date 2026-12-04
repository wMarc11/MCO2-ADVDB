// Plain browser client. It only calls its own origin; the server owns all
// cluster fan-out, so there is no CORS and no node selection in the UI.
const $ = (id) => document.getElementById(id);
const NODES = ['hera', 'artemis', 'athena'];

let labCatalog = [];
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

function nodeLabel(node) {
  const name = String(node || 'hera');
  return name.charAt(0).toUpperCase() + name.slice(1);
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

// --------------------------------------------------------------------- tabs

function showTab(name) {
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.tab === name);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `panel-${name}`);
  });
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
        <td>${esc(formatTimestamp(row.last_modified))}</td>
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
  $('editor-msg').textContent = row
    ? `Last modified ${formatTimestamp(row.last_modified)} by ${row.last_origin}.`
    : '';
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
    const fallbackNode = result.handled_by || 'hera';
    const fallbackCaveat = fallbackNode === 'hera' ? ` (Hera's copy may be behind)` : '';
    const fallbackNote = result.fallback_from
      ? ` through ${nodeLabel(fallbackNode)} because ${nodeLabel(result.fallback_from)} was unavailable${fallbackCaveat}`
      : '';
    const note = result.note_id ? `, queued to ${result.target} as note ${result.note_id}` : '';
    $('editor-msg').textContent = `Saved trip ${row.trip_id}${fallbackNote}${note}.`;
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
    const fallbackNode = result.handled_by || 'hera';
    const fallbackCaveat = fallbackNode === 'hera' ? ` (Hera's copy may be behind)` : '';
    const fallbackNote = result.fallback_from
      ? ` through ${nodeLabel(fallbackNode)} because ${nodeLabel(result.fallback_from)} was unavailable${fallbackCaveat}`
      : '';
    const note = result.note_id ? `, queued to ${result.target} as note ${result.note_id}` : '';
    setMsg('records-msg', `Deleted trip ${id}${fallbackNote}${note}.`);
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
    const sourceNote = data.fallback_from
      ? ` Hera is unavailable; report calculated from ${nodeLabel(data.served_by)} data.`
      : '';
    setMsg('reports-msg', `Report ready.${sourceNote}`);
  } catch (err) {
    setMsg('reports-msg', `Report failed: ${err.message}`, true);
  }
}

$('report-form').addEventListener('submit', (event) => {
  event.preventDefault();
  runReport();
});

$('report-select').addEventListener('change', updateReportDescription);

// ---------------------------------------------------------------------- lab

async function loadLab() {
  try {
    const data = await api('/api/demo/cases');
    labCatalog = data.cases || [];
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
            <button data-case="${entry.case}" data-variant="${esc(variant.id)}" data-id="${entry.default_id}" aria-pressed="false">${esc(variant.label)}</button>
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
  const isolation = $('lab-isolation').value;

  if (!Number.isSafeInteger(id) || id < 1 || id > 4294967295) {
    setMsg('lab-status', 'Enter a positive whole-number Trip ID up to 4294967295.', true);
    $('lab-id').focus();
    return;
  }

  const runButtons = document.querySelectorAll('#case-list button[data-case]');
  runButtons.forEach((item) => { item.disabled = true; });
  $('lab-id').disabled = true;
  $('lab-isolation').disabled = true;
  setMsg('lab-status', `Running ${caseLabel(caseNo, variant)} on trip ${id} with ${isolation}...`);
  try {
    const result = await postJson('/api/demo/run', { case: caseNo, variant, id, isolation });
    renderLab(result);
    $('lab-status').textContent = '';
  } catch (err) {
    setMsg('lab-status', labRunErrorMessage(err), true);
  } finally {
    runButtons.forEach((item) => { item.disabled = false; });
    $('lab-id').disabled = false;
    $('lab-isolation').disabled = false;
  }
}

function caseLabel(caseNo, variant) {
  const entry = labCatalog.find((item) => Number(item.case) === Number(caseNo));
  if (!entry) return `Case ${caseNo}`;

  const variants = entry.variants || [];
  const chosen = variants.find((item) => item.id === variant);
  if (chosen && chosen.label && !/^run case/i.test(chosen.label)) {
    return `Case ${caseNo}: ${chosen.label}`;
  }

  return `Case ${caseNo}: ${entry.title || `Case ${caseNo}`}`;
}

function labRunErrorMessage(err) {
  let message = 'Unknown error';
  if (err && err.message) message = String(err.message);

  const status = err ? err.status : null;
  if (status === 504 || /timed? ?out|timeout/i.test(message)) {
    return `The concurrency run timed out. ${message}`;
  }
  if (status === 503 || /unreachable|ECONNREFUSED|no route|fetch failed/i.test(message)) {
    return `A cluster node was unreachable, so the run could not finish. ${message}`;
  }
  if (status === 409) return `Another concurrency run is already active. ${message}`;
  if (status === 501) return message;
  return `The concurrency run failed. ${message}`;
}

function renderLab(result) {
  const summary = summarizeLabResult(result);

  $('lab-case-label').textContent = caseLabel(result.case, result.variant);
  $('lab-reason').textContent = summary.reason;
  if (result.isolation) $('lab-isolation').value = result.isolation;

  renderLabNodeResults(result);
  renderLabPhases(result);
  highlightLabResultButton(result);
}

function ownerForTrip(id) {
  return Math.abs(Number(id)) % 2 === 0 ? 'artemis' : 'athena';
}

function sameRowValue(left, right) {
  const leftMissing = left === null || left === undefined;
  const rightMissing = right === null || right === undefined;
  if (leftMissing || rightMissing) return leftMissing && rightMissing;

  const leftNumber = Number(left);
  const rightNumber = Number(right);
  const bothNumbers = Number.isFinite(leftNumber) && Number.isFinite(rightNumber);
  if (bothNumbers) return leftNumber === rightNumber;

  return String(left) === String(right);
}

function summarizeLabResult(result) {
  // Check that every node expected to store the trip has a local copy.
  const id = Number(result.item);
  const owner = ownerForTrip(id);
  const expectedHolders = ['hera', owner];
  const snapshots = result.snapshots || {};
  const after = snapshots.after || {};
  const missing = [];
  const unavailable = [];
  const mismatches = [];

  if (!snapshots.after) unavailable.push('The final node snapshots are missing.');
  for (const node of expectedHolders) {
    const snapshot = after[node];
    const local = snapshot ? snapshot.local : null;
    if (!local) {
      unavailable.push(`Could not confirm the local row on ${node}.`);
    } else if (Number(local.status) === 404) {
      missing.push(`${node} should store trip ${id}, but its local row is missing.`);
    } else if (Number(local.status) !== 200) {
      unavailable.push(`${node} local status was ${local.status}.`);
    }
  }

  // A 404 is normal on a shard that does not own this trip.
  const holderRows = [];
  for (const node of expectedHolders) {
    const snapshot = after[node];
    const local = snapshot ? snapshot.local : null;
    if (local && Number(local.status) === 200) holderRows.push({ node, local });
  }
  if (holderRows.length === expectedHolders.length) {
    const baseline = holderRows[0].local;
    for (const entry of holderRows.slice(1)) {
      for (const key of ['value', 'last_modified', 'last_origin', 'is_deleted']) {
        if (!sameRowValue(baseline[key], entry.local[key])) {
          let fieldName = key;
          if (key === 'value') fieldName = 'total_amount';
          mismatches.push(`${entry.node} and ${holderRows[0].node} disagree on ${fieldName}.`);
        }
      }
    }
  }

  for (const node of NODES) {
    const snapshot = after[node];
    if (!snapshot) continue;
    const local = snapshot.local || {};
    const read = snapshot.read || {};
    const shouldStore = node === 'hera' || node === owner;
    if (!shouldStore && Number(local.status) === 200) {
      mismatches.push(`${node} has a local copy, but this trip belongs on ${owner}.`);
    }
    if (shouldStore && Number(local.status) === 200) {
      if (Number(read.status) === 200) {
        for (const [localKey, readKey, label] of [
          ['value', 'value', 'total_amount'],
          ['last_modified', 'last_modified', 'last_modified'],
          ['last_origin', 'last_origin', 'last_origin'],
          ['is_deleted', 'is_deleted', 'is_deleted'],
        ]) {
          if (!sameRowValue(local[localKey], read[readKey])) mismatches.push(`${node}'s local row and read result disagree on ${label}.`);
        }
      } else if (!(Number(local.is_deleted) === 1 && Number(read.status) === 404)) {
        if (Number(read.status) >= 500 || Number(read.status) === 0) unavailable.push(`${node}'s read could not be completed.`);
        else mismatches.push(`${node} has a local row, but its read did not return the row.`);
      }
    }
  }

  const consistency = result.consistency || {};
  const checks = consistency.checks || [];
  const failedCheck = checks.find((item) => !item.pass);
  let verdict;
  if (consistency.verdict === 'INCONSISTENT' || missing.length || mismatches.length) {
    verdict = 'INCONSISTENT';
  } else if (consistency.verdict === 'UNKNOWN' || unavailable.length) {
    verdict = 'UNKNOWN';
  } else {
    verdict = consistency.verdict || 'UNKNOWN';
  }

  let reason;
  if (missing.length) reason = missing[0];
  else if (mismatches.length) reason = mismatches[0];
  else if (unavailable.length) reason = unavailable[0];
  else if (verdict === 'INCONSISTENT' && failedCheck) {
    reason = `${failedCheck.name} failed: ${failedCheck.detail}`;
  } else if (verdict === 'CONSISTENT') {
    reason = `All nodes holding trip ${id} have the same total_amount and last_modified.`;
  } else if (failedCheck) {
    reason = `${failedCheck.name}: ${failedCheck.detail}`;
  } else {
    reason = 'The lab could not confirm that all required copies agree.';
  }

  return { verdict, reason, owner, expected_holders: expectedHolders, missing, unavailable, mismatches };
}

function formatTimestamp(value) {
  if (value === null || value === undefined || value === '') return '-';
  const time = Number(value);
  if (!Number.isFinite(time)) return fmt(value);
  if (time === 0) return 'Not modified';
  const date = new Date(time);
  if (Number.isNaN(date.getTime())) return fmt(value);
  return date.toLocaleString();
}

function localRowSummary(local) {
  if (!local || Number(local.status) !== 200) {
    return 'No local value was available.';
  }
  if (Number(local.is_deleted) === 1) return `total_amount: ${fmt(local.value)} (marked deleted).`;
  return `total_amount: ${fmt(local.value)}.`;
}

function renderLabPhases(result) {
  const owner = ownerForTrip(result.item);
  const snapshots = result.snapshots || {};
  const before = localRowForNode(snapshots.before, owner) || localRowForNode(snapshots.before, 'hera');
  const during = localRowForNode(snapshots.during, owner) || localRowForNode(snapshots.during, 'hera');
  const after = localRowForNode(snapshots.after, owner) || localRowForNode(snapshots.after, 'hera');
  const ownerName = owner.charAt(0).toUpperCase() + owner.slice(1);
  $('lab-phase-before').textContent = `Before any test actions, ${ownerName} stores ${localRowSummary(before)}`;

  const events = visibleLabTransactions(result);
  const labels = transactionLabels(events);
  const eventLines = events.map((tx) => transactionSummary(tx, labels.get(tx)));

  let eventText = 'No transactions were recorded.';
  if (eventLines.length > 0) eventText = eventLines.join('\n');
  let transactionHeading = 'Transactions, in run order:';
  if (result.variant === 'update-delete') {
    transactionHeading = 'T1 finishes before T2 submits its delete:';
  }
  $('lab-phase-during').textContent = `At the mid-test snapshot, ${ownerName} stores ${localRowSummary(during)}\n\n${transactionHeading}\n${eventText}`;

  const holderNames = owner === 'artemis' ? 'Hera and Artemis' : 'Hera and Athena';
  $('lab-phase-after').textContent = `Once the test finishes, ${ownerName} stores ${localRowSummary(after)}\n\nExpected copies: ${holderNames}.`;
}

function localRowForNode(snapshot, node) {
  if (!snapshot || !snapshot[node]) return null;
  return snapshot[node].local || null;
}

function visibleLabTransactions(result) {
  const transactions = result.transactions || [];
  if (Number(result.case) !== 3 || result.variant !== 'update-delete') return transactions;
  return transactions.filter((tx) => tx.op !== 'read');
}

function transactionLabels(transactions) {
  const labels = new Map();
  transactions.forEach((tx, index) => labels.set(tx, `T${index + 1}`));
  return labels;
}

function transactionSummary(tx, label) {
  if (tx.op === 'read') {
    const reader = tx.node.charAt(0).toUpperCase() + tx.node.slice(1);
    if (tx.status === 200) return `${label}: ${reader} read returned total_amount ${fmt(tx.value)}.`;
    return `${label}: ${reader} could not read the row.`;
  }

  if (tx.op === 'delete') {
    if (tx.status === 200) {
      return `${label}: deleted the row after reading total_amount ${fmt(tx.before)}; it is now a tombstone.`;
    }
    if (tx.status === 409) return `${label}: delete rejected because its version was stale.`;
    return `${label}: delete could not be completed.`;
  }

  if (tx.operation_kind === 'increment') {
    let action = 'added';
    let note = '';
    if (tx.status === 409) {
      action = 'attempted to add';
      note = ' (rejected: version conflict)';
    } else {
      action = 'added';
    }
    const amount = tx.requested_value ?? tx.after;
    return `${label}: ${action} ${fmt(tx.requested_change)}; total_amount ${fmt(amount)}${note}.`;
  }

  const amount = tx.requested_value ?? tx.after;
  if (tx.status === 200) return `${label}: updated total_amount to ${fmt(amount)}.`;
  if (tx.status === 409) return `${label}: update rejected because its version was stale.`;
  return `${label}: update could not be completed.`;
}

function highlightLabResultButton(result) {
  const buttons = document.querySelectorAll('#case-list button[data-case]');
  buttons.forEach((button) => {
    const selected = Number(button.dataset.case) === Number(result.case) && button.dataset.variant === result.variant;
    button.classList.toggle('result-selected', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
}

function renderLabNodeResults(result) {
  const shownTransactions = visibleLabTransactions(result);
  const transactionNames = transactionLabels(shownTransactions);
  const resultSnapshots = result.snapshots || {};
  let snapshots = resultSnapshots.after;
  if (!snapshots) snapshots = resultSnapshots.before;
  if (!snapshots) snapshots = {};

  const owner = ownerForTrip(result.item);
  const expectedHolders = ['hera', owner];
  const holderLocals = [];
  for (const node of expectedHolders) {
    const snapshot = snapshots[node];
    const local = snapshot ? snapshot.local : null;
    if (local && Number(local.status) === 200) holderLocals.push({ node, local });
  }

  // Compare Hera with the shard owner to highlight fields that differ.
  const globalDiffs = { hera: [], artemis: [], athena: [] };
  if (holderLocals.length > 1) {
    const reference = holderLocals[0].local;
    const comparedFields = [
      { key: 'value', label: 'total_amount' },
      { key: 'last_modified', label: 'last_modified' },
      { key: 'last_origin', label: 'last_origin' },
      { key: 'is_deleted', label: 'is_deleted' },
    ];

    for (let index = 1; index < holderLocals.length; index += 1) {
      const entry = holderLocals[index];
      for (const field of comparedFields) {
        if (!sameRowValue(reference[field.key], entry.local[field.key])) {
          globalDiffs[entry.node].push(field.label);
        }
      }
    }
  }

  for (const node of NODES) {
    const card = document.querySelector(`#lab-query-results [data-node="${node}"]`);
    const snapshot = snapshots[node] || {};
    const local = snapshot.local || {};
    const read = snapshot.read || {};
    const shouldStore = node === 'hera' || node === owner;
    const localMissing = shouldStore && Number(local.status) === 404;
    const localPresent = Number(local.status) === 200;
    let unexpectedReadMissing = false;
    if (shouldStore && localPresent && Number(read.status) === 404 && Number(local.is_deleted) !== 1) {
      unexpectedReadMissing = true;
    }

    let localReadDiff = false;
    if (shouldStore && localPresent && Number(read.status) === 200) {
      const sameValue = sameRowValue(local.value, read.value);
      const sameModified = sameRowValue(local.last_modified, read.last_modified);
      const sameOrigin = sameRowValue(local.last_origin, read.last_origin);
      const sameDeleted = sameRowValue(local.is_deleted, read.is_deleted);
      localReadDiff = !sameValue || !sameModified || !sameOrigin || !sameDeleted;
    }

    const unexpectedCopy = !shouldStore && localPresent;
    const hasGlobalDiff = globalDiffs[node].length > 0;
    const cardMismatch = localMissing || localReadDiff || unexpectedCopy || unexpectedReadMissing || hasGlobalDiff;
    card.classList.toggle('has-mismatch', cardMismatch);

    const copyNote = card.querySelector('.node-copy-note');
    if (!shouldStore && Number(local.status) === 404) {
      copyNote.textContent = `Not stored here, read forwarded to ${read.served_by || owner}.`;
      copyNote.className = 'node-copy-note copy-info';
    } else if (localMissing) {
      copyNote.textContent = 'This node should hold a local copy, but the row is missing.';
      copyNote.className = 'node-copy-note copy-mismatch';
    } else if (unexpectedCopy) {
      copyNote.textContent = `Unexpected local copy; trip ${result.item} belongs on ${owner}.`;
      copyNote.className = 'node-copy-note copy-mismatch';
    } else if (localReadDiff || hasGlobalDiff) {
      copyNote.textContent = 'Stored values do not match the value returned by this node’s read.';
      copyNote.className = 'node-copy-note copy-mismatch';
    } else if (unexpectedReadMissing) {
      copyNote.textContent = 'This node has the row locally, but its read returned not found.';
      copyNote.className = 'node-copy-note copy-mismatch';
    } else {
      if (shouldStore) copyNote.textContent = 'Expected local holder.';
      else copyNote.textContent = 'No local copy expected.';
      copyNote.className = 'node-copy-note muted';
    }

    const statements = [];
    for (const tx of shownTransactions) {
      if (tx.node !== node) continue;

      const executor = tx.handled_by;
      let executionNote = '';
      if (executor && executor !== node) executionNote = `; handled by ${executor}`;
      const sql = tx.sql_statement || '-- No row SQL was executed.';
      const sqlLabel = `${transactionNames.get(tx)}: ${tx.op}`;
      statements.push(`-- ${sqlLabel}${executionNote}\n${sql}`);
    }

    const fields = [
      { name: 'total_amount', localKey: 'value', readKey: 'value', compare: 'total_amount' },
      { name: 'last_modified', localKey: 'last_modified', readKey: 'last_modified', timestamp: true, compare: 'last_modified' },
      { name: 'last_origin', localKey: 'last_origin', readKey: 'last_origin', compare: 'last_origin' },
      { name: 'is_deleted', localKey: 'is_deleted', readKey: 'is_deleted', compare: 'is_deleted' },
    ];
    const statementText = statements.join('\n\n');
    if (statementText) {
      card.querySelector('.lab-query-statement').textContent = statementText;
    } else {
      card.querySelector('.lab-query-statement').textContent = 'No transaction issued on this node for this case.';
    }

    const tableRows = [];
    for (const field of fields) {
      const storedRaw = local[field.localKey];
      const readRaw = read[field.readKey];
      let storedText = fmt(storedRaw);
      let readText = fmt(readRaw);
      if (field.timestamp) {
        storedText = formatTimestamp(storedRaw);
        readText = formatTimestamp(readRaw);
      }

      let mismatch = globalDiffs[node].includes(field.compare);
      if (shouldStore && localPresent && Number(read.status) === 200) {
        if (!sameRowValue(storedRaw, readRaw)) mismatch = true;
      }
      // This shard has no local value to compare with the forwarded read.
      if (!shouldStore && Number(local.status) === 404 && field.name === 'total_amount') {
        mismatch = false;
      }

      const rowClass = mismatch ? 'comparison-mismatch' : '';
      let storedCell = esc(storedText);
      let readCell = esc(readText);
      if (field.timestamp && storedRaw !== null && storedRaw !== undefined) {
        storedCell = `<span title="${esc(storedRaw)}">${storedCell}</span>`;
      }
      if (field.timestamp && readRaw !== null && readRaw !== undefined) {
        readCell = `<span title="${esc(readRaw)}">${readCell}</span>`;
      }

      tableRows.push(`<tr class="${rowClass}">
        <td>${esc(field.name)}</td>
        <td>${storedCell}</td>
        <td>${readCell}</td>
      </tr>`);
    }
    card.querySelector('tbody').innerHTML = tableRows.join('');
  }
}

// ------------------------------------------------ manual inbound failure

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

  setMsg('rec-manual-status', `Restoring inbound traffic on ${node}...`);
  try {
    await postJson('/api/cluster/flags', { node, block_inbound: false });
    setMsg('rec-manual-status', 'Inbound restored. Flushing pending replication...');
    const flush = await postJson('/api/cluster/flush', {});
    $('rec-manual-proof').textContent = JSON.stringify(flush.results, null, 2);
    setMsg('rec-manual-status', `Inbound restored on ${node}. Pending replication flush finished.`);
  } catch (err) {
    setMsg('rec-manual-status', `Replay failed: ${err.message}`, true);
  }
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

  await Promise.all([loadRecords(), loadReports(), loadLab()]);
})();
