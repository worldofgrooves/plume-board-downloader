import { getSettings, saveSettings, resetSettings, DEFAULTS } from '../common/settings.js';
import { ledgerSize, forgetLedger } from '../common/ledger.js';
import { MSG } from '../common/messages.js';
import { TOKENS, buildPath } from '../common/filename.js';

const $ = (id) => document.getElementById(id);

const TEXT = ['rootFolder', 'folderTemplate', 'nameTemplate', 'engine'];
const NUM = ['padWidth', 'maxPins', 'concurrency', 'requestDelayMs'];
const BOOL = ['includeImages', 'includeVideos', 'includeStoryPins', 'skipHlsOnlyVideos',
  'dedupe', 'skipExisting', 'writeCsv', 'writeJson', 'showInPageButton'];

const SAMPLE = {
  title: 'Orange Curtains', boardName: 'Living Room', sectionName: 'Windows',
  pinId: '424605071112831904', ext: 'jpg', kind: 'image',
  width: 6016, height: 4016, createdAt: '2024-03-05T10:00:00Z',
  pinner: 'denver', domain: 'blog.pinterest.com', url: 'x',
};

function renderPreview() {
  try {
    $('preview').textContent = `Example: ${buildPath(SAMPLE, {
      index: 1,
      padWidth: Number($('padWidth').value) || 3,
      rootFolder: $('rootFolder').value,
      folderTemplate: $('folderTemplate').value,
      nameTemplate: $('nameTemplate').value,
    })}`;
  } catch {
    $('preview').textContent = '';
  }
}

let flagTimer = null;
function flashSaved() {
  $('savedFlag').hidden = false;
  clearTimeout(flagTimer);
  flagTimer = setTimeout(() => { $('savedFlag').hidden = true; }, 1400);
}

function apply(s) {
  for (const k of TEXT) $(k).value = s[k] ?? '';
  for (const k of NUM) $(k).value = s[k] ?? 0;
  for (const k of BOOL) $(k).checked = !!s[k];
  renderPreview();
}

async function persist() {
  const patch = {};
  for (const k of TEXT) patch[k] = $(k).value.trim();
  for (const k of NUM) {
    const n = Number($(k).value);
    patch[k] = Number.isFinite(n) && n >= 0 ? n : DEFAULTS[k];
  }
  for (const k of BOOL) patch[k] = $(k).checked;
  // A blank download folder is a real choice: board folders go straight into
  // Downloads. Only the file name template must never be empty.
  if (!patch.nameTemplate) patch.nameTemplate = DEFAULTS.nameTemplate;
  await saveSettings(patch);
  renderPreview();
  flashSaved();
}

for (const id of [...TEXT, ...NUM, ...BOOL]) {
  const el = $(id);
  el.addEventListener('change', persist);
  if (el.type === 'text' || el.type === 'number') el.addEventListener('input', renderPreview);
}

async function renderLedgerCount() {
  const n = await ledgerSize();
  $('ledgerCount').textContent = n
    ? `${n.toLocaleString()} file${n === 1 ? '' : 's'} remembered`
    : 'nothing remembered yet';
  $('forgetLedger').disabled = n === 0;
}

$('forgetLedger').addEventListener('click', async () => {
  const n = await ledgerSize();
  if (!confirm(`Forget ${n.toLocaleString()} remembered downloads?\n\n`
    + 'Nothing on disk is touched — the next run will simply treat every pin as new.')) return;
  await forgetLedger();
  await renderLedgerCount();
await renderBoardDataNote();
  flashSaved();
});

async function renderBoardDataNote() {
  const res = await chrome.runtime.sendMessage({ type: MSG.GET_JOB }).catch(() => null);
  const job = res?.job;
  $('boardDataNote').textContent = job
    ? `Holding “${job.label || 'a board'}” (${job.assetCount || 0} files).`
    : 'Nothing is stored.';
  $('clearBoardData').disabled = !job;
}

$('clearBoardData').addEventListener('click', async () => {
  if (!confirm('Remove the last collected board from this computer?\n\n'
    + 'Files already downloaded are not touched. You will not be able to resume that download.')) return;
  await chrome.runtime.sendMessage({ type: MSG.CLEAR_JOB });
  await renderBoardDataNote();
  flashSaved();
});

$('resetBtn').addEventListener('click', async () => {
  apply(await resetSettings());
  flashSaved();
});

$('tokenList').innerHTML = TOKENS
  .map(([tok, desc]) => `<li><code>${tok}</code> — ${desc}</li>`).join('');

if (new URLSearchParams(location.search).get('welcome')) $('welcome').hidden = false;

apply(await getSettings());
await renderLedgerCount();
