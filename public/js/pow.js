/* 人机验证：浏览器侧环境指纹 + SHA-256 工作量证明（零依赖） */

export function captchaEnv() {
  const ua = navigator.userAgent || '';
  return {
    ua,
    webdriver: navigator.webdriver === true,
    headless: /HeadlessChrome/i.test(ua),
    languages: Array.from(navigator.languages || []).slice(0, 8),
    hardwareConcurrency: Number(navigator.hardwareConcurrency) || 0,
    platform: navigator.platform || '',
  };
}

function hexPrefixOk(bytes, difficulty) {
  const full = Math.floor(difficulty / 2);
  for (let i = 0; i < full; i += 1) if (bytes[i] !== 0) return false;
  if (difficulty % 2 === 1) return (bytes[full] >> 4) === 0;
  return true;
}

/* 解出满足 sha256(challenge + ':' + nonce) 前导 difficulty 个 0 的 nonce */
export async function solvePow(challenge, difficulty) {
  const d = Math.max(1, Math.min(6, Number(difficulty) || 3));
  const enc = new TextEncoder();
  // 前缀 challenge + ':' 只编码一次；每轮只把十进制 nonce 的 ASCII 字节拼在后面，
  // 拼出的 input 与原实现 enc.encode(challenge + ':' + nonce) 逐字节相同。
  const prefix = enc.encode(challenge + ':');
  const prefixLen = prefix.length;
  for (let i = 0; i < 5000000; i += 1) {
    const nonce = String(i);
    const tail = enc.encode(nonce);
    const input = new Uint8Array(prefixLen + tail.length);
    input.set(prefix, 0);
    input.set(tail, prefixLen);
    const buf = await crypto.subtle.digest('SHA-256', input);
    if (hexPrefixOk(new Uint8Array(buf), d)) return nonce;
    if (i % 200 === 0) await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error('pow_failed');
}

/* 复选框式人机验证：点击后取挑战 → 解 PoW → 回调状态 */
export function mountCaptcha(opts) {
  const o = opts || {};
  const button = o.button;
  const hint = o.hint;
  const fetchChallenge = o.fetchChallenge;
  let state = null;
  let busy = false;

  function paint(text, kind) {
    if (!button) return;
    button.classList.toggle('is-ok', kind === 'ok');
    button.classList.toggle('is-busy', kind === 'busy');
    button.setAttribute('aria-pressed', kind === 'ok' ? 'true' : 'false');
    const label = button.querySelector('.captcha__label');
    if (label) label.textContent = text;
  }

  async function run() {
    if (busy || state) return;
    busy = true;
    paint('验证中…', 'busy');
    if (hint) hint.textContent = '正在完成浏览器验证，请稍候…';
    try {
      const cap = await fetchChallenge();
      if (!cap || !cap.challenge) throw new Error('captcha_unavailable');
      const nonce = await solvePow(cap.challenge, cap.difficulty);
      state = {
        captchaId: cap.captchaId,
        captchaAnswer: nonce,
        captchaEnv: captchaEnv(),
      };
      paint('已验证', 'ok');
      if (hint) hint.textContent = '验证通过，可以继续。';
    } catch (err) {
      state = null;
      paint('我不是机器人', 'idle');
      if (hint) hint.textContent = '验证失败，请重新点击。';
    } finally {
      busy = false;
    }
  }

  if (button) button.addEventListener('click', run);
  return {
    state: () => state,
    solve: run,
    reset() {
      state = null;
      busy = false;
      paint('我不是机器人', 'idle');
      if (hint) hint.textContent = '点击复选框完成验证';
    },
  };
}