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

  if (!Number.isInteger(id) || id < 9200 || id > 9299) {
    setMsg('lab-status', 'Trip ID is invalid. Enter a whole number from 9200 to 9299.', true);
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
  const chosen = entry?.variants?.find((item) => item.id === variant);
  const title = chosen?.label && !/^run case/i.test(chosen.label)
    ? chosen.label
    : entry?.title || `Case ${caseNo}`;
  return `Case ${caseNo}: ${title}`;
}

function labRunErrorMessage(err) {
  const message = String(err?.message || 'Unknown error');
  if (err?.status === 504 || /timed? ?out|timeout/i.test(message)) {
    return `The concurrency run timed out. ${message}`;
  }
  if (err?.status === 503 || /unreachable|ECONNREFUSED|no route|fetch failed/i.test(message)) {
    return `A cluster node was unreachable, so the run could not finish. ${message}`;
  }
  if (err?.status === 409) return `Another concurrency run is already active. ${message}`;
  if (err?.status === 501) return message;
  return `The concurrency run failed. ${message}`;
}

function renderLab(result) {
  const summary = summarizeLabResult(result);

  const verdict = summary.verdict;
  const banner = $('lab-verdict');
  banner.textContent = verdict;
  banner.className = `verdict ${verdictClass(verdict)}`;
  $('lab-result-banner').className = `lab-result-banner ${verdictClass(verdict)}`;
  $('lab-case-label').textContent = caseLabel(result.case, result.variant);
  $('lab-reason').textContent = summary.reason;
  $('lab-meta-run').textContent = fmt(result.run_id);
  $('lab-meta-item').textContent = fmt(result.item);
  $('lab-meta-isolation').textContent = fmt(result.isolation);
  if (result.isolation) $('lab-isolation').value = result.isolation;
  $('lab-meta-duration').textContent = `${fmt(result.duration_ms)} ms`;
  $('lab-meta-convergence').textContent = `${fmt(result.convergence_ms)} ms`;
  $('lab-meta-node').textContent = fmt(result.node);

  renderLabNodeResults(result);
  renderLabPhases(result);
  highlightLabResultButton(result);
}

function ownerForTrip(id) {
  return Math.abs(Number(id)) % 2 === 0 ? 'artemis' : 'athena';
}

function sameRowValue(left, right) {
  if (left === null || left === undefined || right === null || right === undefined) return left === right;
  const leftNumber = Number(left);
  const rightNumber = Number(right);
  if (Number.isFinite(leftNumber) && Number.isFinite(rightNumber)) return leftNumber === rightNumber;
  return String(left) === String(right);
}

function summarizeLabResult(result) {
  const id = Number(result.item);
  const owner = ownerForTrip(id);
  const expectedHolders = ['hera', owner];
  const after = result.snapshots?.after;
  const missing = [];
  const unavailable = [];
  const mismatches = [];

  if (!after) unavailable.push('The final node snapshots are missing.');
  for (const node of expectedHolders) {
    const local = after?.[node]?.local;
    if (!local) unavailable.push(`Could not confirm the local row on ${node}.`);
    else if (Number(local.status) === 404) missing.push(`${node} should store trip ${id}, but its local row is missing.`);
    else if (Number(local.status) !== 200) unavailable.push(`${node} local status was ${local.status}.`);
  }

  const holderRows = expectedHolders
    .map((node) => ({ node, local: after?.[node]?.local }))
    .filter((entry) => Number(entry.local?.status) === 200);
  if (holderRows.length === expectedHolders.length) {
    const baseline = holderRows[0].local;
    for (const entry of holderRows.slice(1)) {
      for (const key of ['value', 'last_modified', 'last_origin', 'is_deleted']) {
        if (!sameRowValue(baseline[key], entry.local[key])) {
          mismatches.push(`${entry.node} and ${holderRows[0].node} disagree on ${key === 'value' ? 'total_amount' : key}.`);
        }
      }
    }
  }

  for (const node of NODES) {
    const snapshot = after?.[node];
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
        if (Number(read.status) >= 500 || Number(read.status) === 0) unavailable.push(`${node}'s read returned HTTP ${read.status}.`);
        else mismatches.push(`${node} has a local row, but its read returned HTTP ${read.status}.`);
      }
    }
  }

  const failedCheck = (result.consistency?.checks || []).find((item) => !item.pass);
  let verdict;
  if (result.consistency?.verdict === 'INCONSISTENT' || missing.length || mismatches.length) verdict = 'INCONSISTENT';
  else if (result.consistency?.verdict === 'UNKNOWN' || unavailable.length) verdict = 'UNKNOWN';
  else verdict = result.consistency?.verdict || 'UNKNOWN';

  let reason;
  if (missing.length) reason = missing[0];
  else if (mismatches.length) reason = mismatches[0];
  else if (unavailable.length) reason = unavailable[0];
  else if (verdict === 'INCONSISTENT' && failedCheck) reason = `${failedCheck.name} failed: ${failedCheck.detail}`;
  else if (verdict === 'CONSISTENT') reason = `All nodes holding trip ${id} have the same total_amount and last_modified.`;
  else reason = failedCheck ? `${failedCheck.name}: ${failedCheck.detail}` : 'The lab could not confirm that all required copies agree.';

  return { verdict, reason, owner, expected_holders: expectedHolders, missing, unavailable, mismatches };
}

