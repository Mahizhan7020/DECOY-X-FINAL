'use strict';

(() => {
  const $ = (id) => document.getElementById(id);

  // All attacker-controlled data is rendered exclusively via textContent, never innerHTML.
  function createEl(tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
      node.className = className;
    }
    if (text !== undefined && text !== null) {
      node.textContent = String(text);
    }
    return node;
  }

  function createButton(label, onClick, className) {
    const button = createEl('button', className || 'ghost', label);
    button.type = 'button';
    button.addEventListener('click', onClick);
    return button;
  }

  const SEVERITY_COLORS = {
    Critical: '#ff5c77',
    High: '#ff9f43',
    Medium: '#f4d35e',
    Low: '#5db8e8',
  };

  const mutedColor =
    getComputedStyle(document.documentElement).getPropertyValue('--mut').trim() || '#9db0c5';
  const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  if (window.Chart) {
    Chart.defaults.color = mutedColor;
    Chart.defaults.borderColor = 'rgba(127, 150, 175, 0.18)';
    Chart.defaults.font.family = '"Segoe UI", system-ui, sans-serif';
  }

  let currentRole = 'analyst';
  let activeEventId = null;
  let replayTimer = null;
  let statusClearTimer = null;

  function announce(message, isError = false) {
    const banner = $('statusToast');
    if (!banner) {
      return;
    }
    banner.textContent = message;
    banner.classList.toggle('is-error', isError);
    if (statusClearTimer) {
      clearTimeout(statusClearTimer);
    }
    statusClearTimer = setTimeout(() => {
      banner.textContent = '';
      banner.classList.remove('is-error');
    }, 6000);
  }

  function openConfirmDialog({ title, body, confirmLabel = 'Confirm', onConfirm }) {
    const dialog = $('modalDialog');
    const titleEl = $('modalTitle');
    const bodyEl = $('modalBody');
    const inputEl = $('modalValueInput');
    const actionsEl = $('modalActions');

    titleEl.textContent = title;
    bodyEl.textContent = body;
    inputEl.classList.add('is-hidden');
    inputEl.value = '';
    actionsEl.replaceChildren(
      createButton(
        confirmLabel,
        async () => {
          dialog.close();
          await onConfirm();
        },
        'primary'
      ),
      createButton('Cancel', () => dialog.close(), 'ghost')
    );
    dialog.showModal();
  }

  function openValueDialog(title, value) {
    const dialog = $('modalDialog');
    const titleEl = $('modalTitle');
    const bodyEl = $('modalBody');
    const inputEl = $('modalValueInput');
    const actionsEl = $('modalActions');

    titleEl.textContent = title;
    bodyEl.textContent = 'Copy and deploy this canary value in your target environment.';
    inputEl.classList.remove('is-hidden');
    inputEl.value = value;

    const copyBtn = createButton(
      'Copy to clipboard',
      async () => {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(value);
            announce('Canary value copied to clipboard.');
          } else {
            inputEl.select();
            announce('Select and copy the highlighted value.');
          }
        } catch (_err) {
          inputEl.select();
          announce('Clipboard blocked; copy the selected text manually.', true);
        }
      },
      'primary'
    );

    actionsEl.replaceChildren(copyBtn, createButton('Close', () => dialog.close(), 'ghost'));
    dialog.showModal();
    inputEl.select();
  }

  async function api(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'decoyx',
        ...(options.headers || {}),
      },
    });
    if (response.status === 401) {
      window.location.assign('/login');
      return null;
    }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok && payload.error) {
      announce(payload.error, true);
    }
    return payload;
  }

  const post = (url, body) => api(url, { method: 'POST', body: JSON.stringify(body || {}) });

  function renderTableBody(tbody, rows) {
    tbody.replaceChildren();
    rows.forEach((cells) => {
      const tr = createEl('tr');
      cells.forEach((cell) => {
        const td = createEl('td');
        if (cell instanceof Node) {
          td.append(cell);
        } else {
          td.textContent = String(cell);
        }
        tr.append(td);
      });
      tbody.append(tr);
    });
  }

  const tabButtons = Array.from(document.querySelectorAll('#nav [role="tab"]'));

  function activateTab(tabButton, moveFocus = false) {
    const targetName = tabButton.dataset.t;
    if (!targetName) {
      return;
    }
    tabButtons.forEach((btn) => {
      const selected = btn === tabButton;
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
      btn.tabIndex = selected ? 0 : -1;
      const panel = $(btn.getAttribute('aria-controls'));
      if (panel) {
        panel.hidden = !selected;
      }
    });
    if (moveFocus) {
      tabButton.focus();
    }
    refresh();
  }

  tabButtons.forEach((btn, idx) => {
    btn.addEventListener('click', () => activateTab(btn, false));
    btn.addEventListener('keydown', (event) => {
      let nextIdx = null;
      if (event.key === 'ArrowRight') {
        nextIdx = (idx + 1) % tabButtons.length;
      } else if (event.key === 'ArrowLeft') {
        nextIdx = (idx - 1 + tabButtons.length) % tabButtons.length;
      } else if (event.key === 'Home') {
        nextIdx = 0;
      } else if (event.key === 'End') {
        nextIdx = tabButtons.length - 1;
      }
      if (nextIdx !== null) {
        event.preventDefault();
        activateTab(tabButtons[nextIdx], true);
      }
    });
  });

  const waveCanvas = $('waveCanvas');
  const waveCtx = waveCanvas.getContext('2d');
  let waveData = [];
  let waveTick = 0;
  let waveAnimId = null;

  function sizeCanvas(canvas) {
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
    return dpr;
  }

  function drawWave() {
    const dpr = sizeCanvas(waveCanvas);
    const width = waveCanvas.width;
    const height = waveCanvas.height;
    waveCtx.clearRect(0, 0, width, height);

    waveCtx.strokeStyle = 'rgba(127, 150, 175, 0.18)';
    waveCtx.lineWidth = 1;
    for (let i = 1; i < 4; i += 1) {
      const y = (height * i) / 4;
      waveCtx.beginPath();
      waveCtx.moveTo(0, y);
      waveCtx.lineTo(width, y);
      waveCtx.stroke();
    }

    if (!waveData.length) {
      waveCtx.fillStyle = mutedColor;
      waveCtx.font = `${12 * dpr}px monospace`;
      waveCtx.fillText('awaiting signal...', 10 * dpr, height / 2);
      return;
    }

    const reduced = prefersReducedMotion.matches;
    const count = waveData.length;
    const step = width / Math.max(1, count - 1);

    waveCtx.beginPath();
    waveData.forEach((point, i) => {
      const x = i * step;
      const amp = (point.score / 100) * (height * 0.42);
      const jitter = reduced ? 0 : Math.sin(waveTick / 3 + i * 1.7) * amp * 0.16;
      const y = height / 2 - amp - jitter;
      if (i === 0) {
        waveCtx.moveTo(x, y);
      } else {
        waveCtx.lineTo(x, y);
      }
    });

    const latest = waveData[count - 1];
    waveCtx.strokeStyle = SEVERITY_COLORS[latest.severity] || '#4fd1a1';
    waveCtx.lineWidth = 2 * dpr;
    waveCtx.shadowBlur = 8;
    waveCtx.shadowColor = waveCtx.strokeStyle;
    waveCtx.stroke();
    waveCtx.shadowBlur = 0;

    waveCtx.beginPath();
    waveData.forEach((point, i) => {
      const x = i * step;
      const amp = (point.score / 100) * (height * 0.42);
      const jitter = reduced ? 0 : Math.sin(waveTick / 3 + i * 1.7) * amp * 0.16;
      const y = height / 2 + amp + jitter;
      if (i === 0) {
        waveCtx.moveTo(x, y);
      } else {
        waveCtx.lineTo(x, y);
      }
    });
    waveCtx.strokeStyle = 'rgba(139, 114, 255, 0.55)';
    waveCtx.lineWidth = 1.3 * dpr;
    waveCtx.stroke();

    const lastX = (count - 1) * step;
    const lastY = height / 2 - (latest.score / 100) * (height * 0.42);
    waveCtx.beginPath();
    waveCtx.arc(lastX, lastY, 3 * dpr, 0, Math.PI * 2);
    waveCtx.fillStyle = '#ffffff';
    waveCtx.fill();
  }

  function scheduleWaveAnimation() {
    if (waveAnimId) {
      cancelAnimationFrame(waveAnimId);
      waveAnimId = null;
    }
    if (prefersReducedMotion.matches) {
      drawWave();
      return;
    }
    const tick = () => {
      waveTick += 1;
      drawWave();
      waveAnimId = requestAnimationFrame(tick);
    };
    waveAnimId = requestAnimationFrame(tick);
  }

  scheduleWaveAnimation();
  prefersReducedMotion.addEventListener('change', scheduleWaveAnimation);
  window.addEventListener('resize', drawWave);

  const timelineChart = new Chart($('tlChart'), {
    type: 'line',
    data: {
      labels: [],
      datasets: [
        {
          label: 'events',
          data: [],
          borderColor: '#5db8e8',
          backgroundColor: 'rgba(93, 184, 232, 0.15)',
          tension: 0.35,
          fill: true,
          pointRadius: 0,
        },
        {
          label: 'avg score',
          data: [],
          borderColor: '#ff9f43',
          backgroundColor: 'rgba(255, 159, 67, 0.1)',
          tension: 0.35,
          fill: false,
          pointRadius: 0,
          yAxisID: 'y1',
        },
      ],
    },
    options: {
      animation: false,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      scales: {
        y: { beginAtZero: true, ticks: { precision: 0 } },
        y1: { position: 'right', beginAtZero: true, max: 100, grid: { drawOnChartArea: false } },
        x: { grid: { display: false } },
      },
      plugins: { legend: { display: true, labels: { boxWidth: 10 } } },
    },
  });

  const severityChart = new Chart($('sevChart'), {
    type: 'doughnut',
    data: {
      labels: ['Critical', 'High', 'Medium', 'Low'],
      datasets: [
        {
          data: [0, 0, 0, 0],
          backgroundColor: [
            SEVERITY_COLORS.Critical,
            SEVERITY_COLORS.High,
            SEVERITY_COLORS.Medium,
            SEVERITY_COLORS.Low,
          ],
          borderWidth: 0,
        },
      ],
    },
    options: {
      animation: false,
      maintainAspectRatio: false,
      plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, padding: 8 } } },
      cutout: '62%',
    },
  });

  const profileChart = new Chart($('profChart'), {
    type: 'bar',
    data: {
      labels: ['Bot', 'Script Kiddie', 'Operator', 'Other'],
      datasets: [
        {
          data: [0, 0, 0, 0],
          backgroundColor: ['#5db8e8', '#f4d35e', '#ff5c77', '#9db0c5'],
          borderRadius: 4,
        },
      ],
    },
    options: {
      animation: false,
      maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: { y: { beginAtZero: true, ticks: { precision: 0 } }, x: { grid: { display: false } } },
    },
  });

  const topSourcesChart = new Chart($('topChart'), {
    type: 'bar',
    data: {
      labels: [],
      datasets: [{ data: [], backgroundColor: '#8b72ff', borderRadius: 4 }],
    },
    options: {
      animation: false,
      indexAxis: 'y',
      maintainAspectRatio: false,
      plugins: { legend: { display: false } },
      scales: { x: { beginAtZero: true, ticks: { precision: 0 } } },
    },
  });

  function updateCharts(metrics) {
    waveData = metrics.wave || [];
    $('waveTag').textContent = waveData.length ? `live • ${waveData.length} pts` : 'idle';
    if (waveData.length) {
      const latest = waveData[waveData.length - 1];
      waveCanvas.setAttribute(
        'aria-label',
        `Attack wavelength chart showing ${waveData.length} events. Latest score ${latest.score} (${latest.severity}).`
      );
    } else {
      waveCanvas.setAttribute('aria-label', 'Attack wavelength chart: awaiting signal.');
    }
    if (prefersReducedMotion.matches) {
      drawWave();
    }

    const ts = metrics.timeseries || [];
    timelineChart.data.labels = ts.map((item) => item.minute);
    timelineChart.data.datasets[0].data = ts.map((item) => item.events);
    timelineChart.data.datasets[1].data = ts.map((item) => item.avg_score);
    timelineChart.update('none');
    $('tlChart').setAttribute(
      'aria-label',
      ts.length
        ? `Events per minute across ${ts.length} time buckets. Latest minute: ${ts[ts.length - 1].events} events.`
        : 'Events per minute chart: no data yet.'
    );

    const funnel = metrics.funnel || { Critical: 0, High: 0, Medium: 0, Low: 0 };
    severityChart.data.datasets[0].data = [funnel.Critical, funnel.High, funnel.Medium, funnel.Low];
    severityChart.update('none');
    $('sevChart').setAttribute(
      'aria-label',
      `Severity mix by distinct source: ${funnel.Critical} Critical, ${funnel.High} High, ${funnel.Medium} Medium, ${funnel.Low} Low.`
    );

    const profiles = metrics.profiles || {};
    const bots = profiles['Automated Bot'] || 0;
    const kiddies = profiles['Script Kiddie'] || 0;
    const operators = profiles['Targeted Human Operator'] || 0;
    const other = (profiles.Unclassified || 0) + (profiles['Insufficient data'] || 0);
    profileChart.data.datasets[0].data = [bots, kiddies, operators, other];
    profileChart.update('none');
    $('profChart').setAttribute(
      'aria-label',
      `Attacker profile mix: ${bots} Automated Bot, ${kiddies} Script Kiddie, ${operators} Human Operator, ${other} Other.`
    );
  }

  function updateTopChart(topSources) {
    topSourcesChart.data.labels = topSources.map((item) => item.source);
    topSourcesChart.data.datasets[0].data = topSources.map((item) => item.n);
    topSourcesChart.update('none');
    const summary = topSources.length
      ? topSources.map((item) => `${item.source} (${item.n})`).join(', ')
      : 'no sources recorded yet';
    $('topChart').setAttribute('aria-label', `Top attacker sources: ${summary}.`);
  }

  function renderKpis(stats) {
    const container = $('kpis');
    container.replaceChildren();
    const cards = [
      ['Events', stats.total, 'info'],
      ['Critical', stats.severity.Critical, 'critical'],
      ['High', stats.severity.High, 'high'],
      ['Canary and honey hits', stats.canary_hits, 'ok'],
    ];
    cards.forEach(([label, value, dotTone]) => {
      const card = createEl('div', 'kpi');
      const dot = createEl('span', `kpi-dot ${dotTone}`);
      dot.setAttribute('aria-hidden', 'true');
      card.append(dot, createEl('b', '', value), createEl('span', '', label));
      container.append(card);
    });
  }

  function renderFeed(events) {
    const tbody = $('feed');
    tbody.replaceChildren();
    $('feedEmpty').classList.toggle('is-hidden', events.length > 0);

    events.forEach((event) => {
      const tr = createEl('tr', 'row');
      tr.tabIndex = 0;
      tr.setAttribute('aria-selected', event.id === activeEventId ? 'true' : 'false');
      tr.setAttribute(
        'aria-label',
        `${event.severity} event score ${event.score} from ${event.source} on ${event.asset}, type ${event.event_type.replace('_', ' ')}`
      );

      [
        event.ts.slice(11, 19),
        event.source,
        event.asset,
        event.event_type.replace('_', ' '),
        event.score,
      ].forEach((value) => tr.append(createEl('td', '', value)));

      const sevCell = createEl('td');
      sevCell.append(createEl('span', `sev ${event.severity}`, event.severity));
      tr.append(sevCell);

      const openHandler = () => openDetail(event.id);
      tr.addEventListener('click', openHandler);
      tr.addEventListener('keydown', (keyEvent) => {
        if (keyEvent.key === 'Enter' || keyEvent.key === ' ') {
          keyEvent.preventDefault();
          openHandler();
        }
      });
      tbody.append(tr);
    });
  }

  function renderRecommendations(items) {
    const container = $('recs');
    container.replaceChildren();
    if (!items.length) {
      container.append(
        createEl('div', 'empty', 'Nothing to review. Sources scoring 65 or higher appear here.')
      );
      return;
    }

    items.forEach((rec) => {
      const card = createEl('div', 'rec');
      card.append(
        createEl('b', '', `${rec.source} (${rec.status})`),
        createEl('div', 'mut', rec.reason),
        createEl('pre', '', `${rec.ufw}\n${rec.iptables}`)
      );

      if (rec.status === 'pending' && currentRole === 'admin') {
        const actions = createEl('div', 'acts');
        actions.append(
          createButton(
            'Approve rule',
            async () => {
              const res = await post(`/api/recommendations/${rec.id}/review`, {
                decision: 'approve',
              });
              if (res && res.status) {
                announce(`Recommendation ${rec.id} approved. Apply the firewall rule manually.`);
              }
              refresh();
            },
            'primary'
          ),
          createButton(
            'Reject',
            async () => {
              const res = await post(`/api/recommendations/${rec.id}/review`, {
                decision: 'reject',
              });
              if (res && res.status) {
                announce(`Recommendation ${rec.id} rejected.`);
              }
              refresh();
            },
            'ghost'
          ),
          createEl('span', 'mut', 'Approving does not change any firewall.')
        );
        card.append(actions);
      }
      container.append(card);
    });
  }

  async function openDetail(eventId) {
    activeEventId = eventId;
    const event = await api(`/api/events/${eventId}`);
    if (!event) {
      return;
    }
    const sessionEvents = (await api(`/api/sessions/${encodeURIComponent(event.source)}`)) || [];
    const panel = $('detail');
    const heading = createEl('h2', '', 'Incident detail');
    heading.id = 'detail-heading';
    panel.replaceChildren(heading);

    const summaryLine = createEl('div');
    summaryLine.append(
      createEl('span', `sev ${event.severity}`, `${event.severity} ${event.score}`),
      createEl('span', 'mut', `  ${event.asset} from ${event.source} at ${event.ts}`)
    );
    panel.append(summaryLine);

    if (event.canary_id) {
      panel.append(createEl('div', '', `Canary ID: ${event.canary_id}`));
    }

    const grid = createEl('div', 'grid2');
    const profileBox = createEl('div', 'profile');
    const intelBox = createEl('div', 'profile');

    const confText = event.profile.confidence
      ? ` (${Math.round(event.profile.confidence * 100)}% confidence)`
      : '';
    profileBox.append(createEl('b', '', `Attacker profile: ${event.profile.label}${confText}`));
    event.profile.evidence.forEach((item) => profileBox.append(createEl('div', 'mut', `• ${item}`)));

    intelBox.append(createEl('b', '', 'Threat intel'));
    if (!event.intel) {
      intelBox.append(createEl('div', 'mut', 'No enrichment (private address or no API keys set).'));
    } else {
      const intel = event.intel;
      const fields = [
        ['Country', intel.country],
        ['ISP / org', intel.isp || intel.org],
        ['ASN', intel.asn],
        ['Reputation (AbuseIPDB)', intel.abuse_score != null ? `${intel.abuse_score}%` : null],
        ['VirusTotal malicious', intel.vt_malicious],
        ['Open ports', (intel.ports || []).join(', ')],
      ];
      fields.forEach(([label, value]) => {
        if (value) {
          intelBox.append(createEl('div', '', `${label}: ${value}`));
        }
      });
      if (intel.demo) {
        intelBox.append(createEl('div', 'mut', 'Sample data for the demo address.'));
      }
    }

    grid.append(profileBox, intelBox);
    panel.append(grid, createEl('h3', '', 'Why this score'));
    event.factors.forEach((factor) => {
      panel.append(createEl('div', '', `+${factor.points}  ${factor.label}`));
    });

    panel.append(
      createEl('h3', '', 'Raw details'),
      createEl('pre', '', JSON.stringify(event.details, null, 2)),
      createEl('h3', '', 'Investigation history')
    );

    event.history.forEach((entry) => {
      const actorText = entry.actor && entry.actor !== 'system' ? `  by ${entry.actor}` : '';
      panel.append(
        createEl('div', 'mut', `${entry.ts.slice(11, 19)}  ${entry.action}  ${entry.note || ''}${actorText}`)
      );
    });

    panel.append(createEl('h3', '', `Session replay (${sessionEvents.length} events from this source)`));
    const replayBox = createEl('div');
    panel.append(replayBox);

    const drawReplay = (count) => {
      replayBox.replaceChildren();
      sessionEvents.slice(0, count).forEach((step, index) => {
        const row = createEl('div', index === count - 1 ? 'step cur' : 'step');
        row.append(
          createEl('b', '', `${step.ts.slice(11, 19)}  ${step.event_type.replace('_', ' ')}  `),
          createEl('span', 'mut', Object.values(step.details).join(' | '))
        );
        replayBox.append(row);
      });
    };

    drawReplay(sessionEvents.length);
    panel.append(
      createButton(
        'Replay session',
        () => {
          if (replayTimer) {
            clearInterval(replayTimer);
          }
          let stepCount = 0;
          replayTimer = setInterval(() => {
            stepCount += 1;
            drawReplay(stepCount);
            if (stepCount >= sessionEvents.length) {
              clearInterval(replayTimer);
              replayTimer = null;
            }
          }, 700);
        },
        'ghost'
      )
    );
    panel.scrollIntoView({ behavior: prefersReducedMotion.matches ? 'auto' : 'smooth', block: 'nearest' });
  }

  async function loadTokens() {
    const tokens = await api('/api/tokens');
    if (!tokens) {
      return;
    }
    renderTableBody(
      $('tokrows'),
      tokens.map((tok) => {
        const actions = createEl('div', 'acts');
        const isTextKind = tok.kind === 'web' || tok.kind === 'apikey';
        actions.append(
          createButton(isTextKind ? 'Show value' : 'Download', () => {
            if (isTextKind) {
              openValueDialog(`Canary token: ${tok.label}`, tok.value);
            } else {
              window.location.assign(`/api/tokens/${tok.id}/download`);
            }
          })
        );
        if (currentRole === 'admin') {
          actions.append(
            createButton('Delete', () => {
              openConfirmDialog({
                title: 'Delete canary token',
                body: `Delete canary token "${tok.label}"? Existing triggers will stop alerting.`,
                confirmLabel: 'Delete token',
                onConfirm: async () => {
                  await api(`/api/tokens/${tok.id}`, { method: 'DELETE' });
                  announce(`Deleted token "${tok.label}".`);
                  loadTokens();
                },
              });
            })
          );
        }
        return [
          tok.label,
          tok.kind,
          tok.hits,
          tok.last_hit ? tok.last_hit.slice(0, 19).replace('T', ' ') : 'never',
          actions,
        ];
      })
    );
  }

  async function loadHoneyUsers() {
    const users = await api('/api/honeyusers');
    if (!users) {
      return;
    }
    renderTableBody(
      $('hrows'),
      users.map((item) => [
        item.username,
        item.note || '',
        currentRole === 'admin'
          ? createButton('Remove', async () => {
              await api(`/api/honeyusers/${item.id}`, { method: 'DELETE' });
              announce(`Removed honey user "${item.username}".`);
              loadHoneyUsers();
            })
          : '',
      ])
    );
  }

  async function loadFleet() {
    const [decoys, integrationState] = await Promise.all([
      api('/api/decoys'),
      api('/api/integrations'),
    ]);
    if (!decoys || !integrationState) {
      return;
    }
    const backendNote =
      integrationState.lifecycle_backend === 'noop'
        ? ' (records the rebuild only; set LIFECYCLE_BACKEND=docker to act)'
        : '';
    $('backend').textContent = `Backend: ${integrationState.lifecycle_backend}${backendNote}`;
    renderTableBody(
      $('drows'),
      decoys.map((item) => [
        item.id,
        item.status,
        item.seed,
        item.ip || 'auto',
        item.created_ts.slice(0, 19).replace('T', ' '),
        item.reason || '',
      ])
    );

    const chipBox = $('integ');
    chipBox.replaceChildren();
    Object.entries(integrationState)
      .filter(([key]) => key !== 'lifecycle_backend')
      .forEach(([key, enabled]) => {
        chipBox.append(
          createEl(
            'span',
            enabled ? 'chip yes' : 'chip',
            `${key.replace(/_/g, ' ')}: ${enabled ? 'on' : 'off'}`
          )
        );
      });
  }

  async function refresh() {
    const [events, stats, recs, metrics] = await Promise.all([
      api('/api/events?limit=60'),
      api('/api/stats'),
      api('/api/recommendations'),
      api('/api/metrics'),
    ]);
    if (!events || !stats) {
      return;
    }
    renderKpis(stats);
    renderFeed(events);
    updateTopChart(stats.top_sources || []);
    if (metrics) {
      updateCharts(metrics);
    }
    if (recs) {
      renderRecommendations(recs);
    }
    if (!$('t-tokens').hidden) {
      loadTokens();
    }
    if (!$('t-identity').hidden) {
      loadHoneyUsers();
    }
    if (!$('t-fleet').hidden) {
      loadFleet();
    }
  }

  $('tokenForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const labelInput = $('tl2');
    const label = labelInput.value.trim();
    if (!label) {
      announce('Please enter a label for the canary token.', true);
      labelInput.focus();
      return;
    }
    const created = await post('/api/tokens', { kind: $('tk').value, label });
    if (created && created.id) {
      labelInput.value = '';
      announce(`Created ${created.kind} canary token "${label}".`);
      loadTokens();
    }
  });

  $('honeyForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const userInput = $('hu');
    const noteInput = $('hn');
    const username = userInput.value.trim();
    if (!username) {
      announce('Please enter a honey username.', true);
      userInput.focus();
      return;
    }
    const res = await post('/api/honeyusers', { username, note: noteInput.value.trim() });
    if (res && res.ok) {
      userInput.value = '';
      noteInput.value = '';
      announce(`Added honey user "${username}".`);
      loadHoneyUsers();
    }
  });

  $('rebuild').addEventListener('click', () => {
    openConfirmDialog({
      title: 'Burn and rebuild decoy',
      body: 'Destroy the current decoy instance and start a clean one with a fresh seed?',
      confirmLabel: 'Burn and rebuild',
      onConfirm: async () => {
        const res = await post('/api/decoys/rebuild');
        if (res && res.id) {
          announce(`Decoy #${res.id} rebuilt via ${res.backend} backend.`);
          loadFleet();
        }
      },
    });
  });

  $('sim').addEventListener('click', async () => {
    const simButton = $('sim');
    const scenario = $('scn').value;
    simButton.disabled = true;
    const res = await post('/api/simulate', { scenario });
    if (res && res.status === 'started') {
      announce(`Started "${scenario}" safe demo scenario (${res.steps} steps).`);
    }
    setTimeout(
      () => {
        simButton.disabled = false;
      },
      scenario === 'bot' ? 6000 : 62000
    );
  });

  $('out').addEventListener('click', async () => {
    await post('/api/logout');
    window.location.assign('/login');
  });

  function setLiveState(connected) {
    $('dot').className = connected ? 'dot on' : 'dot';
    $('live').textContent = connected ? 'live' : 'polling';
  }

  (async () => {
    const me = await api('/api/me');
    if (!me) {
      return;
    }
    currentRole = me.role;
    $('who').textContent = `${me.user} (${me.role})`;
    if (currentRole !== 'admin') {
      document.querySelectorAll('.admin-only').forEach((el) => el.classList.add('is-hidden'));
    }
    if (window.io) {
      const socket = io();
      socket.on('connect', () => setLiveState(true));
      socket.on('disconnect', () => setLiveState(false));
      ['new_event', 'new_recommendation', 'intel'].forEach((evtName) => {
        socket.on(evtName, refresh);
      });
    } else {
      setLiveState(false);
    }
    setInterval(refresh, 4000);
    refresh();
  })();
})();
