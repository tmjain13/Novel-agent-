const statusBanner = document.getElementById('status-banner');
const summaryGrid = document.getElementById('summary-grid');
const testsBody = document.getElementById('tests-body');
const shotsArea = document.getElementById('shots-area');
const diagnosisArea = document.getElementById('diagnosis-area');
const rawSection = document.getElementById('raw-section');
const rawJson = document.getElementById('raw-json');

function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = String(text);
  if (cls) node.className = cls;
  return node;
}

function statusClass(val) {
  if (val === 'PASS' || val === 'HEALTHY' || val === 'passed' || val === 0) return 'ok';
  if (val === 'FAIL' || val === 'NEEDS ATTENTION' || val === 'failed') return 'fail';
  if (val === 'REVIEW' || val === 'review') return 'warn';
  return '';
}

function renderCards(report) {
  summaryGrid.textContent = '';
  const s = report.summary || {};
  const t = report.totals || {};
  const items = [
    ['Overall Health', s.overall || 'NOT RUN'],
    ['Core Features', s.coreFeatures || 'NOT RUN'],
    ['Smart AI Connect', s.smartAIConnect || 'NOT RUN'],
    ['Storage', s.storage || 'NOT RUN'],
    ['Mobile Layout', s.mobileLayout || 'NOT RUN'],
    ['Desktop Status', s.desktopStatus || 'NOT RUN'],
    ['Passed / Total', `${t.passed ?? 0} / ${t.total ?? 0}`],
    ['Failed', t.failed ?? 0],
    ['Needs Review', t.needsReview ?? 0],
    ['Browser Errors', s.browserErrors ?? 0],
    ['Network Errors', s.networkErrors ?? 0],
    ['Last Run', report.generatedAt ? new Date(report.generatedAt).toLocaleString() : 'Never'],
  ];
  for (const [label, value] of items) {
    const card = el('div', undefined, 'card');
    card.appendChild(el('div', label, 'label'));
    card.appendChild(el('div', value, `val ${statusClass(value)}`));
    summaryGrid.appendChild(card);
  }
}

function renderDiagnosis(diag) {
  diagnosisArea.textContent = '';
  if (!diag) {
    diagnosisArea.textContent =
      'No diagnosis generated yet. Click "Analyze Failures with AI" to inspect the latest run.';
    return;
  }
  diagnosisArea.appendChild(el('p', diag.aiNarrative || 'Diagnosis complete.'));
  for (const f of diag.findings || []) {
    const box = el('div', undefined, 'card diagnosis-item');
    box.appendChild(el('div', `[${f.severity}] ${f.test} (${f.project})`, 'fail'));
    box.appendChild(
      el('div', `Confidence: ${f.confidence} | Reproducible: ${f.reproducible}`, 'sub')
    );
    box.appendChild(el('p', `Likely cause: ${f.likelyRootCause}`));
    box.appendChild(el('p', `Suggested fix: ${f.suggestedFix}`));
    diagnosisArea.appendChild(box);
  }
}

async function loadReport() {
  try {
    const res = await fetch('/api/report', { cache: 'no-store' });
    if (!res.ok) {
      statusBanner.textContent = `Failed to load QA report (HTTP ${res.status}).`;
      return;
    }
    const data = await res.json();
    const busy = Boolean(data.runningJob);
    document.querySelectorAll('header button').forEach((b) => {
      if (b.id !== 'btn-toggle-json') b.disabled = busy;
    });

    if (busy) {
      statusBanner.textContent = `Running ${data.runningJob.name} (started ${new Date(data.runningJob.startedAt).toLocaleTimeString()})… Refreshing automatically.`;
    } else if (data.report) {
      statusBanner.textContent = `Application: ${data.report.appName} | Mode: ${data.report.mode} | Browser: ${data.report.browserVersion} | Permission: ${data.report.permissionLevel}`;
    } else {
      statusBanner.textContent = 'No local test report yet. Click "Run Quick Test" to start.';
    }

    if (data.report) {
      renderCards(data.report);
      testsBody.textContent = '';
      for (const test of data.report.tests || []) {
        const tr = el('tr');
        tr.appendChild(el('td', test.title));
        tr.appendChild(el('td', test.project));
        tr.appendChild(el('td', String(test.status || '').toUpperCase(), statusClass(test.status)));
        tr.appendChild(el('td', `${Math.round((test.durationMs || 0) / 100) / 10}s`));
        tr.appendChild(el('td', test.error || '—'));
        testsBody.appendChild(tr);
      }

      shotsArea.textContent = '';
      for (const name of data.report.screenshots || []) {
        const fig = el('div');
        const img = document.createElement('img');
        img.src = `/api/screenshots/${encodeURIComponent(name)}`;
        img.alt = name;
        fig.appendChild(img);
        fig.appendChild(el('div', name, 'sub'));
        shotsArea.appendChild(fig);
      }
      rawJson.textContent = JSON.stringify(data.report, null, 2);
    }

    renderDiagnosis(data.diagnosis);
  } catch {
    statusBanner.textContent = 'Could not reach the local QA dashboard server.';
  }
}

document.querySelectorAll('button[data-mode]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const mode = btn.getAttribute('data-mode');
    const res = await fetch('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => null);
      if (errData?.error) statusBanner.textContent = errData.error;
    }
    await loadReport();
  });
});

document.getElementById('btn-diagnose')?.addEventListener('click', async () => {
  const res = await fetch('/api/diagnose', { method: 'POST' });
  if (!res.ok) {
    const errData = await res.json().catch(() => null);
    if (errData?.error) statusBanner.textContent = errData.error;
  }
  await loadReport();
});

document.getElementById('btn-toggle-json')?.addEventListener('click', () => {
  rawSection?.classList.toggle('hidden');
});

loadReport();
setInterval(loadReport, 4000);
