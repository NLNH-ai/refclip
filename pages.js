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
  const data = new URLSearchParams({links: [...links].join('\n'), quality: document.querySelector('#quality').value});
  if (data.toString().length > 60000) { show('링크 수가 많습니다. 나누어 진행해 주세요.', true); return; }
  show('새 탭에서 내용을 확인하고 다운로드를 누르세요. 연결이 되지 않으면 이 PC에서 Refclip Web을 먼저 실행해 주세요.');
  window.open('http://127.0.0.1:48631/#import?' + data, '_blank', 'noopener,noreferrer');
};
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
