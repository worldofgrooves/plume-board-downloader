import { MSG } from '../common/messages.js';
import { TargetKind } from '../common/context.js';
import { saveSettings } from '../common/settings.js';
import { formatBytes } from '../common/util.js';

const $ = (id) => document.getElementById(id);

const KIND_LABEL = {
  [TargetKind.BOARD]: 'Board',
  [TargetKind.SECTION]: 'Section',
  [TargetKind.PROFILE]: 'Profile',
  [TargetKind.PROFILE_CREATED]: 'Created pins',
  [TargetKind.SEARCH]: 'Search',
  [TargetKind.PIN]: 'Single pin',
  [TargetKind.HOME]: 'Home feed',
  [TargetKind.UNKNOWN]: 'Unsupported',
};

let ctx = null;

function showError(text) {
  const box = $('errorBox');
  box.hidden = !text;
  box.textContent = text || '';
}

function renderContext(state) {
  const { target, downloadable, probe } = state;
  $('ctxKind').textContent = KIND_LABEL[target.kind] || 'Unknown';
  $('ctxKind').className = `pill ${downloadable ? 'pill-accent' : ''}`;
  $('ctxLabel').textContent = probe?.boardTitle || target.label;

  const count = (probe?.pinCountText || '').match(/[\d,.]+/);
  if (count) {
    $('ctxCount').hidden = false;
    $('ctxCount').querySelector('b').textContent = count[0];
  }

  const notes = [];
  if (!downloadable) notes.push('Open a Pinterest board, section, profile, search or pin to download.');
  else if (target.kind === TargetKind.PROFILE) notes.push('Downloads every board on this profile, sections included.');
  else if (target.kind === TargetKind.SEARCH) notes.push('Search feeds are effectively endless — set a limit below.');
  else if (target.kind === TargetKind.HOME) notes.push('The home feed is read by scrolling the page.');
  if (probe && probe.isAuth === false) notes.push('You are signed out of Pinterest — secret boards won’t be visible.');

  $('ctxNote').hidden = notes.length === 0;
  $('ctxNote').textContent = notes.join(' ');

  $('downloadBtn').disabled = !downloadable;
  $('reviewBtn').disabled = !downloadable;
}

function renderSettings(s) {
  $('outputMode').value = s.outputMode;
  $('includeVideos').checked = s.includeVideos;
  $('writeCsv').checked = s.writeCsv;
  $('skipExisting').checked = s.skipExisting;
  $('maxPins').value = s.maxPins || 0;
}

function renderJob(job) {
  const card = $('jobCard');
  const running = job && ['crawling', 'downloading', 'ready'].includes(job.status);
  const resumable = job?.status === 'interrupted';
  card.hidden = !job || job.status === 'idle';
  if (!job) return;

  $('jobStatus').textContent = job.statusText || job.status;

  const { assets, completed, failed, bytes, collected } = job.totals || {};
  const bar = $('jobBar');
  const isCrawl = job.status === 'crawling';
  bar.classList.toggle('indeterminate', isCrawl);
  const pct = assets > 0 ? Math.round((completed / assets) * 100) : 0;
  bar.querySelector('i').style.width = isCrawl ? '35%' : `${pct}%`;
  $('jobPct').textContent = isCrawl ? `${collected || 0} pins` : assets ? `${pct}%` : '';

  const bits = [];
  if (assets) bits.push(`${completed || 0} / ${assets} files`);
  if (bytes) bits.push(formatBytes(bytes));
  if (failed) bits.push(`${failed} failed`);
  if (job.totals?.skipped) bits.push(`${job.totals.skipped} already saved`);
  $('jobDetail').textContent = bits.join(' · ');
  $('cancelBtn').hidden = !running;
  $('resumeBtn').hidden = !resumable;

  if (job.status === 'error' && job.error) showError(job.error);
}

async function load() {
  const state = await chrome.runtime.sendMessage({ type: MSG.GET_CONTEXT });
  if (!state?.ok) { showError(state?.error || 'Could not read this tab.'); return; }
  ctx = state;
  renderContext(state);
  renderSettings(state.settings);
  renderJob(state.job);
}

async function currentOverrides() {
  const overrides = {
    outputMode: $('outputMode').value,
    includeVideos: $('includeVideos').checked,
    writeCsv: $('writeCsv').checked,
    skipExisting: $('skipExisting').checked,
    maxPins: Math.max(0, Number($('maxPins').value) || 0),
  };
  await saveSettings(overrides);   // remember the choice for next time
  return overrides;
}

async function start({ collectOnly }) {
  showError('');
  const overrides = await currentOverrides();
  // ZIP is assembled in the manager (it needs a user gesture to stream to disk).
  const needsManager = collectOnly || overrides.outputMode === 'zip';

  if (needsManager) {
    const url = chrome.runtime.getURL('src/manager/manager.html')
      + `?url=${encodeURIComponent(ctx.url)}&tabId=${ctx.tabId}&auto=1`;
    await chrome.tabs.create({ url, active: true });
    window.close();
    return;
  }

  $('downloadBtn').disabled = true;
  $('downloadBtn').textContent = 'Starting…';
  const res = await chrome.runtime.sendMessage({
    type: MSG.START_JOB, url: ctx.url, tabId: ctx.tabId, overrides,
  });
  if (!res?.ok) showError(res?.error || 'Could not start the download.');
  $('downloadBtn').disabled = false;
  $('downloadBtn').textContent = 'Download all';
}

$('downloadBtn').addEventListener('click', () => start({ collectOnly: false }));
$('reviewBtn').addEventListener('click', () => start({ collectOnly: true }));
$('cancelBtn').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: MSG.CANCEL_JOB });
});
$('resumeBtn').addEventListener('click', async () => {
  $('resumeBtn').disabled = true;
  $('resumeBtn').textContent = 'Resuming…';
  const r = await chrome.runtime.sendMessage({ type: MSG.RESUME_JOB });
  if (!r?.ok) showError(r?.error || 'Could not resume.');
  $('resumeBtn').disabled = false;
  $('resumeBtn').textContent = 'Resume';
});
$('openOptions').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('openManager').addEventListener('click', async (e) => {
  e.preventDefault();
  await chrome.tabs.create({ url: chrome.runtime.getURL('src/manager/manager.html') });
  window.close();
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === MSG.JOB_UPDATE) renderJob(msg.job);
});

load();
