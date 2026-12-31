(() => {
  'use strict';
  const root = 'https://nlnh-ai.github.io/refclip/';
  const canonical = document.querySelector('link[rel="canonical"]').href;
  const page = new Map([[root, 'home'], [root+'youtube/', 'youtube'], [root+'instagram/', 'instagram'],
    [root+'mobile/', 'mobile']]).get(canonical);
  if (!page) return;

  const key = 'refclip:last-day';
  const today = () => new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  const blocked = navigator.globalPrivacyControl || navigator.doNotTrack === '1' ||
    /Google-InspectionTool|Googlebot|Yeti\/|bingbot|Daumoa|KakaoTalkScrap|PetalBot|HeadlessChrome/i.test(navigator.userAgent);
  const opt = document.querySelector('#usage-switch');
  let enabled = !blocked;
  try { enabled = enabled && localStorage.getItem('refclip:off') !== '1'; } catch { enabled = false; }

  function send(event) {
    if (!enabled || navigator.webdriver) return;
    fetch('https://refclip-nlnh-web.onrender.com/api/usage', {
      method: 'POST', body: event, credentials: 'omit', keepalive: true, redirect: 'error',
      referrerPolicy: 'no-referrer', cache: 'no-store'
    }).catch(() => {});
  }

  function source() {
    const campaign = new URLSearchParams(location.search).get('utm_source');
    if (['github', 'blog', 'x', 'community'].includes(campaign)) return campaign;
    if (/KAKAOTALK/i.test(navigator.userAgent) && (!document.referrer || campaign === 'share')) return 'kakao';
    if (campaign === 'share') return campaign;
    if (!document.referrer) return 'direct';
    const host = new URL(document.referrer).hostname;
    if (host === location.hostname) return 'internal';
    for (const [name, domains] of Object.entries({
      ai: ['chatgpt.com', 'perplexity.ai', 'claude.ai', 'gemini.google.com', 'copilot.microsoft.com'],
      blog: ['blog.naver.com', 'tistory.com'], community: ['cafe.naver.com', 'cafe.daum.net'],
      google: ['google.com', 'google.co.kr'], naver: ['naver.com'], daum: ['daum.net'], bing: ['bing.com'],
      github: ['github.com'], x: ['x.com', 't.co']
    })) {
      if (domains.some(domain => host === domain || host.endsWith('.' + domain))) return name;
    }
    return 'other';
  }

  function view() {
    if (!enabled || navigator.webdriver) return;
    let kind = 'unknown';
    try {
      const last = localStorage.getItem(key);
      const day = today();
      localStorage.setItem(key, day);
      kind = !last ? 'new' : last === day ? 'repeat' : 'return';
    } catch { return; }
    send(['view', page, kind, source()].join('|'));
  }

  if (opt) {
    opt.checked = enabled;
    opt.disabled = Boolean(blocked);
    opt.onchange = () => {
      try {
        if (opt.checked) localStorage.removeItem('refclip:off');
        else {
          localStorage.setItem('refclip:off', '1');
          localStorage.removeItem(key);
        }
        enabled = opt.checked && !blocked;
      } catch { enabled = opt.checked = false; }
    };
  }
  window.addEventListener('storage', event => {
    if (event.key === 'refclip:off') {
      enabled = !blocked && event.newValue !== '1';
      if (opt) opt.checked = enabled;
    }
  });
  window.addEventListener('refclip:download', event => send('download|' + event.detail));
  if (document.prerendering) document.addEventListener('prerenderingchange', view, {once:true});
  else view();
})();
