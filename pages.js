'use strict';

const input = document.querySelector('#urls');
const paste = document.querySelector('#paste-btn');
const clear = document.querySelector('#clear-btn');
const form = document.querySelector('#download-form');
const feedback = document.querySelector('#feedback');

function show(message, error = false) {
  feedback.textContent = message;
  feedback.hidden = !message;
  feedback.classList.toggle('error', error);
  input.setAttribute('aria-invalid', String(error));
}

function updateInput() {
  paste.hidden = !!input.value;
  clear.hidden = !input.value;
  input.style.height = Math.min(5, input.value.split('\n').length) * 28 + 'px';
  show('');
}

// Only transfer canonical video URLs. Strip timestamps, playlists and sharing parameters.
function normalize(value) {
  if (value.length > 2048 || /[\s\\\x00-\x1f]/.test(value)) return null;
  const match = value.match(/^(?:https?:\/\/)?([a-z0-9.-]+)(\/[^?#]*)?(?:\?([^#]*))?(?:#.*)?$/i);
  if (!match) return null;
  const host = match[1].toLowerCase().replace(/^www\./, '');
  const path = match[2] || '';
  if (['instagram.com', 'm.instagram.com'].includes(host)) {
    const reel = path.match(/^\/(share\/reel|(?:(?!share\/)[a-zA-Z0-9_][a-zA-Z0-9_.]{0,29}\/)?reels?)\/([A-Za-z0-9_-]{6,24})\/?$/);
    if (!reel) return null;
    return 'https://www.instagram.com/' + (reel[1] === 'share/reel' ? 'share/reel/' : 'reel/') + reel[2] + '/';
  }
  let id;
  if (host === 'youtu.be') id = path.match(/^\/([\w-]+)\/?$/)?.[1];
  else if (['youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(host)) {
    if (/^\/watch\/?$/.test(path)) {
      const ids = new URLSearchParams(match[3]).getAll('v');
      if (ids.length === 1) id = ids[0];
    } else id = path.match(/^\/(?:embed|live|shorts)\/([\w-]+)\/?$/)?.[1];
  } else if (host === 'youtube-nocookie.com') id = path.match(/^\/embed\/([\w-]+)\/?$/)?.[1];
  return id && /^[\w-]{11}$/.test(id) && id !== 'videoseries' ? 'https://www.youtube.com/watch?v=' + id : null;
}

input.oninput = updateInput;
input.onkeydown = e => {
  if (e.key === 'Enter' && !e.isComposing && !e.shiftKey) {
    e.preventDefault();
    form.requestSubmit();
  }
};
clear.onclick = () => { input.value = ''; updateInput(); input.focus(); };
paste.onclick = async () => {
  try {
    const value = (await navigator.clipboard.readText()).trim();
    if (value.length > input.maxLength) show('한 번에 넣을 수 있는 길이를 넘었습니다. 링크를 나눠 주세요.', true);
    else if (!value) show('클립보드가 비어 있습니다. 영상 링크를 먼저 복사해 주세요.', true);
    else { input.value = value; updateInput(); }
  } catch { show('입력칸에 Ctrl + V로 직접 붙여넣어 주세요.'); }
  input.focus();
};
form.onsubmit = event => {
  event.preventDefault();
  const links = new Set();
  const lines = input.value.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    const url = normalize(lines[i].trim());
    if (!url) {
      show((i + 1) + '번째 줄을 확인해 주세요. 유튜브 영상, 쇼츠 또는 릴스 링크를 한 줄에 하나씩 입력하세요.', true);
      input.focus();
      return;
    }
    links.add(url);
  }
  if (!links.size) { show('영상 링크를 먼저 붙여넣어 주세요.', true); input.focus(); return; }
  const quality = document.querySelector('#quality').value;
  for (const url of links) enqueue(url, quality);
  input.value = '';
  updateInput();
  document.querySelector('#queue').scrollIntoView({block: 'nearest', behavior: 'smooth'});
  runQueue();
};

const jobs = new Map();
const recent = document.querySelector('#recent');
let running = false;
const sizeLabel = size => (size / 1048576).toFixed(1) + ' MB';

function element(parent, tag, text, style) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (style) node.className = style;
  parent.append(node);
  return node;
}

function enqueue(url, quality, enlargeFrom = null) {
  const key = url + ' ' + (enlargeFrom ? 'enlarge' : quality);
  const existing = jobs.get(key);
  if (existing) {
    if (existing.pending || existing.controller) return;
    remove(existing);
  }
  const youtube = url.startsWith('https://www.youtube.com/');
  const id = youtube ? new URL(url).searchParams.get('v') : url.split('/').at(-2);
  const row = element(recent, 'article', '', 'clip');
  const icon = element(row, 'span', '', 'service');
  icon.append(document.querySelector('.platforms use[href="#' + (youtube ? 'youtube' : 'instagram') + '"]').parentNode.cloneNode(true));
  const info = element(row, 'div', '', 'row-info');
  const title = element(info, 'h3', (youtube ? 'YouTube' : 'Instagram Reels') + ' · ' + id);
  const status = element(info, 'p', '대기 중');
  status.setAttribute('role', 'status');
  const progress = element(info, 'progress');
  progress.setAttribute('aria-label', '파일 준비 및 다운로드 진행률');
  progress.hidden = true;
  const actions = element(row, 'div', '', 'row-actions');
  const job = {key, url, id, quality, enlargeFrom, row, title, status, progress, actions, pending: true};
  jobs.set(key, job);
  document.querySelector('#queue').hidden = false;
  element(actions, 'button', '취소').onclick = () => remove(job);
}

function release(job) {
  clearTimeout(job.expiry);
  if (job.file) URL.revokeObjectURL(job.file);
  job.file = null;
}

function remove(job) {
  job.controller?.abort();
  release(job);
  job.row.remove();
  jobs.delete(job.key);
  document.querySelector('#queue').hidden = !jobs.size;
}

document.querySelector('#clear-list').onclick = () => {
  for (const job of jobs.values()) if (!job.pending && !job.controller) remove(job);
};

function retryButton(job, error) {
  job.actions.replaceChildren();
  function option(text, quality, enlargeFrom, style) {
    element(job.actions, 'button', text, style).onclick = () => {
      remove(job);
      enqueue(job.url, quality, enlargeFrom);
      runQueue();
    };
  }
  option('재시도', job.quality, job.enlargeFrom);
  if (error instanceof QualityUnavailable || job.enlargeFrom) {
    const available = job.enlargeFrom || error.available;
    const best = available && available.shortSide !== 720;
    option(best ? '최고 화질로 받기' : '720p로 받기', best ? 'best' : '720p', null, 'available');
    if (!job.enlargeFrom && canEnlarge(available)) option('1080p로 확대', 'best', available);
  }
}

function countDownload(job, outcome) {
  const platform = job.url.startsWith('https://www.youtube.com/') ? 'youtube' : 'instagram';
  const detail = [platform, outcome, job.enlargeFrom ? 'resize' : job.quality].join('|');
  window.dispatchEvent(new CustomEvent('refclip:download', {detail}));
}

async function runQueue() {
  if (running) return;
  running = true;
  try {
    for (const job of jobs.values()) {
      if (!job.pending) continue;
      job.pending = false;
      job.controller = new AbortController();
      job.status.textContent = '영상 정보 확인 중…';
      job.progress.hidden = false;
      const warmup = setTimeout(() => {
        job.status.textContent = '서버에서 영상을 준비하고 있습니다. 첫 요청은 1분 이상 걸릴 수 있어요.';
      }, 7000);
      const timer = setTimeout(() => job.controller.abort(), 390000);
      let outcome = 'cancel';
      countDownload(job, 'start');
      try {
        const video = await requestVideo(job);
        clearTimeout(warmup);
        let blob = await readMp4(video.response, job);
        if (job.enlargeFrom && video.resolution?.shortSide !== 1080) {
          blob = await enlarge(job, video, blob);
        }
        if (!job.row.isConnected) continue;
        save(job, video, blob);
        outcome = 'success';
      } catch (err) {
        if (!job.row.isConnected) continue;
        outcome = err instanceof QualityUnavailable ? 'quality' : 'failure';
        job.status.className = err instanceof QualityUnavailable && err.available ? 'failed choice' : 'failed';
        job.status.textContent = job.controller.signal.aborted ? '처리 시간이 초과됐습니다. 다시 시도해 주세요.' :
          err instanceof DownloadError ? err.message : '영상 처리 서비스에 연결하지 못했습니다. 잠시 후 다시 시도해 주세요.';
        retryButton(job, err);
      } finally {
        countDownload(job, outcome);
        clearTimeout(warmup);
        clearTimeout(timer);
        job.controller = null;
        job.progress.hidden = true;
      }
    }
  } finally {
    running = false;
  }
}

class DownloadError extends Error {}
class QualityUnavailable extends DownloadError {
  constructor(message, available) {
    super(message);
    this.available = available;
  }
}

function canEnlarge(size) {
  return !!size && size.shortSide < 1080 && !!window.VideoEncoder && !!window.VideoDecoder;
}

async function enlarge(job, video, blob) {
  const signal = job.controller.signal;
  job.status.textContent = '이 기기에서 1080p로 확대 준비 중…';
  job.progress.removeAttribute('value');
  try {
    const {enlargeReel} = await import('./resize.js?v=5');
    const result = await enlargeReel(blob, signal, progress => {
      job.progress.max = 1;
      job.progress.value = progress;
      job.status.textContent = '1080p로 확대 중 · ' + Math.floor(progress * 100) + '%';
    });
    video.resolution = {label: result.from + 'p → 1080p 확대 · ' + result.width + '×' + result.height};
    video.suffix = ' [' + result.from + 'p-1080p 확대]';
    return result.blob;
  } catch {
    throw new DownloadError('이 기기에서 1080p 확대 파일을 만들지 못했습니다. 제공되는 화질로 저장해 주세요.');
  }
}

async function requestVideo(job) {
  const server = document.querySelector('meta[name="refclip-api"]').content;
  const response = await fetch(server + '/api/download', {
    method: 'POST', headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({url: job.url, quality: job.quality}),
    signal: job.controller.signal, credentials: 'omit', cache: 'no-store',
    redirect: 'error', referrerPolicy: 'no-referrer'
  });
  if (!response.ok) {
    const data = response.headers.get('content-type')?.includes('application/json') ? await response.json() : null;
    if (job.quality === '1080p' && response.status === 422 && data?.code === 'quality_unavailable') {
      const available = job.url.startsWith('https://www.instagram.com/') && parseResolution(data.availableResolution);
      if (available && available.shortSide !== 1080) {
        const hint = canEnlarge(available) ? ' 확대해도 선명도는 높아지지 않습니다.' : '';
        throw new QualityUnavailable('1080p를 찾지 못했습니다. 이 릴스에서 확인한 최고 화질은 ' +
          available.shortSide + 'p(' + available.dimensions + ')입니다.' + hint, available);
      }
      throw new QualityUnavailable('이 영상은 1080p로 받을 수 없습니다. 720p로 다시 시도해 보세요.');
    }
    const message = data?.error;
    if (typeof message === 'string' && message.length && message.length <= 150) throw new DownloadError(message);
    if (response.status === 429) throw new DownloadError('요청이 많습니다. 잠시 후 다시 시도해 주세요.');
    throw new DownloadError('영상을 준비하지 못했습니다. 링크와 공개 상태를 확인해 주세요.');
  }
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (type !== 'video/mp4' || !response.body) {
    await response.body?.cancel();
    throw new DownloadError('영상 파일을 받지 못했습니다. 공개 상태와 링크를 확인해 주세요.');
  }
  const resolution = parseResolution(response.headers.get('X-Video-Resolution'));
  if (job.quality === '1080p' && resolution?.shortSide !== 1080) {
    await response.body.cancel();
    throw new QualityUnavailable(resolution ?
      '요청한 1080p와 파일의 해상도(' + resolution.shortSide + 'p)가 달라 저장하지 않았습니다.' :
      '1080p인지 확인할 수 없어 저장하지 않았습니다.');
  }
  const disposition = response.headers.get('content-disposition') || '';
  const encoded = /filename\*=utf-8''([^;]+)/i.exec(disposition);
  const name = encoded ? decodeURIComponent(encoded[1]) : /filename="([^"]+)"/i.exec(disposition)?.[1];
  return {response, title: name?.replace(/\.mp4$/i, ''), resolution};
}