function formatTimestamp(value) {
  if (value === null || value === undefined || value === '') return '-';
  const time = Number(value);
  if (!Number.isFinite(time)) return fmt(value);
  const date = new Date(time);
  return Number.isNaN(date.getTime()) ? fmt(value) : date.toLocaleString();
}

function localRowSummary(local) {
  if (Number(local?.status) !== 200) return `Unavailable (HTTP ${fmt(local?.status)})`;
  if (Number(local.is_deleted) === 1) return `Deleted tombstone (total_amount=${fmt(local.value)})`;
  return `total_amount=${fmt(local.value)}`;
}

function renderLabPhases(result) {
  const owner = ownerForTrip(result.item);
  const before = result.snapshots?.before?.[owner]?.local || result.snapshots?.before?.hera?.local;
  const during = result.snapshots?.during?.[owner]?.local || result.snapshots?.during?.hera?.local;
  const after = result.snapshots?.after?.[owner]?.local || result.snapshots?.after?.hera?.local;
  $('lab-phase-before').textContent = localRowSummary(before);

  const events = (result.transactions || []).map((tx) => {
    if (tx.op === 'read') {
      return `${tx.tx} read ${tx.status === 200 ? `total_amount=${fmt(tx.value)}` : `HTTP ${tx.status}`}`;
    }
    if (tx.op === 'delete') return `${tx.tx} requested delete (tombstone)`;
    if (tx.operation_kind === 'increment') {
      return `${tx.tx} ${tx.status === 409 ? 'attempted' : 'added'} ${fmt(tx.requested_change)} (total_amount=${fmt(tx.requested_value ?? tx.after)})${tx.status === 409 ? '; version conflict' : ''}`;
    }
    return `${tx.tx} requested total_amount=${fmt(tx.requested_value ?? tx.after)}`;
  });
  const duringValue = localRowSummary(during);
  $('lab-phase-during').textContent = `${duringValue}${events.length ? `; ${events.join('; ')}` : '; no transactions recorded'}`;
  $('lab-phase-after').textContent = `${localRowSummary(after)}; ${owner} and Hera are the expected holders.`;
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
  const snapshots = result.snapshots?.after || result.snapshots?.before || {};
  const owner = ownerForTrip(result.item);
  const expectedHolders = ['hera', owner];
  const holderLocals = expectedHolders
    .map((node) => ({ node, local: snapshots[node]?.local }))
    .filter((entry) => Number(entry.local?.status) === 200);
  const reference = holderLocals[0]?.local;
  const globalDiffs = new Map(expectedHolders.map((node) => [node, new Set()]));
  if (reference) {
    for (const entry of holderLocals.slice(1)) {
      for (const [key, label] of [['value', 'total_amount'], ['last_modified', 'last_modified'], ['last_origin', 'last_origin'], ['is_deleted', 'is_deleted']]) {
        if (!sameRowValue(reference[key], entry.local[key])) globalDiffs.get(entry.node).add(label);
      }
    }
  }
  NODES.forEach((node) => {
    const card = document.querySelector(`#lab-query-results [data-node="${node}"]`);
    const snapshot = snapshots[node] || {};
    const local = snapshot.local || {};
    const read = snapshot.read || {};
    const shouldStore = node === 'hera' || node === owner;
    const localMissing = shouldStore && Number(local.status) === 404;
    const localPresent = Number(local.status) === 200;
    const unexpectedReadMissing = shouldStore && localPresent && Number(read.status) === 404 && Number(local.is_deleted) !== 1;
    const localReadDiff = shouldStore && localPresent && Number(read.status) === 200 && (
      !sameRowValue(local.value, read.value)
      || !sameRowValue(local.last_modified, read.last_modified)
      || !sameRowValue(local.last_origin, read.last_origin)
      || !sameRowValue(local.is_deleted, read.is_deleted)
    );
    const unexpectedCopy = !shouldStore && localPresent;
    const cardMismatch = localMissing || localReadDiff || unexpectedCopy || unexpectedReadMissing || globalDiffs.get(node)?.size > 0;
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
    } else if (localReadDiff || globalDiffs.get(node)?.size) {
      copyNote.textContent = 'Stored values do not match the value returned by this node’s read.';
      copyNote.className = 'node-copy-note copy-mismatch';
    } else if (unexpectedReadMissing) {
      copyNote.textContent = 'This node has the row locally, but its read returned not found.';
      copyNote.className = 'node-copy-note copy-mismatch';
    } else {
      copyNote.textContent = shouldStore ? 'Expected local holder.' : 'No local copy expected.';
      copyNote.className = 'node-copy-note muted';
    }
    const statements = (result.transactions || [])
      .filter((tx) => tx.node === node)
      .map((tx) => {
        const executor = tx.op === 'read' ? tx.served_by : tx.handled_by;
        const executionNote = executor && executor !== node ? `; handled by ${executor}` : '';
        const parameters = tx.sql_parameters
          ? `\n-- parameters: ${JSON.stringify(tx.sql_parameters)}`
          : '';
        return `-- ${tx.tx}: ${tx.op} (HTTP ${tx.status}${executionNote})\n${tx.sql_statement || '-- No row SQL was executed.'}${parameters}`;
      });
    const fields = [
      { name: 'total_amount', local: 'value', remote: 'value', compare: 'total_amount' },
      { name: 'last_modified', local: 'last_modified', remote: 'last_modified', timestamp: true, compare: 'last_modified' },
      { name: 'last_origin', local: 'last_origin', remote: 'last_origin', compare: 'last_origin' },
      { name: 'is_deleted', local: 'is_deleted', remote: 'is_deleted', compare: 'is_deleted' },
    ];
    card.querySelector('.lab-query-statement').textContent =
      statements.length ? statements.join('\n\n') : 'No transaction issued on this node for this case.';
    card.querySelector('tbody').innerHTML = fields.map((field) => {
      const storedRaw = field.stored !== undefined ? field.stored : local[field.local];
      const readRaw = field.returned !== undefined ? field.returned : read[field.remote];
      const stored = field.timestamp ? formatTimestamp(storedRaw) : fmt(storedRaw);
      const returned = field.timestamp ? formatTimestamp(readRaw) : fmt(readRaw);
      let mismatch = Boolean(field.mismatch);
      if (field.compare && globalDiffs.get(node)?.has(field.compare)) mismatch = true;
      if (field.local && shouldStore && localPresent && Number(read.status) === 200) {
        mismatch = mismatch || !sameRowValue(storedRaw, readRaw);
      }
      if (field.name === 'total_amount' && !shouldStore && Number(local.status) === 404) mismatch = false;
      return `<tr class="${mismatch ? 'comparison-mismatch' : ''}">
        <td>${esc(field.name)}</td>
        <td>${field.timestamp && storedRaw !== null && storedRaw !== undefined ? `<span title="${esc(storedRaw)}">${esc(stored)}</span>` : esc(stored)}</td>
        <td>${field.timestamp && readRaw !== null && readRaw !== undefined ? `<span title="${esc(readRaw)}">${esc(returned)}</span>` : esc(returned)}</td>
      </tr>`;
    }).join('');
  });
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
