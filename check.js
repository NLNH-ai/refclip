(() => {
  const field = document.querySelector('.resolution input');
  const result = document.querySelector('.resolution output');
  const urlToShare = document.querySelector('link[rel="canonical"]').href + '?utm_source=share';
  const share = document.getElementById('share-guide');
  const status = document.querySelector('.guide-share [role="status"]');
  if (navigator.share) {
    share.hidden = false;
    share.onclick = async () => {
      status.textContent = '';
      try {
        await navigator.share({title: document.title, url: urlToShare});
      } catch (error) {
        if (error.name !== 'AbortError') status.textContent = '가이드 주소를 복사해 주세요.';
      }
    };
  }
  document.getElementById('copy-guide').onclick = async () => {
    try {
      await navigator.clipboard.writeText(urlToShare);
      status.textContent = '가이드 주소를 복사했습니다.';
    } catch {
      status.textContent = '이 주소를 직접 복사하세요. ' + urlToShare;
    }
  };
  let cleanup;
  field.onchange = () => {
    cleanup?.();
    const file = field.files[0];
    result.textContent = '';
    if (!file) return;
    const video = document.createElement('video');
    const url = URL.createObjectURL(file);
    const timer = setTimeout(() => finish(), 12000);
    cleanup = () => {
      clearTimeout(timer);
      video.onloadedmetadata = video.onerror = null;
      video.removeAttribute('src');
      URL.revokeObjectURL(url);
    };
    function finish() {
      const w = video.videoWidth, h = video.videoHeight;
      const size = Math.min(w, h);
      result.textContent = size ? w + ' × ' + h + ' px · ' + size + 'p · ' +
        (size === 1080 ? '1080p입니다.' : size > 1080 ? '1080p보다 큽니다.' : '1080p보다 작습니다.') :
        '영상 정보를 읽을 수 없습니다. 재생 가능한 MP4 파일을 선택하세요.';
      cleanup();
      cleanup = null;
    }
    result.textContent = '해상도 확인 중…';
    video.preload = 'metadata';
    video.onloadedmetadata = video.onerror = finish;
    video.src = url;
  };
})();