async function readMp4(response, job) {
  const total = Number(response.headers.get('content-length'));
  const reader = response.body.getReader();
  const parts = [];
  let size = 0;
  if (total > 0) job.progress.max = total;
  for (;;) {
    const {value, done} = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 96 * 1024 * 1024) {
      await reader.cancel();
      throw new DownloadError('96MB를 초과했습니다. 화질을 낮춰 주세요.');
    }
    parts.push(value);
    if (total > 0) job.progress.value = size;
    job.status.textContent = '파일 받는 중 · ' + sizeLabel(size) + (total > 0 ? ' / ' + sizeLabel(total) : '');
  }
  const blob = new Blob(parts, {type: 'video/mp4'});
  if (size < 16 || await blob.slice(4, 8).text() !== 'ftyp' ||
      (total > 0 && !response.headers.has('content-encoding') && total !== size)) {
    throw new DownloadError('온전한 MP4 파일을 받지 못했습니다. 다시 시도해 주세요.');
  }
  return blob;
}

function parseResolution(value) {
  const match = typeof value === 'string' && /^([1-9]\d{0,4})x([1-9]\d{0,4})$/i.exec(value);
  if (!match) return null;
  const [, width, height] = match;
  const shortSide = Math.min(Number(width), Number(height));
  const dimensions = width + '×' + height;
  return {shortSide, dimensions, label: shortSide + 'p · ' + dimensions};
}

function save(job, video, blob) {
  const title = typeof video.title === 'string' ? video.title.replace(/[\\/:*?"<>|\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0,75) : '';
  if (title) job.title.textContent = title;
  job.file = URL.createObjectURL(blob);
  job.actions.replaceChildren();
  const link = element(job.actions, 'a', '다시 저장');
  link.href = job.file;
  link.download = (title || 'Refclip [' + job.id + ']') + (video.suffix || '') + '.mp4';
  link.click();
  const help = element(job.actions, 'a', '휴대폰 저장 위치');
  help.href = './mobile/';
  help.target = '_blank';
  help.rel = 'noopener noreferrer';
  job.status.className = 'ready';
  job.status.textContent = (video.resolution?.label || 'MP4') + ' · ' + sizeLabel(blob.size) + ' · 브라우저 다운로드 목록을 확인하세요.';
  job.expiry = setTimeout(() => { release(job); retryButton(job); }, 120000);
}

// Share only the public home page, even when the current tab has query parameters.
const siteUrl = document.querySelector('link[rel="canonical"]').href + '?utm_source=share';
const shareStatus = document.getElementById('share-status');
document.getElementById('share').onclose = () => { shareStatus.textContent = ''; };
document.getElementById('copy-site').onclick = async () => {
  try {
    await navigator.clipboard.writeText(siteUrl);
    shareStatus.textContent = '사이트 주소를 복사했습니다.';
  } catch {
    document.getElementById('share-url').select();
    shareStatus.textContent = '선택한 주소를 직접 복사해 주세요.';
  }
};
if (navigator.share) {
  const shareSite = document.getElementById('share-site');
  shareSite.hidden = false;
  shareSite.onclick = async () => {
    shareStatus.textContent = '';
    try {
      await navigator.share({title: document.title, url: siteUrl});
    } catch (error) {
      if (error.name !== 'AbortError') shareStatus.textContent = '주소를 복사해 공유해 주세요.';
    }
  };
}

document.querySelectorAll('[data-dialog]').forEach(button => {
  button.onclick = () => {
    button.closest('dialog')?.close();
    document.getElementById(button.dataset.dialog).showModal();
  };
});
document.querySelectorAll('dialog').forEach(dialog => {
  dialog.querySelectorAll('button.close,button.done').forEach(btn => { btn.onclick = () => dialog.close(); });
  dialog.onclick = event => {
    const r = dialog.getBoundingClientRect();
    if (event.target === dialog && (event.clientX < r.left || event.clientX > r.right ||
        event.clientY < r.top || event.clientY > r.bottom)) dialog.close();
  };
});
